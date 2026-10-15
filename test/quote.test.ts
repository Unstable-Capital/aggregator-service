import { test } from "node:test";
import assert from "node:assert/strict";
import { createQuoter } from "../src/quote.ts";
import type { QuoteRequest } from "../src/types.ts";
import { fakeAdapter, goodQuote, OTHER, request, untilAborted, WETH } from "./helpers/fake.ts";

test("quotes are checked, ranked net of gas, and failures reported per aggregator", async () => {
  const quoter = createQuoter({
    adapters: [
      // More output but 10x the gas: at 1 gwei and 0.8 tokenOut per ETH, 2M gas costs 1.6e15.
      fakeAdapter("kyberswap", { quote: (r) => goodQuote(r, { amountOut: 10n ** 18n + 10n ** 15n, minAmountOut: 10n ** 18n, gasEstimate: 2_000_000n }), price: 8n * 10n ** 17n }),
      fakeAdapter("paraswap", { quote: (r) => goodQuote(r, { amountOut: 10n ** 18n, minAmountOut: 10n ** 18n - 10n ** 15n, gasEstimate: 200_000n }) }),
      fakeAdapter("zerox", { fail: "HTTP 429: rate limited" }),
      fakeAdapter("oneinch", { quote: (r) => goodQuote(r, { spender: OTHER }) }),
    ],
    quorum: 4,
  });
  const r = await quoter.quote(request());
  assert.deepEqual(r.routes.map((x) => x.aggregator), ["paraswap", "kyberswap"]);
  assert.deepEqual(r.gasPricing, { gasPriceWei: 10n ** 9n, outPerEth: 8n * 10n ** 17n });
  assert.equal(r.routes[0]!.gasCostOut, 16n * 10n ** 13n);
  assert.deepEqual(r.skipped.map((s) => s.aggregator).sort(), ["oneinch", "zerox"]);
  assert.match(r.skipped.find((s) => s.aggregator === "oneinch")!.reason, /rejected: spender .* differs from call target/);
  assert.deepEqual(r.warnings, []);

  const health = Object.fromEntries(quoter.health().map((h) => [h.name, h]));
  assert.equal(health.paraswap!.status, "ok");
  assert.equal(health.zerox!.status, "failing");
  assert.equal(health.zerox!.lastError, "HTTP 429: rate limited");
  assert.equal(health.oneinch!.failures, 1);
});

test("answers at quorum: a slow aggregator is aborted, dropped and not counted as failing", async () => {
  const slow = fakeAdapter("zerox", { delayMs: 5_000 });
  const quoter = createQuoter({ adapters: [fakeAdapter("kyberswap", { price: 10n ** 18n }), fakeAdapter("paraswap", { delayMs: 20 }), slow], quorum: 2 });
  const started = Date.now();
  const r = await quoter.quote(request());
  assert.ok(Date.now() - started < 1_000);
  assert.equal(r.routes.length, 2);
  assert.deepEqual(r.skipped, [{ aggregator: "zerox", reason: "dropped: a quorum of 2 answered first" }]);
  assert.equal(slow.aborted, 1);
  assert.equal(quoter.health().find((h) => h.name === "zerox")!.status, "unused");
});

test("a rejected route does not count toward the quorum", async () => {
  const quoter = createQuoter({
    adapters: [fakeAdapter("kyberswap", { quote: (r) => goodQuote(r, { amountIn: 1n }), price: 10n ** 18n }), fakeAdapter("paraswap", { delayMs: 30 })],
    quorum: 1,
  });
  const r = await quoter.quote(request());
  assert.deepEqual(r.routes.map((x) => x.aggregator), ["paraswap"]);
  assert.deepEqual(r.skipped, [{ aggregator: "kyberswap", reason: "rejected: built amountIn 1, requested 5000000000" }]);
});

