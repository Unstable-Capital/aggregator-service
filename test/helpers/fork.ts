import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { inspect } from "node:util";
import assert from "node:assert/strict";
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  http,
  keccak256,
  parseAbi,
  parseEther,
  parseEventLogs,
  toHex,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createQuoter, installProxyFromEnv, type AggregatorName, type Route } from "../../src/index.ts";
import { quoteRequest, type Pair, type TestChain, type Token } from "./chains.ts";

const foundry = (tool: "anvil" | "forge") => process.env[`${tool.toUpperCase()}_BIN`] ?? join(homedir(), ".foundry/bin", tool);
const FIXTURE = join(import.meta.dirname, "../fork/fixture");
/** Wide enough for the block or two between the aggregator's view of the chain and the fork's. */
const SLIPPAGE_BPS = 100;
const wstEthAbi = parseAbi(["function getStETHByWstETH(uint256) view returns (uint256)"]);
const swapCallerAbi = parseAbi([
  "function swap(address tokenIn, address tokenOut, uint256 amountIn, address router, bytes data) returns (uint256 amountOut, uint256 leftoverAllowance)",
  "event Swapped(uint256 amountOut, uint256 leftoverAllowance)",
]);

/** The fork source's origin only: RPC URLs often carry an API key in the path or query. */
const redact = (url: string) => `${new URL(url).origin}/…`;

/**
 * `err` as printed, with the fork URL's secret part (path and query) cut wherever it appears: viem puts request
 * bodies in its messages, and anvil puts the upstream URL in its errors.
 */
function scrubbed(err: unknown, forkUrl: string): Error {
  const { pathname, search } = new URL(forkUrl);
  let text = inspect(err).replaceAll(forkUrl, redact(forkUrl));
  if ((pathname + search).length > 1) text = text.replaceAll(pathname + search, "/…");
  return new Error(text);
}

