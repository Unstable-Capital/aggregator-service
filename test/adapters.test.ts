import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, encodeFunctionData, encodeFunctionResult, parseAbi, zeroAddress, type Address, type Hex } from "viem";
import { CHAIN_IDS, defaultAdapters, kyberswap, oneInch, paraswap, ROUTERS, rpcUrlsFromEnv, settlerRegistry, zeroX } from "../src/adapters/index.ts";
import { createKyberSwap } from "../src/adapters/kyberswap.ts";
import { checkQuote, minOutFor } from "../src/check.ts";
import type { Adapter, QuoteRequest } from "../src/types.ts";
import { context, fakeFetch, fixture, OTHER, request, SENDER, untilAborted, USDC, WETH, WSTETH } from "./helpers/fake.ts";

const KYBER_ROUTER = "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5";
const AUGUSTUS = "0x6A000F20005980200259B80c5102003040001068";
const ALLOWANCE_HOLDER = "0x0000000000001fF3684f28c67538d4D072C22734";
const ONEINCH_ROUTER = "0x111111125421cA6dc452d289314280a0f8842A65";

/** Quote through `adapter` over `fetchImpl`, then run the common checks: the route as it would be returned. */
const quoteAndCheck = async (adapter: Adapter, fetchImpl: typeof fetch, req: QuoteRequest = request()) =>
  checkQuote(req, adapter, adapter.excludedSources, await adapter.quote(req, adapter.excludedSources, context(fetchImpl)));

// ---- KyberSwap ----

const dex = (dexId: string, name = dexId, tags: string[] = []) => ({ dexId, name, isEnabled: true, tags: tags.map((t) => ({ name: t })) });
/** ks-setting's paginated source list, serving `pages` by the `page` parameter. */
const dexPages = (...pages: object[][]) => (url: URL) => ({
  code: 0,
  data: { dexes: pages[Number(url.searchParams.get("page")) - 1] ?? [], pagination: { totalItems: pages.flat().length } },
});

const kyberFakes = (over: { routes?: unknown; build?: unknown; dexes?: unknown; dexesStatus?: number } = {}) =>
  fakeFetch([
    { match: /ks-setting\.kyberswap\.com/, status: over.dexesStatus ?? 200, body: over.dexes ?? fixture("kyberswap-dexes") },
    { match: /\/api\/v1\/routes\?/, body: over.routes ?? fixture("kyberswap-routes") },
    { match: /\/api\/v1\/route\/build/, body: over.build ?? fixture("kyberswap-build") },
  ]);
const excludedParam = (calls: { url: URL }[]) => calls.find((c) => c.url.pathname.endsWith("/routes"))!.url.searchParams.get("excludedSources")!.split(",");

test("KyberSwap: parses routes + build, decodes the router call, and passes every check", async () => {
  const f = kyberFakes();
  const req = request();
  const adapter = createKyberSwap();
  const q = await adapter.quote(req, adapter.excludedSources, context(f.fetch));
  const build = (fixture("kyberswap-build") as { data: { amountOut: string; gas: string } }).data;
  assert.equal(q.router, KYBER_ROUTER);
  assert.equal(q.spender, KYBER_ROUTER);
  assert.equal(q.amountIn, req.amountIn);
  assert.equal(q.amountOut, BigInt(build.amountOut));
  assert.equal(q.minAmountOut, minOutFor(BigInt(build.amountOut), 50)); // the tamper test shows it comes from the calldata
  assert.equal(q.gasEstimate, BigInt(build.gas));
  assert.deepEqual(q.decoded, { tokenIn: USDC, tokenOut: WSTETH, recipient: SENDER });
  assert.deepEqual(q.sources, ["uniswapv3", "lido-steth", "lido"]);
  assert.ok(q.amountOutUsd! > 4_000 && q.amountOutUsd! < 6_000);
  assert.ok(checkQuote(req, adapter, adapter.excludedSources, q));

  // The route summary goes back to /build verbatim (unknown fields included), for our sender and recipient.
  const [, routesCall, buildCall] = f.calls;
  const sent = buildCall!.body as { routeSummary: unknown; sender: string; recipient: string; slippageTolerance: number };
  assert.deepEqual(sent.routeSummary, (fixture("kyberswap-routes") as { data: { routeSummary: unknown } }).data.routeSummary);
  assert.deepEqual([sent.sender, sent.recipient, sent.slippageTolerance], [SENDER, SENDER, 50]);
  assert.equal(routesCall!.url.searchParams.get("excludeRFQSources"), "true");
  for (const s of ["generic-arm", "metric-propamm", "bebop", "fermi", "titan-prop", "pmm-20"]) assert.ok(excludedParam(f.calls).includes(s), s);
  for (const s of ["curve", "lido", "9mm-pro-v2"]) assert.ok(!excludedParam(f.calls).includes(s), s);
});