test("a timeout is a failure: reported, counted as failing, and the answer comes at the time limit", async () => {
  const quoter = createQuoter({ adapters: [fakeAdapter("kyberswap", { price: 10n ** 18n }), fakeAdapter("zerox", { delayMs: 5_000 })], quorum: 2, timeoutMs: 200 });
  const started = Date.now();
  const r = await quoter.quote(request());
  assert.ok(Date.now() - started < 1_000);
  assert.deepEqual(r.routes.map((x) => x.aggregator), ["kyberswap"]);
  assert.deepEqual(r.skipped, [{ aggregator: "zerox", reason: "timed out after 200 ms" }]);
  const zerox = quoter.health().find((h) => h.name === "zerox")!;
  assert.deepEqual([zerox.status, zerox.failures, zerox.lastError], ["failing", 1, "timed out after 200 ms"]);
});

test("the indicative ETH price is cached across quotes; WETH output needs none", async () => {
  const kyber = fakeAdapter("kyberswap", { price: 8n * 10n ** 17n });
  const quoter = createQuoter({ adapters: [kyber, fakeAdapter("paraswap")] });
  await quoter.quote(request());
  await quoter.quote(request({ amountIn: 1_000n }));
  assert.equal(kyber.priceCalls, 1);
  const r = await quoter.quote(request({ tokenOut: WETH }));
  assert.equal(r.gasPricing!.outPerEth, 10n ** 18n);
  assert.equal(kyber.priceCalls, 1);
});

test("ETH price: aggregators are asked at once, so a hung one does not hold the price back", async () => {
  const quoter = createQuoter({ adapters: [fakeAdapter("kyberswap", { price: untilAborted }), fakeAdapter("paraswap", { price: 8n * 10n ** 17n })], timeoutMs: 5_000 });
  const started = Date.now();
  const r = await quoter.quote(request());
  assert.ok(Date.now() - started < 400);
  assert.equal(r.gasPricing!.outPerEth, 8n * 10n ** 17n);
});

test("ETH price: a failed or slow refresh falls back to the last good price, waiting only briefly", async () => {
  let call = 0;
  const price = (signal: AbortSignal) => (++call === 1 ? Promise.resolve(8n * 10n ** 17n) : call === 2 ? Promise.reject(new Error("HTTP 500")) : untilAborted(signal));
  const quoter = createQuoter({ adapters: [fakeAdapter("kyberswap", { price }), fakeAdapter("paraswap")], priceTtlMs: 0, timeoutMs: 5_000 });
  for (let i = 1; i <= 3; i++) {
    const started = Date.now();
    const r = await quoter.quote(request());
    assert.equal(r.gasPricing?.outPerEth, 8n * 10n ** 17n, `quote ${i}`);
    assert.deepEqual(r.warnings, []);
    assert.ok(Date.now() - started < 1_500, `quote ${i}`);
  }
  // With no earlier price, a slow one ranks gross after the short wait.
  const fresh = createQuoter({ adapters: [fakeAdapter("kyberswap", { price: untilAborted })], timeoutMs: 5_000 });
  const r = await fresh.quote(request());
  assert.match(r.warnings[0]!, /gas not valued, routes ranked by gross output: ETH price still loading/);
});

test("a route without a gas estimate is ranked with the largest other estimate, with a warning", async () => {
  const quoter = createQuoter({
    adapters: [
      // The most output, but no gas estimate: charged nothing it would rank first; at 1M gas it nets less than paraswap.
      fakeAdapter("oneinch", { quote: (r) => goodQuote(r, { amountOut: 10n ** 18n + 10n ** 14n, minAmountOut: 10n ** 18n, gasEstimate: 0n }) }),
      fakeAdapter("kyberswap", { quote: (r) => goodQuote(r, { amountOut: 10n ** 18n, minAmountOut: 10n ** 18n - 10n ** 15n, gasEstimate: 1_000_000n }), price: 8n * 10n ** 17n }),
      fakeAdapter("paraswap", { quote: (r) => goodQuote(r, { amountOut: 10n ** 18n - 10n ** 13n, minAmountOut: 10n ** 18n - 10n ** 15n, gasEstimate: 100_000n }) }),
    ],
    quorum: 3,
  });
  const r = await quoter.quote(request());
  assert.deepEqual(r.routes.map((x) => [x.aggregator, x.gasEstimate]), [["paraswap", 100_000n], ["oneinch", 1_000_000n], ["kyberswap", 1_000_000n]]);
  assert.deepEqual(r.warnings, ["oneinch: no gas estimate; ranked with the largest other route's"]);
});

