import { isAddressEqual, type Address } from "viem";
import { defaultAdapters } from "./adapters/index.ts";
import { checkQuote, type CheckedRoute } from "./check.ts";
import { errorMessage } from "./log.ts";
import { TtlCache } from "./net/cache.ts";
import { RateLimiter } from "./net/limiter.ts";
import { createRequest } from "./net/request.ts";
import { raceToQuorum, within } from "./race.ts";
import { median, ONE_ETH, rankRoutes } from "./rank.ts";
import { parseQuoteRequest } from "./request.ts";
import type { Adapter, AdapterContext, AggregatorName, PriceRequest, QuoteOptions, QuoteRequest, QuoteResult } from "./types.ts";

/** Wrapped native token per chain: gas is valued with an indicative WETH → tokenOut price. */
const WETH: Record<number, Address> = {
  1: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
  8453: "0x4200000000000000000000000000000000000006",
};
/** After the race, how long a quote still waits for an ETH price that is loading. */
const PRICE_GRACE_MS = 500;
/** How long the last good ETH price stands in when a refresh fails or is slow. */
const STALE_PRICE_MS = 10 * 60_000;

export interface QuoterOptions {
  /** Default: defaultAdapters() (keyless ones plus keyed ones whose key is set). */
  adapters?: Adapter[];
  /** Answer once this many aggregators gave a usable route; later answers are dropped (default 2). */
  quorum?: number;
  /** Per-aggregator limit for quote + build, ms (default 8000). */
  timeoutMs?: number;
  /** How long an indicative price stays cached, ms (default 30 s). */
  priceTtlMs?: number;
}

export interface AdapterHealth {
  name: AggregatorName;
  chains: number[];
  ratePerSecond: number;
  /** "failing" when its last answer was an error, a rejected route or a timeout. */
  status: "ok" | "failing" | "unused";
  successes: number;
  failures: number;
  lastSuccessAt?: string;
  lastFailureAt?: string;
  lastError?: string;
}

export type Quoter = ReturnType<typeof createQuoter>;

/**
 * Quotes from several aggregators at once, each checked (see checkQuote) and ranked by output net of gas.
 * Holds the per-aggregator rate limiters, the indicative-price cache and the health counters, so one quoter
 * should serve a whole process.
 */
