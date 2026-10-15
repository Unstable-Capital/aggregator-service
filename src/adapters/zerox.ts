import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  decodeFunctionData,
  fallback,
  http,
  isAddressEqual,
  parseAbi,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { z } from "zod";
import { rejectRoute } from "../check.ts";
import { errorMessage } from "../log.ts";
import { TtlCache } from "../net/cache.ts";
import { address, hex, uint } from "../schema.ts";
import type { Adapter } from "../types.ts";

// https://0x.org/docs/api#tag/Swap/operation/swap::allowanceHolder::getQuote (needs an API key)
const API = "https://api.0x.org/swap/allowance-holder/quote";
/**
 * AllowanceHolder (the Cancun deployment): the call target and spender. Verified 2026-10-15 on both chains:
 * identical code, dispatching exec. `exec(operator, token, amount, target, data)` lets `operator` pull `amount` of
 * `token` from the caller during the call, then calls `target` with `data`: a generic forwarder, so pinning it pins
 * nothing about the swap. Operator and target must also be the genuine Settler (settlerRegistry), and `data` its
 * `execute`, whose slippage struct is the minimum and recipient Settler enforces. The Permit2 flow is not used: its
 * spender (Permit2) differs from the call target.
 */
export const ALLOWANCE_HOLDER: Address = "0x0000000000001fF3684f28c67538d4D072C22734";
/** 0x's Settler registry, the same on every chain; feature 2 is the taker-submitted Settler that AllowanceHolder calls. */
const REGISTRY: Address = "0x00000000000004533Fe15556B1E086BB1A72cEae";
const TAKER_SUBMITTED = 2n;
const SETTLER_TTL_MS = 5 * 60_000;
/** RFQ market makers; their signed orders expire within seconds. */
const EXCLUDED = ["0x_RFQ"];

const allowanceHolderAbi = parseAbi(["function exec(address operator, address token, uint256 amount, address target, bytes data) payable returns (bytes result)"]);
/**
 * Settler's taker-submitted entry point. After the actions it checks its own balance of `buyToken` is at least
 * `minAmountOut` and pays all of it to `recipient`. Other entry points (executeWithPermit, metatransactions) are
 * refused.
 */
const settlerAbi = parseAbi([
  "function execute((address recipient, address buyToken, uint256 minAmountOut) slippage, bytes[] actions, bytes32 zid) payable returns (bool)",
]);
const registryAbi = parseAbi(["function ownerOf(uint256 tokenId) view returns (address)", "function prev(uint128 featureId) view returns (address)"]);

/** What the call does: the token and amount pulled, the Settler it goes to, and Settler's slippage check. */
function decodeExec(data: Hex) {
  const [operator, token, amount, target, inner] = decodeFunctionData({ abi: allowanceHolderAbi, data }).args;
  if (!isAddressEqual(operator, target)) rejectRoute(`0x exec lets ${operator} pull the input but calls ${target}`);
  let slippage: { recipient: Address; buyToken: Address; minAmountOut: bigint };
  try {
    [slippage] = decodeFunctionData({ abi: settlerAbi, data: inner }).args;
  } catch {
    return rejectRoute(`0x exec forwards ${inner.slice(0, 10)}, not Settler's execute`);
  }
  return { token, amount, settler: target, ...slippage };
}

export interface SettlerRegistry {
  /** Chains with an RPC to read the registry on; 0x is enabled on these only. */
  chains: number[];
  /** The genuine Settlers on `chainId`: the current one, then the previous one if any. */
  settlers(chainId: number): Promise<Address[]>;
}

/**
 * The genuine taker-submitted Settler per chain, read from 0x's registry through a read-only RPC (0x: never
 * hardcode a Settler address). `ownerOf(2)` is the current one; a revert means Settler is paused, and then nothing
 * is accepted. `prev(2)` is the one before, which the API keeps using for a while after a redeploy ("dwell time").
 * Cached 5 min. Several URLs for a chain are tried in order. RPC errors are reported without the URL, which may carry
 * an API key.
 */
