import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { errorMessage, toJson, type Logger } from "../log.ts";
import type { Quoter } from "../quote.ts";
import { InvalidRequest, parseQuoteRequest } from "../request.ts";

const MAX_BODY_BYTES = 64 * 1024;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, `body over ${MAX_BODY_BYTES} bytes`);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "body is not JSON");
  }
}

/** `close`: end the connection after this response (no keep-alive), as while shutting down. */
function send(res: ServerResponse, status: number, body: unknown, close: boolean) {
  const json = toJson(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(json), ...(close && { connection: "close" }) });
  res.end(json);
}

/**
 * The service's HTTP API (JSON; bigints as decimal strings):
 * - POST /v1/quote: a QuoteRequest → QuoteResult (200 even when no aggregator has a route: see `skipped`);
 * - GET /health: per-aggregator status, counters and last error.
 * Once server.close() has been called, each response closes its connection, so a keep-alive socket does not hold
 * the shutdown back after its last quote.
 */
export function createHttpServer(quoter: Quoter, log: Logger): Server {
  const server = createServer(async (req, res) => {
    const started = Date.now();
    const reply = (status: number, body: unknown) => send(res, status, body, !server.listening);
    try {
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      if (path === "/health") {
        if (req.method !== "GET") throw new HttpError(405, "use GET");
        return reply(200, { status: "ok", aggregators: quoter.health() });
      }
      if (path !== "/v1/quote") throw new HttpError(404, "not found");
      if (req.method !== "POST") throw new HttpError(405, "use POST");
      const request = parseQuoteRequest(await readJson(req));
      const result = await quoter.quote(request);
      const best = result.routes[0];
      log.info("quote", {
        chainId: request.chainId,
        tokenIn: request.tokenIn,
        tokenOut: request.tokenOut,
        amountIn: request.amountIn,
        sender: request.sender,
        ms: Date.now() - started,
        best: best && { aggregator: best.aggregator, amountOut: best.amountOut, netAmountOut: best.netAmountOut },
        routes: result.routes.length,
        skipped: result.skipped,
        warnings: result.warnings,
      });
      reply(200, result);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : err instanceof InvalidRequest ? 400 : 500;
      if (status === 500) log.error("request failed", { url: req.url, error: errorMessage(err) });
      if (!res.headersSent) reply(status, { error: errorMessage(err) });
    }
  });
  return server;
}