test("KyberSwap: its own source list adds sources only it marks (RFQ tag, prop name), across pages", async () => {
  const page1 = [...Array.from({ length: 98 }, (_, i) => dex(`amm-${i}`)), dex("acme-mm", "Acme", ["RFQ sources"]), dex("curve", "Curve")];
  const page2 = [dex("zeta", "Zeta Prop"), dex("lido", "Lido wstETH")];
  const f = kyberFakes({ dexes: dexPages(page1, page2) });
  await createKyberSwap().quote(request(), kyberswap.excludedSources, context(f.fetch));
  assert.deepEqual(f.calls.filter((c) => c.url.hostname === "ks-setting.kyberswap.com").map((c) => c.url.searchParams.get("page")), ["1", "2"]);
  // Neither is in the static list or matched by name alone: only Kyber's list catches them.
  for (const s of ["acme-mm", "zeta"]) {
    assert.ok(!kyberswap.excludedSources.includes(s), s);
    assert.ok(excludedParam(f.calls).includes(s), s);
  }
  for (const s of ["curve", "lido", "amm-0"]) assert.ok(!excludedParam(f.calls).includes(s), s);
});

test("KyberSwap: a failed source-list refresh keeps the last good list; none at all leaves the static list", async () => {
  const adapter = createKyberSwap({ listTtlMs: 0 });
  await adapter.quote(request(), adapter.excludedSources, context(kyberFakes({ dexes: dexPages([dex("zeta", "Zeta Prop")]) }).fetch));
  const down = kyberFakes({ dexesStatus: 503 });
  await adapter.quote(request(), adapter.excludedSources, context(down.fetch));
  assert.ok(excludedParam(down.calls).includes("zeta"));

  const fresh = kyberFakes({ dexesStatus: 503 });
  const q = await createKyberSwap().quote(request({ chainId: 8453 }), kyberswap.excludedSources, context(fresh.fetch));
  assert.ok(q.data.startsWith("0xe21fd0e9"));
  assert.ok(excludedParam(fresh.calls).includes("titan-prop"));
});

test("KyberSwap: a hung source list holds the quote back only briefly, on its own time limit", async () => {
  const f = kyberFakes();
  let listSignal: AbortSignal | undefined;
  const hung = ((input: string | URL, init?: RequestInit) => {
    if (!/ks-setting/.test(String(input))) return f.fetch(input, init);
    listSignal = init!.signal!;
    return untilAborted(listSignal);
  }) as typeof fetch;
  const ctx = context(hung);
  const started = Date.now();
  const q = await createKyberSwap({ listWaitMs: 50 }).quote(request(), kyberswap.excludedSources, ctx);
  assert.ok(Date.now() - started < 1_000);
  assert.ok(q.data.startsWith("0xe21fd0e9"));
  // The list's request has its own signal: dropping the quote does not cancel it.
  assert.notEqual(listSignal, ctx.signal);
});

test("KyberSwap: an error code, an unexpected body or a mismatched amount is an error", async () => {
  await assert.rejects(kyberswap.quote(request(), [], context(kyberFakes({ routes: { code: 4008, message: "route not found" } }).fetch)), /KyberSwap routes: code 4008 route not found/);
  const build = fixture("kyberswap-build") as { data: Record<string, unknown> };
  await assert.rejects(
    kyberswap.quote(request(), [], context(kyberFakes({ build: { ...build, data: { ...build.data, data: "0xnothex" } } }).fetch)),
    /unexpected response from \/ethereum\/api\/v1\/route\/build: data\.data: invalid hex/,
  );
  await assert.rejects(
    kyberswap.quote(request(), [], context(kyberFakes({ build: { ...build, data: { ...build.data, amountIn: "4999999999" } } }).fetch)),
    /calldata pulls 5000000000, response says 4999999999/,
  );
});

const kyberAbi = parseAbi([
  "struct SwapDescriptionV2 { address srcToken; address dstToken; address[] srcReceivers; uint256[] srcAmounts; address[] feeReceivers; uint256[] feeAmounts; address dstReceiver; uint256 amount; uint256 minReturnAmount; uint256 flags; bytes permit; }",
  "struct SwapExecutionParams { address callTarget; address approveTarget; bytes targetData; SwapDescriptionV2 desc; bytes clientData; }",
  "function swap(SwapExecutionParams execution) payable returns (uint256 returnAmount, uint256 gasUsed)",
]);
type KyberDesc = { srcToken: Address; dstToken: Address; dstReceiver: Address; amount: bigint; minReturnAmount: bigint };

