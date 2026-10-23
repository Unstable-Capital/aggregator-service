# aggregator-service

Ranked, checked DEX-aggregator routes with router calldata, for a given sender and recipient. **Keyless:** it
never holds a wallet key and never signs. One process serves every bot on the host. It holds the aggregator API
keys, the per-aggregator rate limits and a short cache of indicative prices; calldata is always built fresh.

It is also a library: the strategy (`leveraged-funding-arbitrage`) imports the same quoter as a pinned git
dependency, and falls back to it in-process when the service is down.

Chains: **Base** (8453; the first market, Morpho cbBTC/USDC) and **Ethereum** (1; wstETH/USDT).

## Run

```bash
npm install
npm start              # HTTP service on 127.0.0.1:8787 (also the package's `aggregator-service` bin)
npm test               # unit tests, offline (~2 s)
npm run test:live      # real quotes from each aggregator on Base and Ethereum (read-only; ~20 s)
npm run test:fork      # each aggregator's calldata executed on anvil forks of Base, then Ethereum (needs Foundry)
npm run typecheck
```

Requires Node ≥ 22.9. The bin (`bin/aggregator-service.mjs`) runs `src/server/main.ts` under tsx, a dependency it
resolves from the package itself, so it starts from any directory. A host program can instead bundle the service:
`serve(env)` (exported) starts it as `main.ts` does, and `createHttpServer(quoter, log)` is the bare HTTP API.
Environment:

| Variable | Default | |
|---|---|---|
| `PORT` | `8787` | Listens on 127.0.0.1 only. |
| `QUOTE_QUORUM` | `2` | Answer once this many aggregators gave a usable route (1–4). |
| `QUOTE_TIMEOUT_MS` | `8000` | Per-aggregator limit for quote + build (500–120000). |
| `ONEINCH_API_KEY` | – | Enables 1inch. |
| `ZERO_X_API_KEY` | – | Enables 0x, on the chains with an RPC below. |
| `ETH_RPC_URLS`, `BASE_RPC_URLS` | – | Read-only RPCs used to look up 0x's genuine Settler, comma-separated, tried in order (the strategy's names, so both can share one environment file). The singular `ETH_RPC_URL` / `BASE_RPC_URL` are read when the plural is unset. Without one, 0x stays off on that chain. Never logged. |
| `HTTPS_PROXY`, `NO_PROXY` | – | Outbound requests go through the proxy (this host has no direct egress to KyberSwap). `NO_PROXY` must include `127.0.0.1`, or calls to a local RPC and to this service go through the proxy too. |
| `BASE_FORK_URL` | `https://base-rpc.publicnode.com` | Fork tests only. Use a private RPC: the public one errors under anvil's load. |
| `ETH_FORK_URL` | `http://127.0.0.1:8545` | Fork tests only. |

Out-of-range settings stop start-up. Logs are one JSON object per line on stdout. SIGINT/SIGTERM stop accepting
connections, let in-flight quotes finish (each connection closes after its answer; at most the quote timeout + 2 s,
and at least 10 s), then exit.

## HTTP API

JSON in and out; bigints are decimal strings.

`POST /v1/quote`

```json
{
  "chainId": 8453,
  "tokenIn": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  "tokenOut": "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf",
  "amountIn": "5000000000",
  "sender": "0x…executor",
  "recipient": "0x…executor",
  "slippageBps": 50,
  "tokenInDecimals": 6,
  "tokenOutDecimals": 8
}
```

- **Required fields:** `chainId`, `tokenIn`, `tokenOut`, `amountIn`, `sender`, `recipient`, `slippageBps`,
  `tokenInDecimals` and `tokenOutDecimals`.
- **`slippageBps`:** at most 1000.
- **Decimals:** required. ParaSwap refuses tokens outside its list without them, and that includes USDC and cbBTC on
  Base.
- **Other optional fields:**
  - `aggregators`: ask only these, e.g. `["kyberswap"]`.
  - `excludedSources`: more sources to avoid, per aggregator, e.g. `{"kyberswap": ["curve"]}`. These are added to
    the defaults and never replace them, and a route through one is refused even if the API ignored it.
  - `gasPriceWei`: the gas price used for ranking.

The response is 200 even when no aggregator has a route (see `skipped`):

