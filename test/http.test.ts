import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { quoteResultSchema, quoteViaService } from "../src/client.ts";
import { createLogger, toJson } from "../src/log.ts";
import { createQuoter } from "../src/quote.ts";
import { createHttpServer } from "../src/server/http.ts";
import { fakeAdapter, goodQuote, request } from "./helpers/fake.ts";

const lines: string[] = [];
const server = createHttpServer(
  createQuoter({
    adapters: [
      fakeAdapter("kyberswap", { quote: (r) => goodQuote(r, { amountOut: 2n ** 70n, minAmountOut: 2n ** 70n }), price: 10n ** 18n }),
      fakeAdapter("paraswap", { fail: "HTTP 503: maintenance" }),
    ],
  }),
  createLogger((l) => lines.push(l)),
);
let base: string;

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

const post = (body: unknown, path = "/v1/quote") => fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : toJson(body) });

test("POST /v1/quote: JSON in and out, bigints as decimal strings, failures listed per aggregator", async () => {
  const res = await post(request());
  assert.equal(res.status, 200);
  const raw = (await res.json()) as { routes: { amountOut: unknown }[] };
  assert.equal(raw.routes[0]!.amountOut, (2n ** 70n).toString()); // beyond Number precision, kept exact
  const result = quoteResultSchema.parse(raw);
  assert.equal(result.routes[0]!.aggregator, "kyberswap");
  assert.equal(result.routes[0]!.amountOut, 2n ** 70n);
  assert.deepEqual(result.skipped, [{ aggregator: "paraswap", reason: "HTTP 503: maintenance" }]);
  const logged = JSON.parse(lines.at(-1)!);
  assert.equal(logged.event, "quote");
  assert.equal(logged.best.aggregator, "kyberswap");
});

test("quoteViaService parses the service's answer back into bigints", async () => {
  const result = await quoteViaService(base, request());
  assert.equal(result.routes[0]!.minAmountOut, 2n ** 70n);
  assert.equal(typeof result.gasPricing!.gasPriceWei, "bigint");
});

test("bad requests: invalid fields 400, non-JSON 400, unknown path 404, wrong method 405, oversized 413", async () => {
  const bad = await post({ ...JSON.parse(toJson(request())), slippageBps: 5_000 });
  assert.equal(bad.status, 400);
  assert.match(((await bad.json()) as { error: string }).error, /invalid quote request: slippageBps: Too big/);
  assert.equal((await post({ ...JSON.parse(toJson(request())), extra: 1 })).status, 400);
  assert.equal((await post("{not json")).status, 400);
  assert.equal((await post({}, "/v1/nope")).status, 404);
  assert.equal((await fetch(`${base}/v1/quote`)).status, 405);
  assert.equal((await post("x".repeat(70 * 1024))).status, 413);
  await assert.rejects(quoteViaService(base, request({ slippageBps: 2_000 })), /HTTP 400 invalid quote request/);
});

test("quoteViaService reports a non-service answer by its status, not as a JSON SyntaxError", async (t) => {
  // What a proxy in the way answers: an HTML error page, or a 200 that is not the service's JSON.
  let answer = { status: 502, body: "<html><head><title>502 Bad Gateway</title></head>\n<body>Bad Gateway</body></html>" };
  const proxy = createServer((_req, res) => res.writeHead(answer.status, { "content-type": "text/html" }).end(answer.body));
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => proxy.close());
  const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  await assert.rejects(quoteViaService(url, request()), (err: Error) => {
    assert.match(err.message, /^aggregator-service: HTTP 502 <html><head><title>502 Bad Gateway/);
    assert.ok(!(err instanceof SyntaxError));
    return true;
  });
  answer = { status: 200, body: "<html>captive portal</html>" };
  await assert.rejects(quoteViaService(url, request()), /HTTP 200 with a body that is not JSON: <html>captive portal<\/html>/);
});

