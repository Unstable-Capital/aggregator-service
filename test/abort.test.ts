import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setImmediate } from "node:timers/promises";
import { quote } from "../src/index.ts";
import { quoteViaService } from "../src/client.ts";
import { createQuoter } from "../src/quote.ts";
import { raceToQuorum, within } from "../src/race.ts";
import { fakeAdapter, request } from "./helpers/fake.ts";

test("an already-cancelled race and library quote start no adapter work", async () => {
  const reason = new Error("caller deadline");
  const signal = AbortSignal.abort(reason);
  let called = 0;
  await assert.rejects(raceToQuorum([{ name: "a", run: async () => ++called }], 1, 8_000, signal), err => err === reason);
  const adapter = fakeAdapter("kyberswap", { price: 10n ** 18n });
  await assert.rejects(createQuoter({ adapters: [adapter] }).quote(request(), { signal }), err => err === reason);
  await assert.rejects(quote(request(), { signal }), err => err === reason);
  await assert.rejects(within(Promise.reject(new Error("late shared failure")), 1_000, undefined, signal), err => err === reason);
  assert.equal(called, 0);
  assert.equal(adapter.calls, 0);
  assert.equal(adapter.priceCalls, 0);
});

test("caller cancellation aborts every race task and rejects even if a task ignores abort; late errors are consumed", async () => {
  const ctrl = new AbortController();
  const signals: AbortSignal[] = [];
  const late: ((value: string) => void)[] = [];
  let rejectLate!: (err: unknown) => void;
  const tasks = ["a", "b"].map(name => ({ name, run: (signal: AbortSignal) => {
    signals.push(signal);
    return new Promise<string>((resolve, reject) => { late.push(resolve); if (name === "b") rejectLate = reject; });
  } }));
  const pending = raceToQuorum(tasks, 2, 8_000, ctrl.signal);
  const reason = new Error("caller deadline");
  ctrl.abort(reason);
  await assert.rejects(pending, err => err === reason);
  assert.equal(signals.length, 2);
  assert.ok(signals.every(signal => signal.aborted && signal.reason === reason));
  late[0]!("too late"); rejectLate(new Error("late transport failure"));
  await setImmediate();
});

test("a caller abort does not mark its pending adapters as failing", async () => {
  const adapter = fakeAdapter("kyberswap", { delayMs: 8_000, price: 10n ** 18n });
  const quoter = createQuoter({ adapters: [adapter] });
  const ctrl = new AbortController();
  const pending = quoter.quote(request(), { signal: ctrl.signal });
  const reason = new Error("caller deadline");
  ctrl.abort(reason);
  await assert.rejects(pending, err => err === reason);
  assert.equal(adapter.aborted, 1);
  assert.equal(quoter.health()[0]!.failures, 0);
  assert.equal(quoter.health()[0]!.successes, 0);
});

test("cancelling a price wait leaves the shared refresh and another caller alive", async () => {
  let priceSignal!: AbortSignal;
  let priced!: (price: bigint) => void;
  const adapter = fakeAdapter("kyberswap", { price: signal => {
    priceSignal = signal;
    return new Promise<bigint>(resolve => { priced = resolve; });
  } });
  const quoter = createQuoter({ adapters: [adapter] });
  const ctrl = new AbortController();
  const cancelled = quoter.quote(request(), { signal: ctrl.signal });
  const other = quoter.quote(request({ amountIn: 1_000n }));
  await setImmediate(); // Both adapter races finished; both callers are waiting on the shared price.
  assert.equal(adapter.calls, 2);
  assert.equal(adapter.priceCalls, 1);
  const reason = new Error("caller deadline");
  ctrl.abort(reason);
  await assert.rejects(cancelled, err => err === reason);
  assert.equal(priceSignal.aborted, false);
  priced(8n * 10n ** 17n);
  const result = await other;
  assert.equal(result.routes.length, 1);
  assert.equal(result.gasPricing?.outPerEth, 8n * 10n ** 17n);
  assert.equal(adapter.priceCalls, 1);
});

test("service cancellation aborts an in-flight response body and sends no request for an already-aborted caller", async t => {
  let calls = 0;
  let responded!: () => void;
  const headersSent = new Promise<void>(resolve => { responded = resolve; });
  const server = createServer((_req, res) => {
    calls++;
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"routes":[');
    responded();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const ctrl = new AbortController();
  const reason = new Error("caller deadline");
  const pending = quoteViaService(url, request(), 15_000, ctrl.signal);
  await headersSent;
  ctrl.abort(reason);
  await assert.rejects(pending);
  await assert.rejects(quoteViaService(url, request(), 15_000, ctrl.signal), err => err === reason);
  assert.equal(calls, 1);
});
