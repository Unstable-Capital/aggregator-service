/**
 * The service binary: `npm start`. Listens on 127.0.0.1 only (it holds API keys and is meant for bots on this
 * machine). Env: PORT (default 8787), QUOTE_QUORUM and QUOTE_TIMEOUT_MS (createQuoter's defaults when unset),
 * ZERO_X_API_KEY with ETH_RPC_URL / BASE_RPC_URL, ONEINCH_API_KEY, and HTTPS_PROXY / NO_PROXY for egress.
 */
import { createLogger } from "../log.ts";
import { installProxyFromEnv } from "../net/proxy.ts";
import { createQuoter } from "../quote.ts";
import { AGGREGATORS } from "../types.ts";
import { createHttpServer } from "./http.ts";

const log = createLogger();
/** An integer env var in [min, max], or undefined when unset; anything else stops start-up. */
const intEnv = (name: string, min: number, max: number) => {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer from ${min} to ${max}, got ${raw}`);
  return n;
};

const proxied = installProxyFromEnv();
const quoter = createQuoter({ quorum: intEnv("QUOTE_QUORUM", 1, AGGREGATORS.length), timeoutMs: intEnv("QUOTE_TIMEOUT_MS", 500, 120_000) });
const server = createHttpServer(quoter, log);
server.listen(intEnv("PORT", 0, 65_535) ?? 8787, "127.0.0.1", () => {
  log.info("listening", { address: server.address(), proxied, aggregators: quoter.health().map((h) => h.name) });
});

// Stop accepting, let in-flight quotes finish (bounded by the quote timeout), then exit.
const graceMs = Math.max(10_000, quoter.timeoutMs + 2_000);
const shutdown = (signal: string) => {
  log.info("shutting down", { signal });
  server.close(() => process.exit(0));
  server.closeIdleConnections();
  setTimeout(() => {
    log.warn("forced exit after grace period", { graceMs });
    server.closeAllConnections();
    process.exit(1);
  }, graceMs).unref();
};
process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