/** The captured build with one calldata field (and optionally the response) changed. */
function tamperedKyberBuild(desc: Partial<KyberDesc>, response: Record<string, unknown> = {}) {
  const build = fixture("kyberswap-build") as { data: { data: Hex } };
  const [execution] = decodeFunctionData({ abi: kyberAbi, data: build.data.data }).args;
  const data = encodeFunctionData({ abi: kyberAbi, functionName: "swap", args: [{ ...execution, desc: { ...execution.desc, ...desc } }] });
  return { ...build, data: { ...build.data, data, ...response } };
}

test("KyberSwap: tampered calldata or response fields are refused, each by its own check", async () => {
  const cases: [string, ReturnType<typeof tamperedKyberBuild>, RegExp][] = [
    ["receiver", tamperedKyberBuild({ dstReceiver: OTHER }), /calldata pays 0x2222/],
    ["minimum", tamperedKyberBuild({ minReturnAmount: 1n }), /minAmountOut 1 inconsistent/],
    ["token out", tamperedKyberBuild({ dstToken: WETH }), /calldata buys 0xC02a/],
    ["token in", tamperedKyberBuild({ srcToken: WETH }), /calldata sells 0xC02a/],
    ["amount", tamperedKyberBuild({ amount: 4_999_999_999n }, { amountIn: "4999999999" }), /built amountIn 4999999999, requested 5000000000/],
    ["router", tamperedKyberBuild({}, { routerAddress: OTHER }), /router 0x2222.* is not the pinned 0x6131/],
    ["value", tamperedKyberBuild({}, { transactionValue: "1" }), /needs 1 wei of native value/],
  ];
  assert.ok(await quoteAndCheck(kyberswap, kyberFakes({ build: tamperedKyberBuild({}) }).fetch), "unchanged re-encoding passes");
  for (const [field, build, why] of cases) await assert.rejects(quoteAndCheck(kyberswap, kyberFakes({ build }).fetch), why, field);
});

// ---- ParaSwap ----

const paraswapFakes = (tx: unknown = fixture("paraswap-transaction"), priceRoute: Record<string, unknown> = {}) => {
  const prices = fixture("paraswap-prices") as { priceRoute: Record<string, unknown> };
  return fakeFetch([
    { match: /\/prices\?/, body: { priceRoute: { ...prices.priceRoute, ...priceRoute } } },
    { match: /\/transactions\/1\?/, body: tx },
  ]);
};

test("ParaSwap: parses prices + transaction, decodes swapExactAmountIn, and passes every check", async () => {
  const f = paraswapFakes();
  const req = request();
  const q = await paraswap.quote(req, paraswap.excludedSources, context(f.fetch));
  const route = (fixture("paraswap-prices") as { priceRoute: { destAmount: string; gasCost: string } }).priceRoute;
  assert.equal(q.router, AUGUSTUS);
  assert.equal(q.spender, AUGUSTUS);
  assert.equal(q.amountIn, req.amountIn);
  assert.equal(q.amountOut, BigInt(route.destAmount));
  assert.equal(q.minAmountOut, minOutFor(BigInt(route.destAmount), 50));
  assert.equal(q.gasEstimate, BigInt(route.gasCost));
  assert.deepEqual(q.decoded, { tokenIn: USDC, tokenOut: WSTETH, recipient: SENDER });
  assert.deepEqual([...new Set(q.sources)], ["pancakeswapv3", "uniswapv3", "lido", "wsteth"]);
  assert.ok(checkQuote(req, paraswap, paraswap.excludedSources, q));

  const [pricesCall, txCall] = f.calls;
  // Decimals always, from the request (ParaSwap needs them for tokens outside its list, e.g. on Base).
  assert.deepEqual(["srcDecimals", "destDecimals"].map((k) => pricesCall!.url.searchParams.get(k)), ["6", "18"]);
  await paraswap.quote({ ...req, tokenInDecimals: 8, tokenOutDecimals: 6 }, [], context(f.fetch));
  assert.deepEqual(["srcDecimals", "destDecimals"].map((k) => f.calls[2]!.url.searchParams.get(k)), ["8", "6"]);
  for (const [k, v] of Object.entries({ excludeRFQ: "true", version: "6.2", includeContractMethods: "swapExactAmountIn", side: "SELL" })) {
    assert.equal(pricesCall!.url.searchParams.get(k), v, k);
  }
  assert.match(pricesCall!.url.searchParams.get("excludeDEXS")!, /ParaSwapLimitOrders/);
  const body = txCall!.body as { userAddress: string; receiver: string; slippage: number; priceRoute: unknown };
  assert.deepEqual([body.userAddress, body.receiver, body.slippage], [SENDER, SENDER, 50]);
  assert.deepEqual(body.priceRoute, route);
});