```json
{
  "routes": [
    {
      "aggregator": "kyberswap",
      "tokenIn": "0x8335…", "tokenOut": "0xcbB7…",
      "router": "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5",
      "spender": "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5",
      "data": "0xe21fd0e9…", "value": "0",
      "amountIn": "5000000000", "amountOut": "6149805", "minAmountOut": "6119056",
      "gasEstimate": "917366", "gasCostOut": "16", "netAmountOut": "6149789",
      "amountInUsd": 4998.18, "amountOutUsd": 4997.34,
      "sources": ["pancake-v3", "aerodrome-cl-3"]
    }
  ],
  "skipped": [{ "aggregator": "paraswap", "reason": "timed out after 8000 ms" }],
  "gasPricing": { "gasPriceWei": "6000000", "outPerEth": "2922005" },
  "warnings": []
}
```

- **Order:** `routes` are best first, ranked by `netAmountOut`.
- **The executor's call:** approve `spender` for exactly `amountIn`, then call `router` with `data`.
- **`skipped`:** why each other aggregator gave nothing. The reason can be `not enabled` (asked for by name, but no
  key or RPC), `chain N not supported`, an API error, a failed check (starting `rejected:`), a timeout, or
  `dropped`: still running when the quorum answered.

`GET /health`: per-aggregator `status` (`ok`, `failing` or `unused`), success and failure counts, the last error,
and the supported chains and rate.

Errors: 400 for an invalid request (with the reason), 404, 405, 413 (a body over 64 KB), and 500.

## Library

```ts
import { createQuoter, installProxyFromEnv, quoteViaService } from "aggregator-service";

installProxyFromEnv();                       // once, if outbound traffic needs the proxy
const quoter = createQuoter();               // adapters from the environment; keep one per process
const { routes, skipped } = await quoter.quote({ chainId: 8453, tokenIn, tokenOut, amountIn, sender, recipient, slippageBps: 50, tokenInDecimals: 6, tokenOutDecimals: 8 });

// Through the service, sharing one deadline with the in-process fallback:
const signal = AbortSignal.timeout(10_000);
const result = await quoteViaService("http://127.0.0.1:8787", req, 10_000, signal).catch(() => {
  signal.throwIfAborted();
  return quoter.quote(req, { signal });
});
```

With the proxy installed, `NO_PROXY` must include `127.0.0.1`. Otherwise the call to the service goes to the proxy,
fails, and the fallback is taken every time without notice.

- **Options:** `createQuoter({ adapters, quorum, timeoutMs, priceTtlMs })`.
- **Router table:** `ROUTERS[chainId][aggregator]` is each aggregator's pinned router (call target = spender) on
  Ethereum and Base, for a caller that allow-lists routers on-chain.
- **Errors from `quoteViaService`:** the status comes first. A non-2xx answer throws `HTTP <status>` with the
  service's `error`, or the start of the body when something else answered (a proxy's HTML error page).
- **Default instance:** `quote(req)` uses one shared default quoter.
- **Cancellation:** `quote(req, { signal })`, `quoter.quote(req, { signal })` and the fourth argument to
  `quoteViaService(url, req, timeoutMs, signal)` cancel that caller's work and response wait. Cancellation is not
  recorded as an aggregator failure. A shared indicative-price refresh keeps its existing bounded lifetime for
  other callers; a disconnected HTTP client does not cancel work already running in the remote service.
- **Source evidence:** a route must report a nonempty list of named sources. Missing, blank or sparse evidence is
  rejected; source/exclusion names are trimmed consistently before checking. Opaque route and HMAC payloads remain
  unchanged.
- **Source form:** the package exports TypeScript sources (`src/index.ts`), as the strategy runs on tsx and bundles
  with esbuild.

## Aggregators

| | Key | Router = spender (Ethereum and Base) | Calldata decoded and checked | Off-chain-priced sources excluded via |
|---|---|---|---|---|
| KyberSwap | – | MetaAggregationRouterV2 `0x6131B5fa…37b5` | `swap` / `swapSimpleMode` description: amount, minimum, both tokens, receiver | `excludeRFQSources`, a static list, and Kyber's own source list (RFQ tag or name), refreshed hourly |
| ParaSwap (Velora) v6.2 | – | Augustus v6.2 `0x6A000F20…1068` | `swapExactAmountIn` (the only method requested): amount, minimum (`toAmount`), both tokens, beneficiary | `excludeRFQ`, and `excludeDEXS` with RFQ makers and the prop AMMs seen |
| 0x | `ZERO_X_API_KEY` and an RPC | AllowanceHolder `0x00000000…2734` | `exec`: token and amount, and operator = target = the genuine Settler; the inner call must be Settler's `execute`, whose slippage struct gives the minimum, buy token and recipient | `excludedSources=0x_RFQ` |
| 1inch v6 | `ONEINCH_API_KEY` | AggregationRouterV6 `0x11111112…2A65` | the generic `swap` only: amount, minimum, both tokens, receiver | name pattern only (see open points) |

