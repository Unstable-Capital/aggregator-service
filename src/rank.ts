import type { CheckedRoute } from "./check.ts";
import type { GasPricing, Route } from "./types.ts";

export const ONE_ETH = 10n ** 18n;

/** Gas cost of `gas` units in tokenOut base units. */
export const gasCostOut = (gas: bigint, p: GasPricing) => (gas * p.gasPriceWei * p.outPerEth) / ONE_ETH;

/**
 * Best first by output net of gas (gross output when no pricing is available); ties go to the larger gross
 * output, then by name so the order is stable. A route without a gas estimate (0; 0x and 1inch may give none) is
 * given the largest estimate among the others, so a missing figure never makes a route look cheaper than it is.
 */
export function rankRoutes(routes: CheckedRoute[], pricing?: GasPricing): Route[] {
  const cmp = (a: bigint, b: bigint) => (a === b ? 0 : a > b ? -1 : 1);
  const costliest = routes.reduce((max, r) => (r.gasEstimate > max ? r.gasEstimate : max), 0n);
  return routes
    .map((r) => {
      const gasEstimate = r.gasEstimate || costliest;
      const gasCost = pricing && gasCostOut(gasEstimate, pricing);
      return { ...r, gasEstimate, ...(gasCost !== undefined && { gasCostOut: gasCost }), netAmountOut: r.amountOut - (gasCost ?? 0n) };
    })
    .sort((a, b) => cmp(a.netAmountOut, b.netAmountOut) || cmp(a.amountOut, b.amountOut) || a.aggregator.localeCompare(b.aggregator));
}

/** Median of the values (lower middle for an even count); undefined when empty. */
export function median(values: bigint[]): bigint | undefined {
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return sorted[Math.floor((sorted.length - 1) / 2)];
}