test("ParaSwap: an HTTP error carries the API's message", async () => {
  const f = fakeFetch([{ match: /\/prices\?/, status: 400, body: { error: "No routes found with enough liquidity" } }]);
  await assert.rejects(paraswap.quote(request(), [], context(f.fetch)), /HTTP 400: No routes found with enough liquidity/);
});

test("ParaSwap requests elfomo exclusion and refuses ignored exclusions in primary or fallback route metadata", async () => {
  for (const exchange of [{ exchange: "elfomo" }, { exchange: " ELFOMO " }, { exchange: "uniswapv3", fallback: { exchange: "elfomo" } }]) {
    const f = paraswapFakes(undefined, { bestRoute: [{ swaps: [{ swapExchanges: [exchange] }] }] });
    await assert.rejects(quoteAndCheck(paraswap, f.fetch), /excluded source\(s\).*elfomo/i);
    assert.ok(f.calls[0]!.url.searchParams.get("excludeDEXS")!.split(",").includes("elfomo"));
  }
  const f = paraswapFakes();
  assert.ok(await quoteAndCheck(paraswap, f.fetch));
});

const augustusAbi = parseAbi([
  "struct GenericData { address srcToken; address destToken; uint256 fromAmount; uint256 toAmount; uint256 quotedAmount; bytes32 metadata; address beneficiary; }",
  "function swapExactAmountIn(address executor, GenericData swapData, uint256 partnerAndFee, bytes permit, bytes executorData) payable returns (uint256 receivedAmount, uint256 paraswapShare, uint256 partnerShare)",
]);
type ParaswapData = { srcToken: Address; destToken: Address; fromAmount: bigint; toAmount: bigint; beneficiary: Address };

/** The captured transaction with one calldata field (and optionally the response) changed. */
function tamperedParaswapTx(swapData: Partial<ParaswapData>, response: Record<string, unknown> = {}) {
  const tx = fixture("paraswap-transaction") as { data: Hex };
  const [executor, data, ...rest] = decodeFunctionData({ abi: augustusAbi, data: tx.data }).args;
  return { ...tx, data: encodeFunctionData({ abi: augustusAbi, functionName: "swapExactAmountIn", args: [executor, { ...data, ...swapData }, ...rest] }), ...response };
}

test("ParaSwap: tampered calldata or response fields are refused, each by its own check", async () => {
  const cases: [string, ReturnType<typeof paraswapFakes>, RegExp][] = [
    ["beneficiary", paraswapFakes(tamperedParaswapTx({ beneficiary: OTHER })), /calldata pays 0x2222/],
    ["minimum", paraswapFakes(tamperedParaswapTx({ toAmount: 1n })), /minAmountOut 1 inconsistent/],
    ["token out", paraswapFakes(tamperedParaswapTx({ destToken: WETH })), /calldata buys 0xC02a/],
    ["token in", paraswapFakes(tamperedParaswapTx({ srcToken: WETH })), /calldata sells 0xC02a/],
    ["amount", paraswapFakes(tamperedParaswapTx({ fromAmount: 4_999_999_999n })), /built amountIn 4999999999/],
    ["router", paraswapFakes(tamperedParaswapTx({}, { to: OTHER })), /router 0x2222.* is not the pinned 0x6A00/],
    ["spender", paraswapFakes(undefined, { tokenTransferProxy: OTHER }), /spender 0x2222.* differs from call target/],
    ["value", paraswapFakes(tamperedParaswapTx({}, { value: "1" })), /needs 1 wei of native value/],
  ];
  assert.ok(await quoteAndCheck(paraswap, paraswapFakes(tamperedParaswapTx({})).fetch), "unchanged re-encoding passes");
  // A zero beneficiary means msg.sender, the request's sender.
  assert.ok(await quoteAndCheck(paraswap, paraswapFakes(tamperedParaswapTx({ beneficiary: zeroAddress })).fetch));
  for (const [field, f, why] of cases) await assert.rejects(quoteAndCheck(paraswap, f.fetch), why, field);
});

// ---- 0x ----

