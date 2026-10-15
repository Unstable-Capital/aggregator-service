import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Address } from "viem";
import { RateLimiter } from "../../src/net/limiter.ts";
import { createRequest } from "../../src/net/request.ts";
import type { Adapter, AdapterContext, AdapterQuote, AggregatorName, PriceRequest, QuoteRequest } from "../../src/types.ts";

// Ethereum mainnet tokens, as in the captured fixtures.
export const USDC: Address = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
export const WSTETH: Address = "0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0";
export const WETH: Address = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
/** The sender/recipient the fixtures were captured for. */
export const SENDER: Address = "0x1111111111111111111111111111111111111111";
export const OTHER: Address = "0x2222222222222222222222222222222222222222";

export const fixture = (name: string): unknown => JSON.parse(readFileSync(join(import.meta.dirname, "../fixtures", `${name}.json`), "utf8"));

export const request = (over: Partial<QuoteRequest> = {}): QuoteRequest => ({
  chainId: 1,
  tokenIn: USDC,
  tokenOut: WSTETH,
  amountIn: 5_000_000_000n,
  sender: SENDER,
  recipient: SENDER,
  slippageBps: 50,
  tokenInDecimals: 6,
  tokenOutDecimals: 18,
  ...over,
});

interface Handler {
  match: RegExp;
  status?: number;
  body: unknown | ((url: URL, body: unknown) => unknown);
}

/** fetch that answers from `handlers` (first URL match) and records every call. */
export function fakeFetch(handlers: Handler[]) {
  const calls: { url: URL; method: string; headers: Record<string, string>; body: unknown }[] = [];
  const fetchImpl = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, method: init.method ?? "GET", headers: (init.headers ?? {}) as Record<string, string>, body });
    const h = handlers.find((x) => x.match.test(url.href));
    if (!h) return new Response(JSON.stringify({ message: `no fake for ${url.href}` }), { status: 404 });
    const out = typeof h.body === "function" ? (h.body as (u: URL, b: unknown) => unknown)(url, body) : h.body;
    return new Response(typeof out === "string" ? out : JSON.stringify(out), { status: h.status ?? 200 });
  }) as typeof fetch;
  return { fetch: fetchImpl, calls };
}

/** Never settles; rejects with the signal's reason when it aborts (a hung request). */
export const untilAborted = (signal: AbortSignal) =>
  new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));

/** What the quoter gives an adapter, over a fake fetch. */
export const context = (fetchImpl: typeof fetch): AdapterContext => {
  const signal = new AbortController().signal;
  return { signal, request: createRequest(new RateLimiter(1_000), signal, fetchImpl) };
};

export const ROUTER: Address = "0x00000000000000000000000000000000000000A1";

/** A quote that passes every check for `req` through an adapter whose router is ROUTER. */
export const goodQuote = (req: QuoteRequest, over: Partial<AdapterQuote> = {}): AdapterQuote => ({
  router: ROUTER,
  spender: ROUTER,
  data: "0x12345678",
  value: 0n,
  amountIn: req.amountIn,
  amountOut: 1_000_000n,
  minAmountOut: (1_000_000n * BigInt(10_000 - req.slippageBps)) / 10_000n,
  gasEstimate: 200_000n,
  gasPriceWei: 1_000_000_000n,
  sources: ["uniswapv3"],
  decoded: { tokenIn: req.tokenIn, tokenOut: req.tokenOut, recipient: req.recipient },
  ...over,
});

/** An adapter on chain 1 answering with `quote` (after `delayMs`, honouring abort), and pricing with `price`. */
export function fakeAdapter(
  name: AggregatorName,
  opts: {
    quote?: (req: QuoteRequest) => AdapterQuote;
    delayMs?: number;
    fail?: string;
    price?: bigint | ((signal: AbortSignal) => Promise<bigint>);
    excluded?: string[];
  } = {},
): Adapter & { calls: number; priceCalls: number; aborted: number } {
  const a = {
    name,
    routers: { 1: ROUTER },
    excludedSources: opts.excluded ?? [],
    ratePerSecond: 1_000,
    calls: 0,
    priceCalls: 0,
    aborted: 0,
    async quote(req: QuoteRequest, _excluded: string[], ctx: AdapterContext) {
      a.calls++;
      if (opts.delayMs) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, opts.delayMs);
          ctx.signal.addEventListener("abort", () => {
            a.aborted++;
            clearTimeout(timer);
            reject(ctx.signal.reason);
          });
        });
      }
      if (opts.fail) throw new Error(opts.fail);
      return (opts.quote ?? goodQuote)(req);
    },
    ...(opts.price !== undefined && {
      async price(_p: PriceRequest, ctx: AdapterContext) {
        a.priceCalls++;
        return typeof opts.price === "function" ? opts.price(ctx.signal) : opts.price!;
      },
    }),
  };
  return a;
}