/** Start anvil on a random port forking `forkUrl`'s head; refuses a stale source (live quotes are for the live head). */
async function startAnvil(forkUrl: string) {
  const upstream = createPublicClient({ transport: http(forkUrl, { retryCount: 1, timeout: 10_000 }) });
  const head = await upstream.getBlock().catch((err: Error) => {
    throw new Error(`fork source ${redact(forkUrl)} unreachable: ${err.name}`);
  });
  const age = Date.now() / 1000 - Number(head.timestamp);
  if (age > 120) throw new Error(`fork source ${redact(forkUrl)} head is ${Math.round(age)} s old; live quotes would not match it`);

  const port = 20_000 + Math.floor(Math.random() * 20_000);
  // --no-rate-limit: anvil otherwise throttles fork providers (330 compute units/s), which makes Base forks crawl.
  const args = ["--fork-url", forkUrl, "--fork-block-number", String(head.number), "--no-rate-limit", "--port", String(port), "--silent"];
  const proc = spawn(foundry("anvil"), args, { stdio: "ignore" });
  // A spawn error (e.g. no anvil) carries the arguments, fork URL included: report it without them.
  let spawnError: Error | undefined;
  proc.once("error", (err: NodeJS.ErrnoException) => (spawnError = new Error(`cannot start anvil: ${err.code ?? err.name}`)));
  const url = `http://127.0.0.1:${port}`;
  const probe = createPublicClient({ transport: http(url, { retryCount: 0, timeout: 2_000 }) });
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (spawnError) throw spawnError;
    try {
      await probe.getChainId();
      return { url, stop: () => proc.kill("SIGTERM") };
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  proc.kill("SIGKILL");
  throw new Error("anvil did not start within 90 s");
}

/** An anvil fork of `c` with a fresh funded EOA, and the helpers the swap tests need. */
async function startFork(c: TestChain) {
  const forkUrl = c.forkUrl();
  const anvil = await startAnvil(forkUrl);
  const transport = http(anvil.url, { timeout: 60_000 });
  const client = createPublicClient({ chain: c.chain, transport });
  const testClient = createTestClient({ chain: c.chain, mode: "anvil", transport });
  // A fresh key, not one of anvil's well-known accounts: KyberSwap refuses to build for those ("wallets invalid").
  const account = privateKeyToAccount(generatePrivateKey());
  const wallet = createWalletClient({ account, chain: c.chain, transport });

  /**
   * Each block a chain block time after the last, from the fork head, instead of anvil's wall clock: cold state
   * makes executions on a Base fork take a minute or more, and routes (ParaSwap's especially) revert when included
   * minutes after their quote on state pinned at the quote. In production they are sent within seconds.
   */
  async function prepare() {
    await testClient.setBalance({ address: account.address, value: parseEther("1000") });
    await testClient.setBlockTimestampInterval({ interval: Math.round((c.chain.blockTime ?? 12_000) / 1000) });
  }
  await prepare();

  /**
   * Move the fork to the source's current head (dropping everything done on it), so it matches fresh quotes.
   * Without a URL anvil keeps its fork source, and the URL (which may carry a key) stays out of the request.
   */
  async function resetToHead() {
    await testClient.reset({});
    await prepare();
  }

  const send = async (to: Address, data: Hex, value = 0n) => {
    const receipt = await client.waitForTransactionReceipt({ hash: await wallet.sendTransaction({ to, data, value }) });
    assert.equal(receipt.status, "success", `transaction to ${to} reverted`);
    return receipt;
  };
  const erc20 = (token: Address, functionName: "approve" | "transfer", to: Address, amount: bigint) =>
    send(token, encodeFunctionData({ abi: erc20Abi, functionName, args: [to, amount] }));
  const balanceOf = (token: Address, who: Address) => client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [who] });
  const allowance = (token: Address, owner: Address, spender: Address) =>
    client.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [owner, spender] });

  /** Give the EOA at least `amount` of `t`: through its balance slot, or for wstETH by sending it ETH to stake. */
  async function fund(t: Token, amount: bigint) {
    if (t.balanceSlot !== undefined) {
      const slot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [account.address, t.balanceSlot]));
      await testClient.setStorageAt({ address: t.address, index: slot, value: toHex(amount, { size: 32 }) });
    } else {
      const eth = await client.readContract({ address: t.address, abi: wstEthAbi, functionName: "getStETHByWstETH", args: [amount] });
      await send(t.address, "0x", (eth * 101n) / 100n + 1n); // wstETH's receive() stakes with Lido and wraps
    }
    assert.ok((await balanceOf(t.address, account.address)) >= amount, `funding ${t.symbol} failed`);
  }

  /** Compile the SwapCaller fixture with forge and deploy it. */
  async function deploySwapCaller(): Promise<Address> {
    execFileSync(foundry("forge"), ["build", "--root", FIXTURE, "--quiet"], { stdio: "inherit" });
    const out = JSON.parse(readFileSync(join(FIXTURE, "out/SwapCaller.sol/SwapCaller.json"), "utf8")) as { abi: Abi; bytecode: { object: Hex } };
    const receipt = await client.waitForTransactionReceipt({ hash: await wallet.deployContract({ abi: out.abi, bytecode: out.bytecode.object }) });
    return receipt.contractAddress!;
  }

  return { client, testClient, account, send, erc20, balanceOf, allowance, fund, deploySwapCaller, resetToHead, stop: anvil.stop };
}

type Fork = Awaited<ReturnType<typeof startFork>>;
interface Execution {
  received: bigint;
  spent: bigint;
  leftoverAllowance: bigint;
}

/** From the EOA: approve the spender for exactly amountIn, then call the router. */
async function executeFromEoa(fork: Fork, r: Route): Promise<Execution> {
  const me = fork.account.address;
  const [inBefore, outBefore] = [await fork.balanceOf(r.tokenIn, me), await fork.balanceOf(r.tokenOut, me)];
  await fork.erc20(r.tokenIn, "approve", r.spender, r.amountIn);
  await fork.send(r.router, r.data);
  return {
    received: (await fork.balanceOf(r.tokenOut, me)) - outBefore,
    spent: inBefore - (await fork.balanceOf(r.tokenIn, me)),
    leftoverAllowance: await fork.allowance(r.tokenIn, me, r.spender),
  };
}

/** From the SwapCaller contract, holding exactly amountIn: it approves, calls the router and clears the allowance. */
async function executeFromContract(fork: Fork, caller: Address, r: Route): Promise<Execution> {
  await fork.erc20(r.tokenIn, "transfer", caller, r.amountIn);
  const receipt = await fork.send(caller, encodeFunctionData({ abi: swapCallerAbi, functionName: "swap", args: [r.tokenIn, r.tokenOut, r.amountIn, r.router, r.data] }));
  const [event] = parseEventLogs({ abi: swapCallerAbi, logs: receipt.logs, eventName: "Swapped" });
  assert.ok(event, "no Swapped event");
  return {
    received: event.args.amountOut,
    spent: r.amountIn - (await fork.balanceOf(r.tokenIn, caller)),
    // What the router left before the contract cleared it, plus anything still there.
    leftoverAllowance: event.args.leftoverAllowance + (await fork.allowance(r.tokenIn, caller, r.spender)),
  };
}

