/**
 * Real quotes from each enabled aggregator (KyberSwap and ParaSwap; 0x and 1inch too when their keys are set) for
 * the strategy's pairs on Base (first) and Ethereum, built for a contract-like sender, through every check.
 * Read-only: nothing is sent. Run with `npm run test:live` (needs egress, through HTTPS_PROXY on the strategy host).
 */
import { before, test } from "node:test";
import assert from "node:assert/strict";
import type { Address } from "viem";
import { createQuoter, defaultAdapters, installProxyFromEnv, type AggregatorName, type QuoteRequest } from "../../src/index.ts";
import { quoteRequest, TEST_CHAINS } from "../helpers/chains.ts";

const SENDER: Address = "0x1111111111111111111111111111111111111111";
const quoter = createQuoter({ timeoutMs: 20_000 });
const names = defaultAdapters().map((a) => a.name);

before(() => installProxyFromEnv());

/** One aggregator's route for the pair; retried once, since public endpoints fail now and then. */
async function routeFrom(aggregator: AggregatorName, req: QuoteRequest) {
  for (let attempt = 1; ; attempt++) {
    const r = await quoter.quote({ ...req, aggregators: [aggregator] });
    if (r.routes[0] || attempt === 2) return { route: r.routes[0], skipped: r.skipped, warnings: r.warnings };
  }
}

for (const c of TEST_CHAINS) {
  for (const pair of c.pairs) {
    for (const aggregator of names) {
      test(`${c.name} ${aggregator}: ${pair.name} quote with calldata passes every check`, async (t) => {
        const { route, skipped, warnings } = await routeFrom(aggregator, quoteRequest(c, pair, SENDER, 50));
        assert.ok(route, `no route: ${skipped.map((s) => s.reason).join("; ")}`);
        assert.equal(route.amountIn, pair.amountIn);
        assert.ok(route.minAmountOut > 0n && route.minAmountOut <= route.amountOut);
        assert.deepEqual(warnings, []);
        assert.ok(route.gasCostOut !== undefined && route.gasCostOut < route.amountOut / 100n, `gas cost ${route.gasCostOut} of ${route.amountOut}`);
        // ~5k USD each way: the output should be worth the input within 2% when the aggregator prices both.
        if (route.amountInUsd && route.amountOutUsd) {
          assert.ok(Math.abs(1 - route.amountOutUsd / route.amountInUsd) < 0.02, `$${route.amountInUsd} in, $${route.amountOutUsd} out`);
          assert.ok(route.amountInUsd > 1_000 && route.amountInUsd < 10_000, `$${route.amountInUsd}`);
        }
        t.diagnostic(`out ${route.amountOut}, net ${route.netAmountOut}, gas ${route.gasEstimate}, via ${route.sources.join(", ")}`);
      });
    }
  }

  test(`${c.name}, all aggregators at once: ranked best first by net output, within 1% of each other`, async () => {
    const r = await quoter.quote(quoteRequest(c, c.pairs[0]!, SENDER, 50));
    assert.ok(r.routes.length >= 2, `only ${r.routes.length} route(s): ${r.skipped.map((s) => `${s.aggregator}: ${s.reason}`).join("; ")}`);
    for (let i = 1; i < r.routes.length; i++) assert.ok(r.routes[i - 1]!.netAmountOut >= r.routes[i]!.netAmountOut);
    const [best, worst] = [r.routes[0]!.amountOut, r.routes.at(-1)!.amountOut];
    assert.ok(Number(best - worst) / Number(best) < 0.01, `best ${best}, worst ${worst}`);
    assert.ok(r.gasPricing && r.gasPricing.gasPriceWei > 0n && r.gasPricing.outPerEth > 0n);
  });
}
