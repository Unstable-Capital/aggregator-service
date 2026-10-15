import { decodeFunctionData, parseAbi, zeroAddress, type Address, type Hex } from "viem";
import { z } from "zod";
import { address, decimalString, hex, uint, usd } from "../schema.ts";
import type { Adapter, AdapterContext, PriceRequest } from "../types.ts";

// https://developers.velora.xyz (ParaSwap, now Velora); no key needed at low rates.
const API = "https://api.paraswap.io";
/**
 * Augustus v6.2: the call target, and its own token transfer proxy (spender = target). Verified 2026-10-15 on both
 * chains: the API names it, and the deployed code dispatches swapExactAmountIn.
 */
const ROUTER: Address = "0x6A000F20005980200259B80c5102003040001068";
const ROUTERS: Record<number, Address> = { 1: ROUTER, 8453: ROUTER };
/**
 * The generic method only: it encodes amount in, minimum out and beneficiary in one struct we can decode and
 * check. The specialised methods (direct Uniswap/Curve/Balancer calls) save some gas but are not decoded here.
 */
const METHOD = "swapExactAmountIn";
/**
 * Sent as `excludeDEXS` (case-insensitive; unknown names are ignored) besides `excludeRFQ=true`: ParaSwap's own
 * pools and limit orders, RFQ makers, and the prop AMMs seen in its routes (2026-10-15: tessera and kipseli on Base,
 * where routes through kipseli revert on a fork; metric-v1 on Ethereum). Its API has no current source list to
 * derive this from, so new ones are caught by OFFCHAIN_PRICED instead (the route is then refused).
 */
const EXCLUDED = [
  "ParaSwapPool", "ParaSwapLimitOrders", "AugustusRFQ", "GenericRFQ", "Hashflow", "Bebop", "Native", "SwaapV2", "Dexalot", "Clipper",
  "tessera", "kipseli", "metric-v1",
];

const augustusAbi = parseAbi([
  "struct GenericData { address srcToken; address destToken; uint256 fromAmount; uint256 toAmount; uint256 quotedAmount; bytes32 metadata; address beneficiary; }",
  "function swapExactAmountIn(address executor, GenericData swapData, uint256 partnerAndFee, bytes permit, bytes executorData) payable returns (uint256 receivedAmount, uint256 paraswapShare, uint256 partnerShare)",
]);

/** The swap data Augustus enforces (amount pulled, minimum, beneficiary). */
function decodeParaswapSwap(data: Hex) {
  const call = decodeFunctionData({ abi: augustusAbi, data });
  return call.args[1];
}

const exchange = z.looseObject({ exchange: z.string(), fallback: z.looseObject({ exchange: z.string() }).optional() });
/**
 * The price route goes back to /transactions unaltered (it carries an hmac), so fields are only checked here, not
 * transformed.
 */
const priceRoute = z.looseObject({
  srcAmount: decimalString,
  destAmount: decimalString,
  gasCost: decimalString,
  srcUSD: z.string().optional(),
  destUSD: z.string().optional(),
  tokenTransferProxy: z.string(),
  contractMethod: z.string(),
  bestRoute: z.array(z.looseObject({ swaps: z.array(z.looseObject({ swapExchanges: z.array(exchange) })) })),
});
const pricesResponse = z.object({ priceRoute });
const txResponse = z.object({ to: address, data: hex, value: uint, gasPrice: uint.optional() });

async function prices(p: PriceRequest, excluded: string[], { request }: AdapterContext) {
  const params = new URLSearchParams({
    srcToken: p.tokenIn,
    destToken: p.tokenOut,
    amount: p.amountIn.toString(),
    side: "SELL",
    network: String(p.chainId),
    version: "6.2",
    excludeRFQ: "true",
    includeContractMethods: METHOD,
  });
  if (excluded.length) params.set("excludeDEXS", excluded.join(","));
  // Required for tokens outside ParaSwap's list ("Token not found"), which includes USDC and cbBTC on Base.
  if (p.tokenInDecimals !== undefined) params.set("srcDecimals", String(p.tokenInDecimals));
  if (p.tokenOutDecimals !== undefined) params.set("destDecimals", String(p.tokenOutDecimals));
  return (await request(`${API}/prices?${params}`, pricesResponse)).priceRoute;
}

export const paraswap: Adapter = {
  name: "paraswap",
  routers: ROUTERS,
  excludedSources: EXCLUDED,
  ratePerSecond: 2,

  async quote(req, excluded, ctx) {
    const route = await prices(req, excluded, ctx);
    if (route.contractMethod !== METHOD) throw new Error(`ParaSwap chose ${route.contractMethod}, expected ${METHOD}`);
    // ignoreChecks: the sender (often a contract) holds no tokens or allowance until the executor runs.
    const tx = await ctx.request(`${API}/transactions/${req.chainId}?ignoreChecks=true&ignoreGasEstimate=true`, txResponse, {
      method: "POST",
      body: {
        srcToken: req.tokenIn,
        destToken: req.tokenOut,
        srcAmount: route.srcAmount,
        slippage: req.slippageBps,
        priceRoute: route,
        userAddress: req.sender,
        receiver: req.recipient,
        partner: "aggregator-service",
      },
    });
    const swap = decodeParaswapSwap(tx.data);
    return {
      router: tx.to,
      spender: address.parse(route.tokenTransferProxy),
      data: tx.data,
      value: tx.value,
      amountIn: swap.fromAmount,
      amountOut: BigInt(route.destAmount),
      minAmountOut: swap.toAmount,
      gasEstimate: BigInt(route.gasCost),
      ...(tx.gasPrice !== undefined && { gasPriceWei: tx.gasPrice }),
      amountInUsd: usd.parse(route.srcUSD),
      amountOutUsd: usd.parse(route.destUSD),
      sources: route.bestRoute.flatMap((r) => r.swaps.flatMap((s) => s.swapExchanges.flatMap((e) => [e.exchange, ...(e.fallback ? [e.fallback.exchange] : [])]))),
      // Augustus pays msg.sender when the beneficiary is zero.
      decoded: { tokenIn: swap.srcToken, tokenOut: swap.destToken, recipient: swap.beneficiary === zeroAddress ? req.sender : swap.beneficiary },
    };
  },

  async price(p, ctx) {
    return BigInt((await prices(p, EXCLUDED, ctx)).destAmount);
  },
};