/**
 * On one anvil fork of `c`, for each pair: move the fork to the chain's head, quote every enabled aggregator for a
 * fresh EOA and for the SwapCaller contract at once, then execute each aggregator's route for each caller on a
 * snapshot, checking output ≥ minAmountOut, input spent exactly and no allowance left. Quotes and fork state are
 * taken together, and block time advances from the fork head (see prepare), as for a transaction sent right after
 * its quote. An aggregator with no route (after one retry) is skipped with its reason; at least two aggregators
 * must pass for each caller.
 */
export function forkSwapSuite(c: TestChain) {
  let fork: Fork;
  // Wait for every aggregator: the point is to execute each one's route.
  const quoter = createQuoter({ quorum: Number.MAX_SAFE_INTEGER, timeoutMs: 20_000 });

  /** Every aggregator's route for `who`, asking the ones that failed once more. */
  async function routesFor(pair: Pair, who: Address) {
    const req = quoteRequest(c, pair, who, SLIPPAGE_BPS);
    const first = await quoter.quote(req);
    const missing = first.skipped.map((s) => s.aggregator);
    const retry = missing.length ? await quoter.quote({ ...req, aggregators: missing }) : undefined;
    return { routes: [...first.routes, ...(retry?.routes ?? [])], skipped: retry?.skipped ?? [] };
  }

  async function executeEach(t: TestContext, found: Awaited<ReturnType<typeof routesFor>>, pair: Pair, execute: (r: Route) => Promise<Execution>) {
    for (const s of found.skipped) t.diagnostic(`${s.aggregator}: skipped, no usable route (${s.reason})`);
    const passed: AggregatorName[] = [];
    for (const route of found.routes) {
      const snapshot = await fork.testClient.snapshot();
      try {
        await fork.fund(pair.tokenIn, pair.amountIn);
        const r = await execute(route);
        const tag = `${route.aggregator} [${route.sources.join(", ")}]`;
        assert.ok(r.received >= route.minAmountOut, `${tag}: received ${r.received} < minAmountOut ${route.minAmountOut}`);
        assert.equal(r.spent, route.amountIn, `${tag}: spent ${r.spent}, routed ${route.amountIn}`);
        assert.equal(r.leftoverAllowance, 0n, `${tag}: left an allowance of ${r.leftoverAllowance}`);
        const bps = (Number(r.received - route.amountOut) / Number(route.amountOut)) * 10_000;
        t.diagnostic(`${tag}: received ${r.received} (${bps >= 0 ? "+" : ""}${bps.toFixed(1)} bps vs quote), min ${route.minAmountOut}`);
        passed.push(route.aggregator);
      } finally {
        await fork.testClient.revert({ id: snapshot });
      }
    }
    assert.ok(passed.length >= 2, `only ${passed.join(", ") || "no aggregator"} executed; need at least two`);
  }

  /** Run `fn`, rethrowing any error with the fork URL scrubbed from it. */
  const scrubbing = async <T>(fn: () => Promise<T>) => {
    try {
      return await fn();
    } catch (err) {
      throw scrubbed(err, c.forkUrl());
    }
  };

  before(() =>
    scrubbing(async () => {
      installProxyFromEnv();
      fork = await startFork(c);
    }),
  );
  after(() => fork?.stop());

  for (const pair of c.pairs) {
    test(`${c.name} ${pair.name}: each aggregator's route executes`, (t) =>
      scrubbing(async () => {
        await fork.resetToHead();
        const caller = await fork.deploySwapCaller();
        const [forEoa, forContract] = await Promise.all([routesFor(pair, fork.account.address), routesFor(pair, caller)]);
        await t.test("from an EOA", (st) => scrubbing(() => executeEach(st, forEoa, pair, (r) => executeFromEoa(fork, r))));
        await t.test("from a contract", (st) => scrubbing(() => executeEach(st, forContract, pair, (r) => executeFromContract(fork, caller, r))));
      }),
    );
  }
}
