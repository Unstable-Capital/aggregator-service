import { test } from "node:test";
import assert from "node:assert/strict";
import { checkQuote, excludedIn, minOutFor, RouteRejected } from "../src/check.ts";
import { excludedIn as publicExcludedIn } from "../src/index.ts";
import type { AdapterQuote } from "../src/types.ts";
import { fakeAdapter, goodQuote, OTHER, request, ROUTER, USDC, WETH } from "./helpers/fake.ts";

const adapter = fakeAdapter("kyberswap");
const req = request();
const rejects = (over: Parameters<typeof goodQuote>[1], why: RegExp, r = req) =>
  assert.throws(() => checkQuote(r, adapter, [], goodQuote(r, over)), (e) => e instanceof RouteRejected && why.test(e.message));

test("a consistent quote passes and becomes a route for the request's tokens, through the pinned router", () => {
  const route = checkQuote(req, adapter, [], goodQuote(req, { router: ROUTER.toLowerCase() as `0x${string}`, sources: ["uniswapv3", "uniswapv3", "lido"] }));
  assert.equal(route.aggregator, "kyberswap");
  assert.equal(route.router, ROUTER);
  assert.equal(route.spender, ROUTER);
  assert.equal(route.tokenIn, req.tokenIn);
  assert.equal(route.amountIn, req.amountIn);
  assert.deepEqual(route.sources, ["uniswapv3", "lido"]);
});

test("router pin: a response naming another router, or a chain without a pinned router, is rejected", () => {
  rejects({ router: OTHER, spender: OTHER }, /router 0x2222.* is not the pinned 0x0000.*A1/);
  rejects({}, /chain 8453 not supported/, request({ chainId: 8453 }));
});

test("spender must be the call target: the executor approves and calls the same address", () => {
  rejects({ spender: OTHER }, /spender 0x2222.* differs from call target/);
});

test("native value and a built amountIn other than the requested one are rejected", () => {
  rejects({ value: 1n }, /native value/);
  rejects({ amountIn: req.amountIn - 1n }, /built amountIn 4999999999, requested 5000000000/);
});

test("minAmountOut must be positive, ≤ amountOut and no looser than the slippage (1 ppm rounding tolerance)", () => {
  const floor = minOutFor(1_000_000n, 50);
  assert.equal(floor, 995_000n);
  rejects({ minAmountOut: floor - 3n }, /minAmountOut 994997 inconsistent with amountOut 1000000 at 50 bps \(floor 995000\)/);
  rejects({ minAmountOut: 1_000_001n }, /inconsistent/);
  rejects({ minAmountOut: 0n }, /inconsistent/);
  rejects({ amountOut: 0n, minAmountOut: 0n }, /zero output/);
  // Rounding by one unit, or a tighter minimum, is fine.
  assert.ok(checkQuote(req, adapter, [], goodQuote(req, { minAmountOut: floor - 1n })));
  assert.ok(checkQuote(req, adapter, [], goodQuote(req, { minAmountOut: 1_000_000n })));
});

test("tokens and recipient decoded from the calldata must match the request; one not decoded fails closed", () => {
  const decoded = goodQuote(req).decoded;
  rejects({ decoded: { ...decoded, tokenIn: WETH } }, /calldata sells 0xC02a/);
  rejects({ decoded: { ...decoded, tokenOut: USDC } }, /calldata buys 0xA0b8/);
  rejects({ decoded: { ...decoded, recipient: OTHER } }, /calldata pays 0x2222/);
  rejects({ decoded: { tokenIn: req.tokenIn, recipient: req.recipient } as AdapterQuote["decoded"] }, /calldata buys undefined/);
  rejects({ decoded: undefined as unknown as AdapterQuote["decoded"] }, /calldata not decoded/);
});

test("routes through excluded or off-chain-priced sources are rejected even if the API ignored the exclusion", () => {
  assert.throws(() => checkQuote(req, adapter, ["generic-arm"], goodQuote(req, { sources: ["uniswapv3", "Generic-ARM"] })), /excluded source\(s\) Generic-ARM/);
  rejects({ sources: ["uniswapv3", "titan-prop"] }, /titan-prop/);
  const offchain = ["0x_RFQ", "PMM3", "ONE_INCH_LIMIT_ORDER_V4", "kyber-pmm", "AugustusRFQ", "Native", "native-v2", "Hashflow", "bebop", "swaap-v2"];
  const propAmms = ["metric-propamm", "metric-v1", "Fermi Prop", "tessera", "kipseli", "uniswap-v4-aegisprop", "wildcat", "elfomofi", "obric"];
  const onchain = ["uniswapv3", "maker-psm", "dodo-gsp", "kokonut-cpmm", "native-v3", "wrapped-native", "symmetric", "OSwap", "aerodromeslipstream"];
  assert.deepEqual(excludedIn([...offchain, ...propAmms, ...onchain], []), [...offchain, ...propAmms]);
});

test("source exclusions require nonempty named source evidence for every reported source", () => {
  for (const sources of [[], [""], ["   "], ["uniswapv3", " "], new Array<string>(1)]) {
    rejects({ sources }, /route source metadata is missing or empty/);
  }
  rejects({ sources: undefined as unknown as string[] }, /route source metadata is missing or empty/);
  assert.throws(() => checkQuote(req, adapter, ["generic-arm"], goodQuote(req, { sources: [" generic-arm "] })), /excluded source\(s\) generic-arm/);
  for (const sources of [[" custom-amm "], ["custom-amm"]]) {
    assert.throws(() => checkQuote(req, adapter, [" custom-amm "], goodQuote(req, { sources })), /excluded source\(s\) custom-amm/);
  }
  assert.deepEqual(excludedIn([" Native "], []), [" Native "]);
  assert.deepEqual(checkQuote(req, adapter, [], goodQuote(req, { sources: [" uniswapv3 ", "uniswapv3"] })).sources, ["uniswapv3"]);
});

test("the verified exact elfomo alias is denied with no caller exclusions, without matching unrelated names", () => {
  assert.equal(publicExcludedIn, excludedIn, "service clients use the identical pure source-policy function");
  for (const name of ["elfomo", "ELFOMO", " ElfOmO ", "elfomofi"]) {
    rejects({ sources: ["uniswapv3", name] }, /excluded source/);
    assert.deepEqual(excludedIn([name], []), [name]);
  }
  for (const name of ["elfomorph", "not-elfomo", "elfomo-new-unverified", "uniswapv3", "native-v3", "kokonut-cpmm"])
    assert.deepEqual(checkQuote(req, adapter, [], goodQuote(req, { sources: [name] })).sources, [name]);
});