const SETTLER: Address = "0x7d6839415693801E94cDC4A7d732C9a3FDBbd1D7";
const PREVIOUS_SETTLER: Address = "0x4f6f91599858bf0d19fabCF2c5d591fE13f7C059";
const registry = { chains: [1], settlers: async () => [SETTLER, PREVIOUS_SETTLER] };
const execAbi = parseAbi(["function exec(address operator, address token, uint256 amount, address target, bytes data) payable returns (bytes)"]);
const settlerAbi = parseAbi(["function execute((address recipient, address buyToken, uint256 minAmountOut) slippage, bytes[] actions, bytes32 zid) payable returns (bool)"]);
const buyAmount = 1_691_000_000_000_000_000n;

/** An AllowanceHolder quote whose exec and Settler call are built from `over` (defaults: what the request asks). */
function zeroXQuote(
  over: { operator?: Address; target?: Address; token?: Address; amount?: bigint; recipient?: Address; buyToken?: Address; min?: bigint; inner?: Hex } = {},
  response: Record<string, unknown> = {},
) {
  const min = over.min ?? minOutFor(buyAmount, 50);
  const slippage = { recipient: over.recipient ?? SENDER, buyToken: over.buyToken ?? WSTETH, minAmountOut: min };
  const inner = over.inner ?? encodeFunctionData({ abi: settlerAbi, args: [slippage, ["0x1234"], `0x${"00".repeat(32)}`] });
  const settler = over.target ?? SETTLER;
  return {
    liquidityAvailable: true,
    buyAmount: buyAmount.toString(),
    minBuyAmount: minOutFor(buyAmount, 50).toString(),
    sellAmount: "5000000000",
    transaction: {
      to: ALLOWANCE_HOLDER.toLowerCase(),
      data: encodeFunctionData({ abi: execAbi, args: [over.operator ?? settler, over.token ?? USDC, over.amount ?? 5_000_000_000n, settler, inner] }),
      gas: "310000",
      gasPrice: "70000000",
      value: "0",
    },
    issues: { allowance: { actual: "0", spender: ALLOWANCE_HOLDER.toLowerCase() }, balance: null, simulationIncomplete: false },
    route: { fills: [{ from: USDC, to: WSTETH, source: "Uniswap_V3", proportionBps: "10000" }] },
    ...response,
  };
}
const zeroXFetch = (body: unknown) => fakeFetch([{ match: /api\.0x\.org/, body }]);

test("0x (keyed): decodes exec and Settler's execute, checks the Settler against the registry, sends the key", async () => {
  const f = zeroXFetch(zeroXQuote({ recipient: OTHER }));
  const adapter = zeroX("test-key", registry);
  assert.deepEqual(adapter.routers, { 1: ALLOWANCE_HOLDER });
  const req = request({ recipient: OTHER });
  const q = await adapter.quote(req, adapter.excludedSources, context(f.fetch));
  assert.deepEqual([q.router, q.spender, q.amountIn, q.minAmountOut, q.gasEstimate, q.gasPriceWei], [ALLOWANCE_HOLDER, ALLOWANCE_HOLDER, 5_000_000_000n, minOutFor(buyAmount, 50), 310_000n, 70_000_000n]);
  assert.deepEqual(q.decoded, { tokenIn: USDC, tokenOut: WSTETH, recipient: OTHER });
  assert.deepEqual(q.sources, ["Uniswap_V3"]);
  assert.ok(checkQuote(req, adapter, adapter.excludedSources, q));
  const call = f.calls[0]!;
  assert.equal(call.headers["0x-api-key"], "test-key");
  assert.equal(call.headers["0x-version"], "v2");
  assert.deepEqual(["taker", "recipient", "slippageBps", "excludedSources"].map((k) => call.url.searchParams.get(k)), [SENDER, OTHER, "50", "0x_RFQ"]);
  // The previous Settler is accepted too: the API keeps using it for a while after a redeploy.
  assert.ok(await quoteAndCheck(adapter, zeroXFetch(zeroXQuote({ target: PREVIOUS_SETTLER })).fetch));
});

