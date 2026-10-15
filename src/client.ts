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

/**
 * Ask a running service (POST {baseUrl}/v1/quote). Callers that must not depend on a second process fall back to
 * createQuoter().quote() in-process when this throws.
 */
export async function quoteViaService(baseUrl: string, req: QuoteRequest, timeoutMs = 15_000): Promise<QuoteResult> {
  const res = await fetch(new URL("/v1/quote", baseUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: toJson(req),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body: unknown = await res.json();
  if (!res.ok) throw new Error(`aggregator-service: HTTP ${res.status} ${(body as { error?: string })?.error ?? ""}`.trim());
  const parsed = quoteResultSchema.safeParse(body);
  if (!parsed.success) throw new Error(`aggregator-service: unexpected response: ${describeZodError(parsed.error)}`);
  return parsed.data;
}
