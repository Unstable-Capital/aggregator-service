import { decodeFunctionData, parseAbi, type Address, type Hex } from "viem";
import { z } from "zod";
import { rejectRoute } from "../check.ts";
import { address, hex, uint } from "../schema.ts";
import type { Adapter } from "../types.ts";

// https://portal.1inch.dev/documentation/apis/swap/classic-swap (needs an API key)
const API = "https://api.1inch.dev/swap/v6.0";
/**
 * AggregationRouterV6: the call target and the spender. Verified 2026-10-15 on both chains: deployed, dispatching
 * swap (no key to see the API name it).
 */
export const ROUTER: Address = "0x111111125421cA6dc452d289314280a0f8842A65";
const ROUTERS: Record<number, Address> = { 1: ROUTER, 8453: ROUTER };

/**
 * The generic `swap` only: its description names both tokens, the amount, the minimum and the receiver. The
 * unoswap family is refused: it names no output token, and it hands the input to whatever pool the calldata
 * packs, so nothing here could check where the funds go.
 */
const abi = parseAbi([
  "struct SwapDescription { address srcToken; address dstToken; address srcReceiver; address dstReceiver; uint256 amount; uint256 minReturnAmount; uint256 flags; }",
  "function swap(address executor, SwapDescription desc, bytes data) payable returns (uint256 returnAmount, uint256 spentAmount)",
]);

/** The swap description the router enforces: tokens, amount pulled, minimum and receiver. */
function decodeOneInchSwap(data: Hex) {
  try {
    return decodeFunctionData({ abi, data }).args[1];
  } catch {
    return rejectRoute(`1inch router method ${data.slice(0, 10)} is not the generic swap`);
  }
}

const protocol = z.looseObject({ name: z.string() });
const swapResponse = z.object({
  dstAmount: uint,
  tx: z.object({ to: address, data: hex, value: uint, gas: uint.optional(), gasPrice: uint.optional() }),
  protocols: z.array(z.array(z.array(protocol))).optional(),
});

export function oneInch(apiKey: string): Adapter {
  return {
    name: "oneinch",
    routers: ROUTERS,
    // Limit orders and PMM makers are refused by name pattern in the common checks; their protocol ids are not
    // listed here because they cannot be confirmed without a key (an unknown id may fail the request).
    excludedSources: [],
    ratePerSecond: 1,

    async quote(req, excluded, { request }) {
      const params = new URLSearchParams({
        src: req.tokenIn,
        dst: req.tokenOut,
        amount: req.amountIn.toString(),
        from: req.sender,
        receiver: req.recipient,
        slippage: String(req.slippageBps / 100), // percent
        disableEstimate: "true", // the sender holds no tokens or allowance until the executor runs
        includeGas: "true",
        includeProtocols: "true",
      });
      if (excluded.length) params.set("excludedProtocols", excluded.join(","));
      const s = await request(`${API}/${req.chainId}/swap?${params}`, swapResponse, { headers: { authorization: `Bearer ${apiKey}` } });
      const desc = decodeOneInchSwap(s.tx.data);
      return {
        router: s.tx.to,
        spender: ROUTER,
        data: s.tx.data,
        value: s.tx.value,
        amountIn: desc.amount,
        amountOut: s.dstAmount,
        minAmountOut: desc.minReturnAmount,
        gasEstimate: s.tx.gas ?? 0n,
        ...(s.tx.gasPrice !== undefined && { gasPriceWei: s.tx.gasPrice }),
        sources: s.protocols?.flat(2).map((p) => p.name) ?? [],
        decoded: { tokenIn: desc.srcToken, tokenOut: desc.dstToken, recipient: desc.dstReceiver },
      };
    },
  };
}
