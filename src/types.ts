import type { Address, Hex } from "viem";
import type { z } from "zod";

/** Every aggregator the service knows; 0x and 1inch are enabled only when configured (see defaultAdapters). */
export const AGGREGATORS = ["kyberswap", "paraswap", "zerox", "oneinch"] as const;
export type AggregatorName = (typeof AGGREGATORS)[number];

export interface QuoteRequest {
  chainId: number;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  /** Holds tokenIn, approves the spender and calls the router (the strategy's executor contract). */
  sender: Address;
  /** Receives tokenOut; usually the sender. */
  recipient: Address;
  /** Max slippage in basis points, e.g. 50 = 0.5%. */
  slippageBps: number;
  /** Token decimals, always given: ParaSwap needs them for tokens outside its list (e.g. USDC and cbBTC on Base). */
  tokenInDecimals: number;
  tokenOutDecimals: number;
  /** More sources to route around, per aggregator, on top of the default RFQ/PMM exclusions. */
  excludedSources?: Partial<Record<AggregatorName, string[]>>;
  /** Ask only these aggregators (default: every enabled one). */
  aggregators?: AggregatorName[];
  /** Gas price for the net-of-gas ranking (default: the median the aggregators report). */
  gasPriceWei?: bigint;
}

/** Cancellation belongs to one caller, never to the serialized quote request or shared price cache. */
export interface QuoteOptions {
  signal?: AbortSignal;
}

/** A built swap as an adapter returns it, before the common checks. */
export interface AdapterQuote {
  /** Call target. */
  router: Address;
  /** Address the token approval must go to. */
  spender: Address;
  data: Hex;
  /** Native value the call needs; must be 0 (only ERC-20 swaps are supported). */
  value: bigint;
  amountIn: bigint;
  amountOut: bigint;
  /** Lowest output, as encoded in the calldata. */
  minAmountOut: bigint;
  /** 0 when the aggregator gave none (ranking then charges the costliest other route's). */
  gasEstimate: bigint;
  /** Gas price the aggregator priced the route with, if it says. */
  gasPriceWei?: bigint;
  amountInUsd?: number;
  amountOutUsd?: number;
  /** Liquidity sources the route uses, as the aggregator names them. */
  sources: string[];
  /** Decoded from the calldata (what the router will act on); all three must match the request. */
  decoded: { tokenIn: Address; tokenOut: Address; recipient: Address };
}

/** A checked, ranked route. */
export interface Route extends Omit<AdapterQuote, "gasPriceWei" | "decoded"> {
  aggregator: AggregatorName;
  tokenIn: Address;
  tokenOut: Address;
  /** Gas cost valued in tokenOut, when a gas price and an ETH price were available. */
  gasCostOut?: bigint;
  /** amountOut minus gasCostOut: the ranking key. */
  netAmountOut: bigint;
}

/** How gas is valued: wei per gas unit, and tokenOut base units per 1 ETH (1e18 wei). */
export interface GasPricing {
  gasPriceWei: bigint;
  outPerEth: bigint;
}

export interface QuoteResult {
  /** Best first. */
  routes: Route[];
  /**
   * Aggregators that gave no usable route, and why (not enabled, chain not supported, error, rejected by a check,
   * timed out, dropped after quorum).
   */
  skipped: { aggregator: AggregatorName; reason: string }[];
  /** How gas was valued for the ranking; absent when it could not be (see warnings). */
  gasPricing?: GasPricing;
  warnings: string[];
}

export interface RequestOptions {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: unknown;
  /** Replaces the quote's signal, for work that outlives one quote (KyberSwap's source list). */
  signal?: AbortSignal;
}

/** Rate-limited, timed-out JSON request, validated against a zod schema. Given to adapters by the quoter. */
export type RequestJson = <S extends z.ZodType>(url: string, schema: S, init?: RequestOptions) => Promise<z.infer<S>>;

export interface AdapterContext {
  request: RequestJson;
  signal: AbortSignal;
}

/** An indicative quote: no sender, no calldata. */
export type PriceRequest = Pick<QuoteRequest, "chainId" | "tokenIn" | "tokenOut" | "amountIn" | "tokenInDecimals" | "tokenOutDecimals">;

export interface Adapter {
  name: AggregatorName;
  /** The router (call target = spender) per supported chain id; any other router is rejected. */
  routers: Record<number, Address>;
  /** Sources excluded by default: RFQ, PMM, limit orders and other signed or off-chain-priced quotes. */
  excludedSources: string[];
  /** Max requests per second to this aggregator's API, shared by every caller in the process. */
  ratePerSecond: number;
  /** Quote and build calldata for req.sender / req.recipient, routing around `excluded`. */
  quote(req: QuoteRequest, excluded: string[], ctx: AdapterContext): Promise<AdapterQuote>;
  /** Indicative output (no calldata), for valuing gas; optional. */
  price?(p: PriceRequest, ctx: AdapterContext): Promise<bigint>;
}
