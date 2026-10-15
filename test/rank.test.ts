import { test } from "node:test";
import assert from "node:assert/strict";
import { checkQuote } from "../src/check.ts";
import { gasCostOut, median, rankRoutes } from "../src/rank.ts";
import type { AggregatorName } from "../src/types.ts";
import { fakeAdapter, goodQuote, request } from "./helpers/fake.ts";

const req = request();
const route = (name: AggregatorName, amountOut: bigint, gasEstimate: bigint) =>
  checkQuote(req, fakeAdapter(name), [], goodQuote(req, { amountOut, minAmountOut: amountOut, gasEstimate }));
// 1 gwei; 1 ETH = 0.8 tokenOut (wstETH-like, 18 decimals).
const pricing = { gasPriceWei: 10n ** 9n, outPerEth: 8n * 10n ** 17n };

test("gas is valued in tokenOut: gas × price × tokenOut per ETH", () => {
  assert.equal(gasCostOut(1_000_000n, pricing), 8n * 10n ** 14n); // 0.001 ETH of gas = 0.0008 tokenOut
});

test("ranking is by output net of gas: the most gross output can come last", () => {
  const ranked = rankRoutes(
    [route("kyberswap", 10n ** 18n + 5n * 10n ** 14n, 2_000_000n), route("paraswap", 10n ** 18n, 300_000n), route("zerox", 10n ** 18n - 10n ** 15n, 100_000n)],
    pricing,
  );
  // Net: paraswap 1e18 - 2.4e14; zerox 1e18 - 1e15 - 8e13; kyberswap 1e18 + 5e14 - 1.6e15.
  assert.deepEqual(ranked.map((r) => r.aggregator), ["paraswap", "zerox", "kyberswap"]);
  assert.equal(ranked[0]!.gasCostOut, 24n * 10n ** 13n);
  assert.equal(ranked[0]!.netAmountOut, 10n ** 18n - 24n * 10n ** 13n);
  assert.equal(ranked[2]!.netAmountOut, 10n ** 18n - 11n * 10n ** 14n);
});

test("without pricing, routes rank by gross output and carry no gas cost", () => {
  const ranked = rankRoutes([route("paraswap", 100n, 1n), route("kyberswap", 101n, 10_000_000n)]);
  assert.deepEqual(ranked.map((r) => [r.aggregator, r.netAmountOut]), [["kyberswap", 101n], ["paraswap", 100n]]);
  assert.equal("gasCostOut" in ranked[0]!, false);
});

test("ties go to the larger gross output, then by name", () => {
  const ranked = rankRoutes([route("zerox", 1_000n, 1_000_000n), route("paraswap", 1_000n, 1_000_000n), route("kyberswap", 1_001n, 2_000_000n)], {
    gasPriceWei: 1n,
    outPerEth: 10n ** 12n,
  });
  // kyberswap: 1001 - 2 = 999 net, same as the others (1000 - 1), but more gross output.
  assert.deepEqual(ranked.map((r) => r.aggregator), ["kyberswap", "paraswap", "zerox"]);
});

test("a route without a gas estimate (0) is charged the largest other estimate, not nothing", () => {
  const ranked = rankRoutes([route("oneinch", 10n ** 18n + 10n ** 14n, 0n), route("paraswap", 10n ** 18n, 300_000n), route("kyberswap", 10n ** 18n, 1_000_000n)], pricing);
  // oneinch would net 1e18 + 1e14 if gas were free; at 1M gas it nets 1e18 - 7e14, below paraswap's 1e18 - 2.4e14.
  assert.deepEqual(ranked.map((r) => [r.aggregator, r.gasEstimate]), [["paraswap", 300_000n], ["oneinch", 1_000_000n], ["kyberswap", 1_000_000n]]);
  assert.equal(ranked[1]!.gasCostOut, 8n * 10n ** 14n);
});

test("median picks the lower middle and handles empty input", () => {
  assert.equal(median([5n, 1n, 3n]), 3n);
  assert.equal(median([4n, 1n, 3n, 2n]), 2n);
  assert.equal(median([]), undefined);
});