- **Router verification.** All four routers were checked on both chains (2026-10-15): code at the address, the
  decoded methods dispatched, and the API naming the address where a key was not needed.
- **Odos:** it shut its API down on 2026-07-30, so there is no adapter.
- **0x's Settler.** AllowanceHolder is a generic forwarder: `exec` lets the operator pull the input and calls any
  target. So both must be the genuine taker-submitted Settler, read from 0x's registry
  (`0x00000000000004533Fe15556B1E086BB1A72cEae`): `ownerOf(2)`, or `prev(2)` during the "dwell time" after a
  redeploy, when the API still targets the old one. This is what 0x's own guidance asks for. The lookup is cached
  for 5 min. A revert means Settler is paused, and then no 0x route is accepted. The calldata minimum must equal the
  API's `minBuyAmount`.
- **The Permit2 flow (0x)** is not used: its spender is not the call target.
- **1inch's unoswap family** is refused. It names no output token, and it hands the input to whatever pool the
  calldata packs, so nothing here could check where the funds go.

## Safety model

The service is a quote source. The strategy's executor stays the safety boundary: routers are allow-listed on-chain,
output is measured on-chain, and the minimum is bounded by the oracle. On top of that, every route returned here has
passed `checkQuote` (`src/check.ts`):

1. **Pinned router.** The call target is the router pinned for that aggregator and chain; a response naming
   any other address is rejected. For 0x, whose router forwards to another contract, that contract must be the
   genuine Settler too (see Aggregators).
2. **Spender is the call target.** The executor approves and calls the same address; routes where they differ
   are skipped.