export function createQuoter(opts: QuoterOptions = {}) {
  const adapters = opts.adapters ?? defaultAdapters();
  const quorum = opts.quorum ?? 2;
  const timeoutMs = opts.timeoutMs ?? 8_000;
  const limiters = new Map(adapters.map((a) => [a.name, new RateLimiter(a.ratePerSecond)]));
  const prices = new TtlCache<bigint>(opts.priceTtlMs ?? 30_000);
  const health = new Map<AggregatorName, AdapterHealth>(
    adapters.map((a) => [a.name, { name: a.name, chains: Object.keys(a.routers).map(Number), ratePerSecond: a.ratePerSecond, status: "unused", successes: 0, failures: 0 }]),
  );

  const context = (a: Adapter, signal: AbortSignal): AdapterContext => ({ signal, request: createRequest(limiters.get(a.name)!, signal) });

  const record = (name: AggregatorName, error?: string) => {
    const h = health.get(name)!;
    const now = new Date().toISOString();
    if (error === undefined) Object.assign(h, { status: "ok", successes: h.successes + 1, lastSuccessAt: now });
    else Object.assign(h, { status: "failing", failures: h.failures + 1, lastFailureAt: now, lastError: error });
  };

  /** Last good price per `${chainId}:${tokenOut}`, standing in for up to STALE_PRICE_MS. */
  const lastPrices = new Map<string, { value: bigint; at: number }>();
  const recentPrice = (key: string) => {
    const p = lastPrices.get(key);
    return p && performance.now() - p.at < STALE_PRICE_MS ? p.value : undefined;
  };

  /**
   * tokenOut base units per 1 ETH: every aggregator that prices is asked for 1 WETH → tokenOut at once, each on its
   * own time limit, and the first answer wins (cached).
   */
  function outPerEth(chainId: number, tokenOut: Address, tokenOutDecimals: number): Promise<bigint> {
    const weth = WETH[chainId];
    if (!weth) return Promise.reject(new Error(`no wrapped native token known for chain ${chainId}`));
    if (isAddressEqual(weth, tokenOut)) return Promise.resolve(ONE_ETH);
    const key = `${chainId}:${tokenOut}`;
    return prices.get(key, async () => {
      const pricing = adapters.filter((a) => a.price && a.routers[chainId]);
      const p: PriceRequest = { chainId, tokenIn: weth, tokenOut, amountIn: ONE_ETH, tokenInDecimals: 18, tokenOutDecimals };
      const done = new AbortController();
      try {
        const value = await Promise.any(
          pricing.map((a) =>
            a.price!(p, context(a, AbortSignal.any([done.signal, AbortSignal.timeout(timeoutMs)]))).catch((err: unknown) => {
              throw new Error(`${a.name}: ${errorMessage(err)}`);
            }),
          ),
        );
        lastPrices.set(key, { value, at: performance.now() });
        return value;
      } catch (err) {
        const reasons = (err as AggregateError).errors.map(errorMessage).join("; ");
        throw new Error(`no ETH price for ${tokenOut}: ${reasons || "no adapter prices this chain"}`);
      } finally {
        done.abort(new Error("priced by another aggregator"));
      }
    });
  }

  async function quote(input: QuoteRequest, { signal }: QuoteOptions = {}): Promise<QuoteResult> {
    signal?.throwIfAborted();
    const req = parseQuoteRequest(input);
    const chosen = adapters.filter((a) => !req.aggregators || req.aggregators.includes(a.name));
    const usable = chosen.filter((a) => a.routers[req.chainId]);
    const skipped: QuoteResult["skipped"] = [
      ...[...new Set(req.aggregators)].filter((name) => !adapters.some((a) => a.name === name)).map((aggregator) => ({ aggregator, reason: "not enabled" })),
      ...chosen.filter((a) => !a.routers[req.chainId]).map((a) => ({ aggregator: a.name, reason: `chain ${req.chainId} not supported` })),
    ];
    if (!usable.length) return { routes: [], skipped, warnings: [] };
    // Started alongside the quotes; usually a cache hit.
    const ethPrice = outPerEth(req.chainId, req.tokenOut, req.tokenOutDecimals).then(
      (value) => ({ value }),
      (err) => ({ error: errorMessage(err) }),
    );

    const race = await raceToQuorum<AggregatorName, { route: CheckedRoute; gasPriceWei?: bigint }>(
      usable.map((a) => ({
        name: a.name,
        run: async (signal) => {
          const excluded = [...a.excludedSources, ...(req.excludedSources?.[a.name] ?? [])];
          const q = await a.quote(req, excluded, context(a, signal));
          return { route: checkQuote(req, a, excluded, q), ...(q.gasPriceWei !== undefined && { gasPriceWei: q.gasPriceWei }) };
        },
      })),
      quorum,
      timeoutMs,
      signal,
    );
    signal?.throwIfAborted();
    for (const { name } of race.ok) record(name);
    for (const f of race.failed) record(f.name, f.reason);
    skipped.push(
      ...race.failed.map((f) => ({ aggregator: f.name, reason: f.reason })),
      ...race.dropped.map((name) => ({ aggregator: name, reason: `dropped: a quorum of ${quorum} answered first` })),
    );

    const result: QuoteResult = { routes: [], skipped, warnings: [] };
    if (!race.ok.length) return result;
    const gasPriceWei = req.gasPriceWei ?? median(race.ok.flatMap((r) => (r.value.gasPriceWei !== undefined ? [r.value.gasPriceWei] : [])));
    // A slow price holds the answer back only briefly; the last good one stands in when it is slow or failed.
    // The shared cache may serve another caller: cancel this wait, not its bounded background refresh.
    const price = await within(ethPrice, PRICE_GRACE_MS, { error: "ETH price still loading" }, signal);
    signal?.throwIfAborted();
    const outPerEthValue = "value" in price ? price.value : recentPrice(`${req.chainId}:${req.tokenOut}`);
    if (outPerEthValue === undefined) result.warnings.push(`gas not valued, routes ranked by gross output: ${"error" in price ? price.error : ""}`);
    else if (gasPriceWei === undefined) result.warnings.push("gas not valued, routes ranked by gross output: no gas price");
    else result.gasPricing = { gasPriceWei, outPerEth: outPerEthValue };
    for (const { name, value } of race.ok) {
      if (value.route.gasEstimate === 0n) result.warnings.push(`${name}: no gas estimate; ranked with the largest other route's`);
    }
    result.routes = rankRoutes(race.ok.map((r) => r.value.route), result.gasPricing);
    return result;
  }

  return { quote, health: () => [...health.values()].map((h) => ({ ...h })), timeoutMs };
}