export function settlerRegistry(rpcUrls: Record<number, string | string[]>, fetchFn?: typeof fetch): SettlerRegistry {
  const transport = (url: string) => http(url, { timeout: 5_000, retryCount: 1, ...(fetchFn && { fetchFn }) });
  const clients = new Map(
    Object.entries(rpcUrls)
      .map(([chainId, urls]) => [Number(chainId), typeof urls === "string" ? [urls] : urls] as const)
      .filter(([, list]) => list.length > 0)
      .map(([chainId, list]) => [chainId, createPublicClient({ transport: list.length === 1 ? transport(list[0]!) : fallback(list.map(transport)) })]),
  );
  const cache = new TtlCache<Address[]>(SETTLER_TTL_MS);
  return {
    chains: [...clients.keys()],
    settlers: (chainId) =>
      cache.get(String(chainId), async () => {
        const client = clients.get(chainId);
        if (!client) throw new Error(`0x: no RPC for chain ${chainId}`);
        try {
          const current = await client.readContract({ address: REGISTRY, abi: registryAbi, functionName: "ownerOf", args: [TAKER_SUBMITTED] });
          const previous = await client.readContract({ address: REGISTRY, abi: registryAbi, functionName: "prev", args: [TAKER_SUBMITTED] }).catch((err: unknown) => {
            // A revert means there is no previous Settler; any other error fails the lookup (not cached).
            if (err instanceof BaseError && err.walk((e) => e instanceof ContractFunctionRevertedError)) return zeroAddress;
            throw err;
          });
          return previous === zeroAddress ? [current] : [current, previous];
        } catch (err) {
          const why = (err as { shortMessage?: string }).shortMessage ?? errorMessage(err);
          throw new Error(`0x: no genuine Settler known on chain ${chainId}: ${why.replace(/https?:\/\/\S+/g, "<rpc>")}`);
        }
      }),
  };
}

const quoteResponse = z.object({
  liquidityAvailable: z.boolean(),
  buyAmount: uint.optional(),
  minBuyAmount: uint.optional(),
  transaction: z.object({ to: address, data: hex, gas: uint.nullish(), gasPrice: uint.optional(), value: uint }).optional(),
  issues: z.object({ allowance: z.object({ spender: address }).nullish() }).optional(),
  route: z.object({ fills: z.array(z.looseObject({ source: z.string() })) }).optional(),
});

/** 0x on the chains `registry` can read; see settlerRegistry. */
export function zeroX(apiKey: string, registry: SettlerRegistry): Adapter {
  return {
    name: "zerox",
    routers: Object.fromEntries(registry.chains.map((chainId) => [chainId, ALLOWANCE_HOLDER])),
    excludedSources: EXCLUDED,
    ratePerSecond: 5,

    async quote(req, excluded, { request }) {
      const params = new URLSearchParams({
        chainId: String(req.chainId),
        sellToken: req.tokenIn,
        buyToken: req.tokenOut,
        sellAmount: req.amountIn.toString(),
        taker: req.sender,
        recipient: req.recipient,
        slippageBps: String(req.slippageBps),
      });
      if (excluded.length) params.set("excludedSources", excluded.join(","));
      const q = await request(`${API}?${params}`, quoteResponse, { headers: { "0x-api-key": apiKey, "0x-version": "v2" } });
      if (!q.liquidityAvailable) throw new Error("0x: no liquidity for this pair and size");
      if (!q.transaction || q.buyAmount === undefined || q.minBuyAmount === undefined) throw new Error("0x: quote without transaction or amounts");
      const exec = decodeExec(q.transaction.data);
      const genuine = await registry.settlers(req.chainId);
      if (!genuine.some((s) => isAddressEqual(s, exec.settler))) rejectRoute(`0x calls ${exec.settler}, not the registry's Settler (${genuine.join(", ")})`);
      if (exec.minAmountOut !== q.minBuyAmount) rejectRoute(`0x calldata minimum ${exec.minAmountOut}, API says ${q.minBuyAmount}`);
      return {
        router: q.transaction.to,
        // `issues.allowance` is reported only when the taker's allowance is short (always, for an executor that
        // clears its allowances); otherwise the spender is AllowanceHolder by design.
        spender: q.issues?.allowance?.spender ?? ALLOWANCE_HOLDER,
        data: q.transaction.data,
        value: q.transaction.value,
        amountIn: exec.amount,
        amountOut: q.buyAmount,
        minAmountOut: exec.minAmountOut,
        gasEstimate: q.transaction.gas ?? 0n,
        ...(q.transaction.gasPrice !== undefined && { gasPriceWei: q.transaction.gasPrice }),
        sources: q.route?.fills.map((f) => f.source) ?? [],
        decoded: { tokenIn: exec.token, tokenOut: exec.buyToken, recipient: exec.recipient },
      };
    },
  };
}
