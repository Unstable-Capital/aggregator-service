import { z } from "zod";
import { toJson } from "./log.ts";
import { address, describeZodError, hex, uint } from "./schema.ts";
import { AGGREGATORS, type QuoteRequest, type QuoteResult } from "./types.ts";

/** The JSON form of a QuoteResult (bigints as decimal strings), parsed back into bigints. */
export const quoteResultSchema = z.object({
  routes: z.array(
    z.object({
      aggregator: z.enum(AGGREGATORS),
      tokenIn: address,
      tokenOut: address,
      router: address,
      spender: address,
      data: hex,
      value: uint,
      amountIn: uint,
      amountOut: uint,
      minAmountOut: uint,
      gasEstimate: uint,
      gasCostOut: uint.optional(),
      netAmountOut: z.string().regex(/^-?\d+$/).transform(BigInt),
      amountInUsd: z.number().optional(),
      amountOutUsd: z.number().optional(),
      sources: z.array(z.string()),
    }),
  ),
  skipped: z.array(z.object({ aggregator: z.enum(AGGREGATORS), reason: z.string() })),
  gasPricing: z.object({ gasPriceWei: uint, outPerEth: uint }).optional(),
  warnings: z.array(z.string()),
});

/** The service's `error` field, else the start of the body (e.g. a proxy's HTML error page), on one line. */
function errorDetail(text: string): string {
  try {
    const error = (JSON.parse(text) as { error?: unknown } | null)?.error;
    if (typeof error === "string") return error;
  } catch {
    // Not JSON: not the service's own answer.
  }
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 120 ? `${line.slice(0, 120)}…` : line;
}

/**
 * Ask a running service (POST {baseUrl}/v1/quote). Callers that must not depend on a second process fall back to
 * createQuoter().quote() in-process when this throws.
 */
export async function quoteViaService(baseUrl: string, req: QuoteRequest, timeoutMs = 15_000, signal?: AbortSignal): Promise<QuoteResult> {
  signal?.throwIfAborted();
  const res = await fetch(new URL("/v1/quote", baseUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: toJson(req),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
  });
  // The status first: whatever answered may not be the service (a proxy's HTML 502), and its body may not be JSON.
  const text = await res.text();
  signal?.throwIfAborted();
  if (!res.ok) throw new Error(`aggregator-service: HTTP ${res.status} ${errorDetail(text)}`.trim());
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`aggregator-service: HTTP ${res.status} with a body that is not JSON: ${errorDetail(text)}`);
  }
  const parsed = quoteResultSchema.safeParse(body);
  if (!parsed.success) throw new Error(`aggregator-service: unexpected response: ${describeZodError(parsed.error)}`);
  return parsed.data;
}
