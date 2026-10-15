import type { Server } from "node:http";
import { defaultAdapters } from "../adapters/index.ts";
import { createLogger, type Logger } from "../log.ts";
import { installProxyFromEnv } from "../net/proxy.ts";
import { createQuoter } from "../quote.ts";
import { AGGREGATORS } from "../types.ts";
import { createHttpServer } from "./http.ts";

/** An integer env var in [min, max], or undefined when unset; anything else stops start-up. */
const intEnv = (env: NodeJS.ProcessEnv, name: string, min: number, max: number) => {
  const raw = env[name];
  if (raw === undefined || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer from ${min} to ${max}, got ${raw}`);
  return n;
};

/**
 * Run the HTTP service as `env` configures it, until SIGINT or SIGTERM: what the binary (`main.ts`, the package's
 * `bin`) does, for a host program that bundles the service into its own executable. Listens on 127.0.0.1 only (it
 * holds API keys and is meant for bots on this machine). Env: PORT (default 8787), QUOTE_QUORUM and
 * QUOTE_TIMEOUT_MS (createQuoter's defaults when unset), ZERO_X_API_KEY with ETH_RPC_URLS / BASE_RPC_URLS (or the
 * singular ETH_RPC_URL / BASE_RPC_URL) and ONEINCH_API_KEY. The proxy for egress (HTTPS_PROXY / NO_PROXY) is always
 * read from process.env, as undici's EnvHttpProxyAgent does. Throws on an out-of-range setting.
 */
export function serve(env: NodeJS.ProcessEnv = process.env, log: Logger = createLogger()): Server {
  const quorum = intEnv(env, "QUOTE_QUORUM", 1, AGGREGATORS.length);
  const timeoutMs = intEnv(env, "QUOTE_TIMEOUT_MS", 500, 120_000);
  const port = intEnv(env, "PORT", 0, 65_535) ?? 8787;
  const proxied = installProxyFromEnv();
  const quoter = createQuoter({ adapters: defaultAdapters(env), quorum, timeoutMs });
  const server = createHttpServer(quoter, log);
  server.listen(port, "127.0.0.1", () => {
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
  return server;
}
