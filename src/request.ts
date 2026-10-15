import { z } from "zod";
import { address, decimalString, describeZodError } from "./schema.ts";
import { AGGREGATORS, type QuoteRequest } from "./types.ts";

/** Wider than this is refused: the service builds calldata for a contract that trusts its minimum. */
export const MAX_SLIPPAGE_BPS = 1_000;

/** A bigint, or its decimal string (the JSON form). */
const amount = z.union([z.bigint(), decimalString.transform(BigInt)]);

/** A quote request, from the library (bigints) or JSON (bigints as decimal strings). */
export const quoteRequestSchema = z
  .strictObject({
    chainId: z.number().int().positive(),
    tokenIn: address,
    tokenOut: address,
    amountIn: amount.refine((v) => v > 0n, "must be positive"),
    sender: address,
    recipient: address,
    slippageBps: z.number().int().min(0).max(MAX_SLIPPAGE_BPS),
    tokenInDecimals: z.number().int().min(0).max(36).optional(),
    tokenOutDecimals: z.number().int().min(0).max(36).optional(),
    excludedSources: z.partialRecord(z.enum(AGGREGATORS), z.array(z.string().min(1))).optional(),
    aggregators: z.array(z.enum(AGGREGATORS)).min(1).optional(),
    gasPriceWei: amount.optional(),
  })
  .refine((r) => r.tokenIn !== r.tokenOut, { message: "tokenIn and tokenOut must differ", path: ["tokenOut"] });

export class InvalidRequest extends Error {}

/** Validate and normalise (checksummed addresses, bigints) a quote request; throws InvalidRequest. */
export function parseQuoteRequest(input: unknown): QuoteRequest {
  const parsed = quoteRequestSchema.safeParse(input);
  if (!parsed.success) throw new InvalidRequest(`invalid quote request: ${describeZodError(parsed.error)}`);
  return parsed.data;
}