test("without an ETH price, routes rank by gross output with a warning", async () => {
  const quoter = createQuoter({
    adapters: [
      fakeAdapter("kyberswap", { quote: (r) => goodQuote(r, { amountOut: 2_000_000n, minAmountOut: 2_000_000n, gasEstimate: 10n ** 9n }) }),
      fakeAdapter("paraswap"),
    ],
  });
  const r = await quoter.quote(request());
  assert.deepEqual(r.routes.map((x) => [x.aggregator, x.netAmountOut]), [["kyberswap", 2_000_000n], ["paraswap", 1_000_000n]]);
  assert.match(r.warnings[0]!, /gas not valued, routes ranked by gross output: no ETH price/);
});

test("request options: aggregator filter, extra exclusions, explicit gas price, unsupported chain, not enabled", async () => {
  const seen: string[][] = [];
  const kyber = fakeAdapter("kyberswap", { price: 10n ** 18n, excluded: ["pmm-1"] });
  const quote = kyber.quote.bind(kyber);
  kyber.quote = (req, excluded, ctx) => (seen.push(excluded), quote(req, excluded, ctx));
  const para = fakeAdapter("paraswap");
  const quoter = createQuoter({ adapters: [kyber, para] });

  const r = await quoter.quote(request({ aggregators: ["kyberswap"], excludedSources: { kyberswap: ["curve"] }, gasPriceWei: 5n }));
  assert.equal(para.calls, 0);
  assert.deepEqual(seen[0], ["pmm-1", "curve"]);
  assert.equal(r.gasPricing!.gasPriceWei, 5n);

  const other = await quoter.quote(request({ chainId: 10 }));
  assert.deepEqual(other.routes, []);
  assert.deepEqual(other.skipped.map((s) => s.reason), ["chain 10 not supported", "chain 10 not supported"]);

  const disabled = await quoter.quote(request({ aggregators: ["oneinch", "kyberswap"] }));
  assert.deepEqual(disabled.routes.map((x) => x.aggregator), ["kyberswap"]);
  assert.deepEqual(disabled.skipped, [{ aggregator: "oneinch", reason: "not enabled" }]);
});

test("the caller's exclusions are enforced on the route too, when the API ignores them", async () => {
  const kyber = fakeAdapter("kyberswap", { quote: (r) => goodQuote(r, { sources: ["uniswapv3", "curve"] }), price: 10n ** 18n });
  const r = await createQuoter({ adapters: [kyber] }).quote(request({ excludedSources: { kyberswap: ["curve"] } }));
  assert.deepEqual(r.routes, []);
  assert.deepEqual(r.skipped, [{ aggregator: "kyberswap", reason: "rejected: route uses excluded source(s) curve" }]);
});

test("invalid requests are refused before any aggregator is asked", async () => {
  const kyber = fakeAdapter("kyberswap");
  const quoter = createQuoter({ adapters: [kyber] });
  await assert.rejects(quoter.quote(request({ slippageBps: 1_001 })), /slippageBps: Too big/);
  await assert.rejects(quoter.quote(request({ tokenOut: request().tokenIn })), /tokenOut: tokenIn and tokenOut must differ/);
  await assert.rejects(quoter.quote(request({ amountIn: 0n })), /amountIn: must be positive/);
  await assert.rejects(quoter.quote(request({ sender: "0x123" })), /sender: invalid address/);
  // Decimals are required: ParaSwap cannot price tokens outside its list without them.
  const { tokenOutDecimals: _, ...noDecimals } = request();
  await assert.rejects(quoter.quote(noDecimals as QuoteRequest), /tokenOutDecimals: Invalid input/);
  assert.equal(kyber.calls, 0);
});
