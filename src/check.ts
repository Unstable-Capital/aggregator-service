import { isAddressEqual } from "viem";
import type { Adapter, AdapterQuote, QuoteRequest, Route } from "./types.ts";

/** A route that failed one of the checks below (or an adapter's own calldata check); never returned to the caller. */
export class RouteRejected extends Error {}

export const rejectRoute = (why: string): never => {
  throw new RouteRejected(`rejected: ${why}`);
};

/** Lowest acceptable output for `amountOut` at `slippageBps`, rounded down as the routers do. */
export const minOutFor = (amountOut: bigint, slippageBps: number) => (amountOut * BigInt(10_000 - slippageBps)) / 10_000n;

/**
 * Sources priced off-chain, by name, on any aggregator: RFQ makers, PMMs and limit orders (signed quotes that
 * expire), and prop AMMs (on-chain pools repriced by their maker every block: quotes can assume an update not yet
 * on-chain, and some revert on a fork, e.g. kipseli on Base, which the strategy's rehearsals would hit). Routes
 * through them are refused even when the aggregator ignored the exclusion. Checked against KyberSwap's full source
 * lists for Ethereum and Base (2026-10-15): no false positives (kokonut-cpmm, native-v3, wrapped-native pass).
 * ParaSwap's exact `elfomo` alias was matched on 2026-11-10 to ElfomoFi's documented contract at
 * https://docs.elfomo.fi/integration/; the existing `elfomofi` exclusion applies to that alias too.
 */
export const OFFCHAIN_PRICED =
  /rfq|limit.?order|(^|[^a-z])pmm|hashflow|bebop|dexalot|clipper|swaap|^native(-?v[12])?$|prop|tessera|kipseli|(^|[^a-z])metric|axima|fermi|^elfomo$|elfomofi|obric|wildca(rd|t)|^poe$/i;

/** The sources in `sources` that are priced off-chain or in `excluded` (case-insensitive). */
export function excludedIn(sources: string[], excluded: string[]): string[] {
  const deny = new Set(excluded.map((s) => s.trim().toLowerCase()));
  return [...new Set(sources.filter((s) => OFFCHAIN_PRICED.test(s.trim()) || deny.has(s.trim().toLowerCase())))];
}

export type CheckedRoute = Omit<Route, "gasCostOut" | "netAmountOut">;

/**
 * The checks that make an external route safe to hand to the executor, which approves `spender` for exactly
 * amountIn and calls `router` with `data`:
 * - the router is the one pinned for this aggregator and chain, and the spender is that same address;
 * - no native value, and the built amountIn is exactly the requested one;
 * - minAmountOut is positive, at most amountOut, and no looser than the requested slippage allows;
 * - tokens and recipient decoded from the calldata match the request (every adapter must decode all three);
 * - nonempty source evidence, with no excluded (RFQ/PMM/off-chain-priced) source, whether or not the API honoured
 *   the exclusion. Missing metadata cannot prove an exclusion was respected.
 */
export function checkQuote(req: QuoteRequest, adapter: Adapter, excluded: string[], q: AdapterQuote): CheckedRoute {
  const pinned = adapter.routers[req.chainId] ?? rejectRoute(`chain ${req.chainId} not supported`);
  if (!isAddressEqual(q.router, pinned)) rejectRoute(`router ${q.router} is not the pinned ${pinned}`);
  if (!isAddressEqual(q.spender, q.router)) rejectRoute(`spender ${q.spender} differs from call target ${q.router}`);
  if (q.value !== 0n) rejectRoute(`call needs ${q.value} wei of native value`);
  if (q.amountIn !== req.amountIn) rejectRoute(`built amountIn ${q.amountIn}, requested ${req.amountIn}`);
  if (q.amountOut <= 0n) rejectRoute("zero output");
  // 1 ppm (+1 unit) of tolerance for aggregators that round the percentage differently.
  const floor = minOutFor(q.amountOut, req.slippageBps);
  if (q.minAmountOut <= 0n || q.minAmountOut > q.amountOut || q.minAmountOut + q.amountOut / 1_000_000n + 1n < floor) {
    rejectRoute(`minAmountOut ${q.minAmountOut} inconsistent with amountOut ${q.amountOut} at ${req.slippageBps} bps (floor ${floor})`);
  }
  // Fail closed: a field an adapter could not decode is a mismatch, never a pass.
  const d = q.decoded ?? rejectRoute("calldata not decoded");
  if (!d.tokenIn || !isAddressEqual(d.tokenIn, req.tokenIn)) rejectRoute(`calldata sells ${d.tokenIn}, not ${req.tokenIn}`);
  if (!d.tokenOut || !isAddressEqual(d.tokenOut, req.tokenOut)) rejectRoute(`calldata buys ${d.tokenOut}, not ${req.tokenOut}`);
  if (!d.recipient || !isAddressEqual(d.recipient, req.recipient)) rejectRoute(`calldata pays ${d.recipient}, not ${req.recipient}`);
  if (!Array.isArray(q.sources) || q.sources.length === 0) {
    rejectRoute("route source metadata is missing or empty");
  }
  const sources = Array.from(q.sources, (s) => {
    if (typeof s !== "string" || !s.trim()) rejectRoute("route source metadata is missing or empty");
    return s.trim();
  });
  const bad = excludedIn(sources, excluded);
  if (bad.length) rejectRoute(`route uses excluded source(s) ${bad.join(", ")}`);

  return {
    aggregator: adapter.name,
    tokenIn: req.tokenIn,
    tokenOut: req.tokenOut,
    router: pinned,
    spender: pinned,
    data: q.data,
    value: 0n,
    amountIn: q.amountIn,
    amountOut: q.amountOut,
    minAmountOut: q.minAmountOut,
    gasEstimate: q.gasEstimate,
    ...(q.amountInUsd !== undefined && { amountInUsd: q.amountInUsd }),
    ...(q.amountOutUsd !== undefined && { amountOutUsd: q.amountOutUsd }),
    sources: [...new Set(sources)],
  };
}
