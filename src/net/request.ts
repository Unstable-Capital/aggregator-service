import { describeZodError } from "../schema.ts";
import type { RequestJson } from "../types.ts";
import type { RateLimiter } from "./limiter.ts";

/** The error text an aggregator put in its JSON body, if any. */
function bodyMessage(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const b = body as Record<string, unknown>;
  for (const key of ["message", "error", "description", "reason"]) {
    if (typeof b[key] === "string" && b[key]) return b[key] as string;
  }
  return undefined;
}

/**
 * JSON over fetch for one aggregator call: waits for a rate-limit slot, aborts with `signal` (or the call's own
 * `init.signal`), and validates the body with a zod schema. HTTP errors carry the aggregator's own message.
 */
export function createRequest(limiter: RateLimiter, signal: AbortSignal, fetchImpl: typeof fetch = fetch): RequestJson {
  return async (url, schema, init = {}) => {
    const callSignal = init.signal ?? signal;
    await limiter.acquire(callSignal);
    const res = await fetchImpl(url, {
      method: init.method ?? "GET",
      headers: { accept: "application/json", ...(init.body !== undefined && { "content-type": "application/json" }), ...init.headers },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: callSignal,
    });
    const text = await res.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(`HTTP ${res.status}, not JSON: ${text.slice(0, 120).replace(/\s+/g, " ")}`);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${bodyMessage(body) ?? text.slice(0, 200)}`);
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new Error(`unexpected response from ${new URL(url).pathname}: ${describeZodError(parsed.error)}`);
    return parsed.data;
  };
}
