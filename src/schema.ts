import { getAddress, isAddress, type Address, type Hex } from "viem";
import { z } from "zod";

/** A non-negative integer as a decimal string, as aggregators and our JSON send amounts. */
export const decimalString = z.string().regex(/^\d+$/, "must be a decimal integer string");
/** Response field helpers: aggregators send amounts as decimal strings (some as numbers) and addresses in any case. */
export const uint = z.union([decimalString, z.number().int().nonnegative()]).transform((v) => BigInt(v));
export const address = z.string().refine((a) => isAddress(a, { strict: false }), "invalid address").transform((a) => getAddress(a) as Address);
export const hex = z.string().regex(/^0x([0-9a-fA-F]{2})*$/, "invalid hex").transform((h) => h as Hex);
/** An informational USD figure (string or number); absent or unparsable becomes undefined rather than an error. */
export const usd = z
  .union([z.string(), z.number()])
  .optional()
  .transform((v) => (v === undefined || v === "" || !Number.isFinite(Number(v)) ? undefined : Number(v)));

/** Short, single-line summary of a zod error. */
export function describeZodError(err: z.ZodError): string {
  return err.issues
    .slice(0, 3)
    .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
    .join("; ");
}