test("GET /health: per-aggregator status after use", async () => {
  await post(request());
  const res = await fetch(`${base}/health`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { status: string; aggregators: { name: string; status: string; lastError?: string; chains: number[] }[] };
  assert.equal(body.status, "ok");
  const byName = Object.fromEntries(body.aggregators.map((a) => [a.name, a]));
  assert.equal(byName.kyberswap!.status, "ok");
  assert.equal(byName.paraswap!.status, "failing");
  assert.equal(byName.paraswap!.lastError, "HTTP 503: maintenance");
  assert.deepEqual(byName.kyberswap!.chains, [1]);
});

test("during shutdown, a quote in flight is answered with connection: close, so the server closes right after", async () => {
  const slow = createHttpServer(createQuoter({ adapters: [fakeAdapter("kyberswap", { delayMs: 300, price: 10n ** 18n })], quorum: 1 }), createLogger(() => {}));
  await new Promise<void>((resolve) => slow.listen(0, "127.0.0.1", resolve));
  const answer = fetch(`http://127.0.0.1:${(slow.address() as AddressInfo).port}/v1/quote`, { method: "POST", body: toJson(request()) });
  await sleep(100);
  const closed = new Promise<number>((resolve) => slow.close(() => resolve(Date.now())));
  slow.closeIdleConnections();
  const res = await answer;
  const answeredAt = Date.now();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("connection"), "close");
  await res.arrayBuffer();
  // Without it the keep-alive socket holds close() back for seconds after the answer.
  assert.ok((await closed) - answeredAt < 500, `closed ${(await closed) - answeredAt} ms after the answer`);
});

/** The package's bin, started from a directory without tsx: it resolves tsx from the package itself. */
const bin = join(import.meta.dirname, "../bin/aggregator-service.mjs");
/** The binary with only the keyless aggregators, whatever this shell's environment has. */
const binaryEnv = (over: Record<string, string> = {}) => ({ ...process.env, PORT: "0", ZERO_X_API_KEY: "", ONEINCH_API_KEY: "", ETH_RPC_URL: "", BASE_RPC_URL: "", ETH_RPC_URLS: "", BASE_RPC_URLS: "", ...over });

test("the binary refuses an out-of-range setting at start-up", async () => {
  const proc = spawn(process.execPath, [bin], { cwd: tmpdir(), env: binaryEnv({ QUOTE_TIMEOUT_MS: "0" }), stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  proc.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const code = await new Promise<number | null>((resolve) => proc.once("exit", resolve));
  assert.equal(code, 1);
  assert.match(stderr, /QUOTE_TIMEOUT_MS must be an integer from 500 to 120000, got 0/);
});

test("the binary listens on 127.0.0.1, reports the keyless aggregators, and exits cleanly on SIGTERM", async (t) => {
  const proc = spawn(process.execPath, [bin], { cwd: tmpdir(), env: binaryEnv(), stdio: ["ignore", "pipe", "inherit"] });
  // A failed assertion must not leave the service running (and the test file hanging).
  t.after(() => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
  });
  const logs: { event: string; address?: AddressInfo; aggregators?: string[] }[] = [];
  const listening = new Promise<AddressInfo>((resolve, reject) => {
    proc.stdout.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString().split("\n").filter(Boolean)) {
        const entry = JSON.parse(line);
        logs.push(entry);
        if (entry.event === "listening") resolve(entry.address);
      }
    });
    proc.once("exit", (code) => reject(new Error(`exited early with ${code}`)));
  });
  const address = await listening;
  assert.equal(address.address, "127.0.0.1");
  assert.deepEqual(logs.find((l) => l.event === "listening")!.aggregators, ["kyberswap", "paraswap"]);
  const health = (await (await fetch(`http://127.0.0.1:${address.port}/health`)).json()) as { aggregators: { name: string; status: string }[] };
  assert.deepEqual(health.aggregators.map((a) => [a.name, a.status]), [["kyberswap", "unused"], ["paraswap", "unused"]]);

  const exited = new Promise<number | null>((resolve) => proc.once("exit", resolve));
  proc.kill("SIGTERM");
  assert.equal(await exited, 0);
  assert.ok(logs.some((l) => l.event === "shutting down"));
});