3. **Exact input, no native value.** The amount the calldata will pull equals the request; `value` is 0.
4. **Consistent minimum.** `minAmountOut` is positive, at most `amountOut`, and no looser than `slippageBps`
   allows (1 ppm rounding tolerance). It is always the minimum encoded in the calldata (see the table), never a JSON
   field. Flags and fees in the calldata are not checked (e.g. KyberSwap's and 1inch's partial-fill flags, Kyber's
   fee receivers, ParaSwap's `partnerAndFee`), so it is the aggregator's stated minimum, not a guarantee of what
   reaches the recipient.
5. **Tokens and recipient decoded from the calldata** match the request. Every adapter must decode all three; a
   route where one is missing is refused.
6. **No off-chain-priced sources.** This covers:
   - RFQ makers, PMMs and limit orders (signed quotes that expire before inclusion and fail on forks);
   - prop AMMs: pools repriced by their maker each block, whose quotes can assume an update not yet on-chain.
     ParaSwap's routes through `kipseli` reverted on a Base fork, which the strategy's rehearsals would hit.

   They are excluded in each request where the API allows. Any route still using one, matched by name
   (`OFFCHAIN_PRICED`), is refused.

These checks also make no judgement on price: `amountOut` is the aggregator's. **The final guard is the executor's:**
it measures the output on-chain and requires at least the sum of the routes' `minAmountOut`, which the strategy bounds
by the oracle. A caller without such a check relies on the routers alone.

Responses are schema-checked with zod. Built calldata is never cached. The caches are the indicative WETH → tokenOut
price used to value gas (30 s; the last good one stands in for up to 10 min), Kyber's source list (1 h) and 0x's
Settler addresses (5 min). The listener is bound to 127.0.0.1.

## Ranking

- **Formula:** `netAmountOut = amountOut − gasEstimate × gasPrice × (tokenOut per ETH)`.
- **Gas price:** the request's `gasPriceWei`, else the median the aggregators report.
- **tokenOut per ETH:** an indicative 1 WETH → tokenOut quote. KyberSwap and ParaSwap are asked at once, each on
  its own time limit, and the first answer is cached for 30 s.
- **A slow or failed price:** after the race the quote waits at most 0.5 s more for it, then uses the last good price
  (up to 10 min old). Without one, routes rank by gross output, with a warning.
- **No gas estimate:** a route whose aggregator gave none (0x and 1inch may not) is given the largest estimate among
  the other routes, with a warning, so a missing figure never makes it look cheaper.
- **Not counted:** Base's L1 data fee.
- **Timing:** aggregators race with per-aggregator timeouts. The quoter answers once `quorum` of them gave a usable
  route; a rejected route does not count, and later answers are aborted and dropped.

## Tests

- **Unit (`test/*.test.ts`), offline:**
  - ranking net of gas, including routes without a gas estimate;
  - every check (router pin, spender = target, slippage/minimum, decoded fields, excluded sources);
  - adapter parsing against captured KyberSwap/ParaSwap responses (`test/fixtures/`) and synthetic 0x/1inch
    ones;
  - per adapter, calldata re-encoded with one field changed (receiver, minimum, either token, amount) and
    tampered router, spender or value, each refused by its own check; 0x's operator, target, inner call and
    Settler registry; 1inch's unoswap;
  - Kyber's source list: tag and name matches, pagination, a failed or hung refresh;
  - quorum and timeouts, the ETH price (parallel, stale fallback), rate limiter, cache;
  - the HTTP API, plus the binary itself: start-up, bad settings, `/health`, SIGTERM, shutdown with a quote in
    flight.
- **Live (`test/live/`):** every enabled aggregator, every pair, on both chains, with all checks:
  - Base: USDC ↔ cbBTC.
  - Ethereum: USDC/USDT → wstETH, wstETH → USDT, USDT → USDC.
- **Fork (`test/fork/`), one anvil per chain, Base first.** Per pair:
  1. Reset the fork to the chain head.
  2. Quote every aggregator for a fresh EOA and for `test/fork/fixture/SwapCaller.sol` (approve exactly, call,
     clear the allowance, like LeverageExecutor).
  3. Execute each route on a snapshot. Output must be ≥ `minAmountOut`, the input spent exactly, and no allowance
     left.

  Tokens are funded through their balance slots (USDC and cbBTC on Base: 9; USDC: 9 and USDT: 2 on Ethereum);
  wstETH by staking ETH. An aggregator with no route is skipped with its reason; two must pass per caller.
  - The EOA is a fresh key: KyberSwap refuses to build for anvil's well-known accounts (`wallets invalid`).
  - Block time advances one block time per block from the fork head (2 s on Base, 12 s on Ethereum), as for a
    transaction sent right after its quote. On wall-clock time, routes run minutes later on state pinned at the
    quote revert (ParaSwap's always).
  - Base is slow: each first execution cold-fetches pool state through the RPC, about a minute. Use a private
    `BASE_FORK_URL`.

## Open points

- **0x and 1inch are untested against their real APIs** (no keys here). Their adapters follow the documented
  responses and are unit-tested on synthetic ones. 0x's exec → Settler `execute` shape and the registry's
  addresses were checked on-chain (2026-10-15: Base's API still targets `prev(2)`).
  - 1inch: its PMM and limit-order protocol ids are not passed as exclusions, because unconfirmed ids may fail the
    request. Routes using them are refused by name instead. With a key, read `/liquidity-sources` and fill
    `excludedSources`.
  - 1inch: the API has no documented switch to avoid unoswap, so expect many 1inch routes to be refused.
- **ParaSwap has no current source list.** New prop AMMs are refused by name, not routed around, until added to its
  list.
- **Send promptly.** Calldata is meant for inclusion within seconds; ParaSwap's reverts when included minutes later.

## Layout

| Path | Purpose |
|---|---|
| `src/index.ts` | Library exports and a default `quote()`. |
| `src/quote.ts` | `createQuoter`: race, checks, gas valuation, ranking, rate limiters, price cache, health. |
| `src/check.ts` | The route checks and the off-chain-priced source pattern. |
| `src/rank.ts`, `src/race.ts` | Ranking net of gas; race to a quorum with per-task timeouts. |
| `src/adapters/` | KyberSwap, ParaSwap, 0x (with its Settler registry), 1inch; `index.ts` picks them from the environment and exports the router table. |
| `src/request.ts`, `src/schema.ts` | Request validation; response-field schemas. |
| `src/net/` | Proxy, rate-limited JSON requests, token bucket, TTL cache. |
| `src/server/`, `bin/` | HTTP API (`http.ts`), `serve()` (`serve.ts`), the service's entry point (`main.ts`) and the package's bin that runs it under tsx. |
| `src/client.ts` | `quoteViaService` and the response schema. |
| `test/` | Unit tests, `live/`, `fork/` (with the SwapCaller fixture), `fixtures/`, `helpers/`. |
