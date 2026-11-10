/**
 * aggregator-service as a library: ranked, checked DEX-aggregator routes with calldata for a given sender and
 * recipient. Keyless and never signs. The HTTP service (src/server/) wraps the same quoter.
 */
import { createQuoter, type Quoter } from "./quote.ts";
import type { QuoteOptions, QuoteRequest, QuoteResult } from "./types.ts";

export { CHAIN_IDS, defaultAdapters, kyberswap, oneInch, paraswap, ROUTERS, rpcUrlsFromEnv, settlerRegistry, zeroX } from "./adapters/index.ts";
export { checkQuote, excludedIn, minOutFor, RouteRejected } from "./check.ts";
export { quoteResultSchema, quoteViaService } from "./client.ts";
export { toJson } from "./log.ts";
export { installProxyFromEnv } from "./net/proxy.ts";
export { createQuoter, type AdapterHealth, type Quoter, type QuoterOptions } from "./quote.ts";
export { InvalidRequest, MAX_SLIPPAGE_BPS, parseQuoteRequest, quoteRequestSchema } from "./request.ts";
export { createHttpServer } from "./server/http.ts";
export { serve } from "./server/serve.ts";
export { AGGREGATORS } from "./types.ts";
export type * from "./types.ts";

let shared: Quoter | undefined;

/** Quote with a process-wide default quoter (adapters from the environment, default quorum and timeouts). */
export function quote(req: QuoteRequest, options?: QuoteOptions): Promise<QuoteResult> {
  shared ??= createQuoter();
  return shared.quote(req, options);
}