test("0x: a forwarder call to anything but the genuine Settler's execute, or a tampered field, is refused", async () => {
  const adapter = zeroX("k", registry);
  const cases: [string, unknown, RegExp][] = [
    ["operator", zeroXQuote({ operator: OTHER }), /exec lets 0x2222.* pull the input but calls 0x7d68/],
    ["target", zeroXQuote({ operator: OTHER, target: OTHER }), /0x calls 0x2222.*, not the registry's Settler/],
    ["inner call", zeroXQuote({ inner: "0xdeadbeef00" }), /exec forwards 0xdeadbeef, not Settler's execute/],
    ["recipient", zeroXQuote({ recipient: OTHER }), /calldata pays 0x2222/],
    ["buy token", zeroXQuote({ buyToken: WETH }), /calldata buys 0xC02a/],
    ["sell token", zeroXQuote({ token: WETH }), /calldata sells 0xC02a/],
    ["amount", zeroXQuote({ amount: 1n }), /built amountIn 1, requested 5000000000/],
    ["minimum", zeroXQuote({ min: 1n }), /calldata minimum 1, API says/],
    ["router", zeroXQuote({}, { transaction: { ...zeroXQuote().transaction, to: OTHER } }), /router 0x2222.* is not the pinned 0x0000/],
    ["value", zeroXQuote({}, { transaction: { ...zeroXQuote().transaction, value: "1" } }), /needs 1 wei of native value/],
    ["Permit2 spender", zeroXQuote({}, { issues: { allowance: { spender: "0x000000000022D473030F116dDEE9F6B43aC78BA3" } } }), /spender 0x0000.*8BA3 differs from call target/],
  ];
  for (const [field, body, why] of cases) await assert.rejects(quoteAndCheck(adapter, zeroXFetch(body).fetch), why, field);
  await assert.rejects(adapter.quote(request(), [], context(zeroXFetch({ liquidityAvailable: false, zid: "0x1" }).fetch)), /no liquidity/);
  const unreadable = zeroX("k", { chains: [1], settlers: () => Promise.reject(new Error("0x: no genuine Settler known on chain 1")) });
  await assert.rejects(quoteAndCheck(unreadable, zeroXFetch(zeroXQuote()).fetch), /no genuine Settler known/);
});

const registryAbi = parseAbi(["function ownerOf(uint256 tokenId) view returns (address)", "function prev(uint128 featureId) view returns (address)"]);
/** A JSON-RPC endpoint answering the registry's eth_calls: an address, a revert, or an HTTP failure. */
const registryRpc = (answer: (fn: "ownerOf" | "prev") => Address | "revert" | "down") =>
  (async (_input: string | URL, init?: RequestInit) => {
    const { id, params } = JSON.parse(String(init!.body)) as { id: number; params: [{ data: Hex }] };
    const fn = decodeFunctionData({ abi: registryAbi, data: params[0].data }).functionName;
    const out = answer(fn);
    if (out === "down") return new Response("bad gateway", { status: 502 });
    const body = out === "revert" ? { jsonrpc: "2.0", id, error: { code: 3, message: "execution reverted", data: "0x" } } : { jsonrpc: "2.0", id, result: encodeFunctionResult({ abi: registryAbi, functionName: fn, result: out }) };
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;

test("0x Settler registry: current and previous Settler; a paused or unreachable registry fails without leaking the RPC URL", async () => {
  const rpcUrl = "https://rpc.example/v2/SECRET-KEY";
  const lookup = (answer: Parameters<typeof registryRpc>[0]) => settlerRegistry({ 8453: rpcUrl }, registryRpc(answer)).settlers(8453);
  assert.deepEqual(settlerRegistry({ 8453: rpcUrl }).chains, [8453]);
  assert.deepEqual(await lookup((fn) => (fn === "ownerOf" ? SETTLER : PREVIOUS_SETTLER)), [SETTLER, PREVIOUS_SETTLER]);
  assert.deepEqual(await lookup((fn) => (fn === "ownerOf" ? SETTLER : "revert")), [SETTLER]);
  await assert.rejects(lookup(() => "revert"), /no genuine Settler known on chain 8453: The contract function "ownerOf" reverted/);
  await assert.rejects(lookup((fn) => (fn === "ownerOf" ? SETTLER : "down")), (err: Error) => /HTTP request failed/.test(err.message) && !err.message.includes("SECRET"));
});

test("0x Settler registry: several RPC URLs for a chain are tried in order", async () => {
  const healthy = registryRpc((fn) => (fn === "ownerOf" ? SETTLER : "revert"));
  const asked: string[] = [];
  const fetchFn = (async (input: string | URL, init?: RequestInit) => {
    asked.push(new URL(String(input)).host);
    return String(input).includes("first") ? new Response("bad gateway", { status: 502 }) : healthy(input, init);
  }) as typeof fetch;
  assert.deepEqual(await settlerRegistry({ 1: ["https://first.example", "https://second.example"] }, fetchFn).settlers(1), [SETTLER]);
  assert.equal(asked[0], "first.example");
  assert.ok(asked.includes("second.example"));
  assert.deepEqual(settlerRegistry({ 1: [], 8453: ["https://a.example"] }).chains, [8453]);
});

test("defaultAdapters: keyless ones always; 0x with its key on the chains with an RPC (plural comma-separated names or singular); 1inch with its key", () => {
  const names = (env: NodeJS.ProcessEnv) => defaultAdapters(env).map((a) => a.name);
  const zeroXChains = (env: NodeJS.ProcessEnv) => Object.keys(defaultAdapters({ ZERO_X_API_KEY: "k", ...env }).find((a) => a.name === "zerox")?.routers ?? {}).map(Number);
  assert.deepEqual(names({}), ["kyberswap", "paraswap"]);
  assert.deepEqual(names({ ZERO_X_API_KEY: "k" }), ["kyberswap", "paraswap"]); // no RPC to find Settler with
  assert.deepEqual(names({ ONEINCH_API_KEY: "k" }), ["kyberswap", "paraswap", "oneinch"]);
  assert.deepEqual(zeroXChains({ BASE_RPC_URLS: "https://a.example, https://b.example" }), [8453]);
  assert.deepEqual(zeroXChains({ ETH_RPC_URL: "https://a.example" }), [1]);
  assert.deepEqual(zeroXChains({ ETH_RPC_URLS: "https://a.example", BASE_RPC_URL: "https://b.example" }), [1, 8453]);
  assert.deepEqual(zeroXChains({ ETH_RPC_URLS: "", BASE_RPC_URLS: " , " }), []);
  // The plural form wins; blanks and spaces are dropped.
  assert.deepEqual(rpcUrlsFromEnv({ ETH_RPC_URLS: " https://a.example ,https://b.example,", ETH_RPC_URL: "https://c.example" }, "ETH"), ["https://a.example", "https://b.example"]);
  assert.deepEqual(rpcUrlsFromEnv({ ETH_RPC_URLS: "", ETH_RPC_URL: "https://c.example" }, "ETH"), ["https://c.example"]);
});

test("ROUTERS: every aggregator's pinned router on Ethereum and Base, as its adapter enforces it", () => {
  const adapters = [kyberswap, paraswap, zeroX("k", { chains: [...CHAIN_IDS], settlers: async () => [] }), oneInch("k")];
  assert.deepEqual(Object.keys(ROUTERS).map(Number), [...CHAIN_IDS]);
  for (const chainId of CHAIN_IDS) {
    assert.deepEqual(Object.keys(ROUTERS[chainId]!).toSorted(), adapters.map((a) => a.name).toSorted());
    for (const a of adapters) assert.equal(ROUTERS[chainId]![a.name], a.routers[chainId], `${a.name} on ${chainId}`);
  }
  assert.deepEqual(ROUTERS[1], { kyberswap: KYBER_ROUTER, paraswap: AUGUSTUS, zerox: ALLOWANCE_HOLDER, oneinch: ONEINCH_ROUTER });
  assert.ok(Object.isFrozen(ROUTERS) && Object.isFrozen(ROUTERS[8453]));
});

// ---- 1inch ----

const oneInchAbi = parseAbi([
  "struct SwapDescription { address srcToken; address dstToken; address srcReceiver; address dstReceiver; uint256 amount; uint256 minReturnAmount; uint256 flags; }",
  "function swap(address executor, SwapDescription desc, bytes data) payable returns (uint256, uint256)",
  "function unoswap(uint256 token, uint256 amount, uint256 minReturn, uint256 dex) returns (uint256)",
  "function unoswapTo(uint256 to, uint256 token, uint256 amount, uint256 minReturn, uint256 dex) returns (uint256)",
]);
const min = minOutFor(buyAmount, 50);
const oneInchSwap = (data: Hex, tx: Record<string, unknown> = {}) => ({
  dstAmount: buyAmount.toString(),
  tx: { from: SENDER, to: ONEINCH_ROUTER, data, value: "0", gas: 0, gasPrice: "70000000", ...tx },
  protocols: [[[{ name: "UNISWAP_V3", part: 100, fromTokenAddress: USDC, toTokenAddress: WSTETH }]]],
});
type OneInchDesc = { srcToken: Address; dstToken: Address; dstReceiver: Address; amount: bigint; minReturnAmount: bigint };
const genericSwap = (desc: Partial<OneInchDesc> = {}) =>
  encodeFunctionData({
    abi: oneInchAbi,
    functionName: "swap",
    args: [OTHER, { srcToken: USDC, dstToken: WSTETH, srcReceiver: OTHER, dstReceiver: SENDER, amount: 5_000_000_000n, minReturnAmount: min, flags: 0n, ...desc }, "0x"],
  });
const oneInchFetch = (body: unknown) => fakeFetch([{ match: /api\.1inch\.dev/, body }]);

test("1inch (keyed): decodes the generic swap, sends the key and from/receiver", async () => {
  const adapter = oneInch("test-key");
  const req = request({ recipient: OTHER });
  const f = oneInchFetch(oneInchSwap(genericSwap({ dstReceiver: OTHER })));
  const q = await adapter.quote(req, adapter.excludedSources, context(f.fetch));
  assert.deepEqual([q.router, q.spender, q.amountIn, q.minAmountOut, q.gasEstimate], [ONEINCH_ROUTER, ONEINCH_ROUTER, req.amountIn, min, 0n]);
  assert.deepEqual(q.decoded, { tokenIn: USDC, tokenOut: WSTETH, recipient: OTHER });
  assert.deepEqual(q.sources, ["UNISWAP_V3"]);
  assert.ok(checkQuote(req, adapter, [], q));
  const call = f.calls[0]!;
  assert.equal(call.headers.authorization, "Bearer test-key");
  assert.deepEqual(["from", "receiver", "slippage", "disableEstimate"].map((k) => call.url.searchParams.get(k)), [SENDER, OTHER, "0.5", "true"]);
});

test("1inch: the unoswap family and unknown methods are refused, and so is a tampered field or a PMM source", async () => {
  const adapter = oneInch("k");
  const unoswap = encodeFunctionData({ abi: oneInchAbi, functionName: "unoswap", args: [BigInt(USDC), 5_000_000_000n, min, BigInt(OTHER)] });
  const unoswapTo = encodeFunctionData({ abi: oneInchAbi, functionName: "unoswapTo", args: [BigInt(SENDER), BigInt(USDC), 5_000_000_000n, min, BigInt(OTHER)] });
  const pmm = { ...oneInchSwap(genericSwap()), protocols: [[[{ name: "PMM11", part: 100, fromTokenAddress: USDC, toTokenAddress: WSTETH }]]] };
  const cases: [string, unknown, RegExp][] = [
    ["unoswap", oneInchSwap(unoswap), /1inch router method 0x\w{8} is not the generic swap/],
    ["unoswapTo", oneInchSwap(unoswapTo), /1inch router method 0x\w{8} is not the generic swap/],
    ["unknown method", oneInchSwap("0xdeadbeef00"), /1inch router method 0xdeadbeef is not the generic swap/],
    ["receiver", oneInchSwap(genericSwap({ dstReceiver: OTHER })), /calldata pays 0x2222/],
    ["minimum", oneInchSwap(genericSwap({ minReturnAmount: 1n })), /minAmountOut 1 inconsistent/],
    ["token out", oneInchSwap(genericSwap({ dstToken: WETH })), /calldata buys 0xC02a/],
    ["token in", oneInchSwap(genericSwap({ srcToken: WETH })), /calldata sells 0xC02a/],
    ["amount", oneInchSwap(genericSwap({ amount: 1n })), /built amountIn 1, requested/],
    ["router", oneInchSwap(genericSwap(), { to: OTHER }), /router 0x2222.* is not the pinned 0x1111/],
    ["value", oneInchSwap(genericSwap(), { value: "1" }), /needs 1 wei of native value/],
    ["PMM source", pmm, /excluded source\(s\) PMM11/],
  ];
  assert.ok(await quoteAndCheck(adapter, oneInchFetch(oneInchSwap(genericSwap())).fetch));
  for (const [field, body, why] of cases) await assert.rejects(quoteAndCheck(adapter, oneInchFetch(body).fetch), why, field);
});

test("every adapter refuses otherwise valid swaps whose route-source evidence is missing or empty", async () => {
  const routes = fixture("kyberswap-routes") as { data: { routeSummary: { route: unknown[] } } };
  routes.data.routeSummary.route = [];
  const inch = oneInchSwap(genericSwap());
  const missingInch = { ...inch, protocols: undefined };
  const cases: [string, Adapter, typeof fetch][] = [
    ["KyberSwap empty route", createKyberSwap(), kyberFakes({ routes }).fetch],
    ["ParaSwap empty route", paraswap, paraswapFakes(undefined, { bestRoute: [] }).fetch],
    ["0x missing route", zeroX("k", registry), zeroXFetch({ ...zeroXQuote(), route: undefined }).fetch],
    ["0x empty fills", zeroX("k", registry), zeroXFetch({ ...zeroXQuote(), route: { fills: [] } }).fetch],
    ["1inch missing protocols", oneInch("k"), oneInchFetch(missingInch).fetch],
    ["1inch empty protocols", oneInch("k"), oneInchFetch({ ...inch, protocols: [] }).fetch],
  ];
  for (const [name, adapter, fetchImpl] of cases) {
    await assert.rejects(quoteAndCheck(adapter, fetchImpl), /route source metadata is missing or empty/, name);
  }
});
