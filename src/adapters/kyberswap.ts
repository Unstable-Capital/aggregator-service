import { decodeFunctionData, parseAbi, type Address, type Hex } from "viem";
import { z } from "zod";
import { OFFCHAIN_PRICED } from "../check.ts";
import { within } from "../race.ts";
import { address, decimalString, hex, uint, usd } from "../schema.ts";
import type { Adapter, AdapterContext, PriceRequest, RequestJson } from "../types.ts";

// https://docs.kyberswap.com/kyberswap-solutions/kyberswap-aggregator/aggregator-api-specification/evm-swaps
const API = "https://aggregator-api.kyberswap.com";
const SETTINGS = "https://ks-setting.kyberswap.com/api/v1/dexes";
const CLIENT_ID = "aggregator-service";
const CHAINS: Record<number, string> = { 1: "ethereum", 8453: "base" };
/**
 * MetaAggregationRouterV2, the call target; it pulls tokenIn itself (spender = target). Verified 2026-10-15 on
 * both chains: the API names it, and the deployed code dispatches swap and swapSimpleMode.
 */
export const ROUTER: Address = "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5";
const ROUTERS: Record<number, Address> = { 1: ROUTER, 8453: ROUTER };

/**
 * Sent with `excludeRFQSources=true` and the sources Kyber's own list marks as off-chain priced (listedExclusions),
 * which this static list backs up when that list is unavailable. Names from Kyber's Ethereum and Base lists on
 * 2026-10-15 (see OFFCHAIN_PRICED for why prop AMMs are out; Kyber's quote for `fermi` even carries storage
 * overrides).
 */
const EXCLUDED = [
  // RFQ makers, PMMs and limit orders (kyberswap-dex-lib's RFQSourceSet).
  "kyber-pmm", "pmm-1", "pmm-2", "pmm-3", "pmm-4", "pmm-5", "pmm-6", "pmm-7", "pmm-8", "pmm-10", "pmm-11", "pmm-12", "pmm-13", "pmm-14", "pmm-20",
  "native-v1", "native-v2", "hashflow-v3", "bebop", "clipper", "swaap-v2", "dexalot", "kyberswap-limit-order-v2", "lo1inch", "uniswap-lo",
  // Prop AMMs.
  "metric-propamm", "axima-v2", "fermi", "tessera", "elfomofi", "obric", "wildcat", "wildcard", "poe", "titan-prop", "kaliber-prop",
  "kaliber-rwa-prop", "kipseli-prop", "wasabi-prop", "1010-prop", "flux-prop", "manta-prop", "nemo-prop", "prism-prop", "spire-prop",
  "tidefi-prop", "uniswap-v4-aegisprop", "uniswap-v4-hyfiprop",
  // From the strategy's former list of off-chain-priced sources (its `execution.excludedSources`, dropped when this
  // service took over every exclusion).
  "generic-arm",
];

const routerAbi = parseAbi([
  "struct SwapDescriptionV2 { address srcToken; address dstToken; address[] srcReceivers; uint256[] srcAmounts; address[] feeReceivers; uint256[] feeAmounts; address dstReceiver; uint256 amount; uint256 minReturnAmount; uint256 flags; bytes permit; }",
  "struct SwapExecutionParams { address callTarget; address approveTarget; bytes targetData; SwapDescriptionV2 desc; bytes clientData; }",
  "function swap(SwapExecutionParams execution) payable returns (uint256 returnAmount, uint256 gasUsed)",
  "function swapSimpleMode(address caller, SwapDescriptionV2 desc, bytes executorData, bytes clientData) returns (uint256 returnAmount, uint256 gasUsed)",
]);

/** The swap description the router enforces (amount pulled, minimum, receiver). */
function decodeKyberSwap(data: Hex) {
  const call = decodeFunctionData({ abi: routerAbi, data });
  return call.functionName === "swap" ? call.args[0].desc : call.args[1];
}

/** The route summary goes back to /route/build verbatim, so only the fields used here are checked. */
const routeSummary = z.looseObject({
  amountIn: decimalString,
  amountOut: decimalString,
  gasPrice: decimalString,
  route: z.array(z.array(z.looseObject({ exchange: z.string() }))),
});
const envelope = <T extends z.ZodType>(data: T) => z.object({ code: z.number(), message: z.string().optional(), data: data.optional() });
const routesResponse = envelope(z.object({ routeSummary }));
const buildResponse = envelope(
  z.object({
    amountIn: uint,
    amountOut: uint,
    amountInUsd: usd,
    amountOutUsd: usd,
    gas: uint,
    data: hex,
    routerAddress: address,
    transactionValue: uint.optional(),
  }),
);

function unwrap<T>(body: { code: number; message?: string; data?: T }, what: string): T {
  if (body.code !== 0 || body.data === undefined) throw new Error(`KyberSwap ${what}: code ${body.code} ${body.message ?? ""}`.trim());
  return body.data;
}

const headers = { "x-client-id": CLIENT_ID };

const PAGE = 100;
const dexesResponse = z.object({
  data: z.object({
    dexes: z.array(z.object({ dexId: z.string(), name: z.string(), tags: z.array(z.object({ name: z.string() })).nullish() })),
    pagination: z.object({ totalItems: z.number() }),
  }),
});
/** A source-list refresh has this long in all (Base's list is two pages of ~1.5 s each through the proxy). */
const LIST_TIMEOUT_MS = 10_000;
/** After a failed refresh, the next is tried this much later; the last good list is used meanwhile. */
const LIST_RETRY_MS = 60_000;

/** Every enabled source Kyber tags "RFQ sources" or whose id or name marks it as off-chain priced. */
async function loadListedExclusions(chainId: number, request: RequestJson): Promise<string[]> {
  const signal = AbortSignal.timeout(LIST_TIMEOUT_MS);
  const out: string[] = [];
  for (let page = 1; ; page++) {
    const url = `${SETTINGS}?chain=${CHAINS[chainId]}&isEnabled=true&pageSize=${PAGE}&page=${page}`;
    const { data } = await request(url, dexesResponse, { signal });
    for (const d of data.dexes) {
      if (d.tags?.some((t) => /rfq/i.test(t.name)) || OFFCHAIN_PRICED.test(d.dexId) || OFFCHAIN_PRICED.test(d.name)) out.push(d.dexId);
    }
    if (data.dexes.length < PAGE || page * PAGE >= data.pagination.totalItems) return out;
  }
}

async function routes(p: PriceRequest, excluded: string[], { request }: AdapterContext) {
  const params = new URLSearchParams({
    tokenIn: p.tokenIn,
    tokenOut: p.tokenOut,
    amountIn: p.amountIn.toString(),
    excludeRFQSources: "true",
    gasInclude: "true",
  });
  if (excluded.length) params.set("excludedSources", excluded.join(","));
  return unwrap(await request(`${API}/${CHAINS[p.chainId]}/api/v1/routes?${params}`, routesResponse, { headers }), "routes");
}

export interface KyberSwapOptions {
  /** How often Kyber's source list is refreshed (default 1 h). */
  listTtlMs?: number;
  /** How long a quote waits for a refresh before going on with the last good list (default 1 s). */
  listWaitMs?: number;
}

/** A KyberSwap adapter with its own source-list state; `kyberswap` is the process-wide one. */
export function createKyberSwap({ listTtlMs = 3_600_000, listWaitMs = 1_000 }: KyberSwapOptions = {}): Adapter {
  /** Per chain: the last list loaded (kept when a refresh fails), when the next refresh is due, the one in flight. */
  const lists = new Map<number, { ids: string[]; dueAt: number; refresh?: Promise<void> }>();

  /**
   * Kyber adds new RFQ makers and prop AMMs often (pmm-20, titan-prop, ...), so the static list is extended with
   * the ones its own list marks. The refresh runs on its own time limit, not the quote's, so a slow or dropped
   * quote cannot cancel it; a quote waits for it at most `listWaitMs`, then goes on with the last good list (empty
   * until one loads; the static list, `excludeRFQSources` and the route check still apply).
   */
  async function listedExclusions(chainId: number, { request }: AdapterContext): Promise<string[]> {
    const list = lists.get(chainId) ?? { ids: [], dueAt: 0 };
    lists.set(chainId, list);
    if (!list.refresh && performance.now() >= list.dueAt) {
      list.refresh = loadListedExclusions(chainId, request)
        .then(
          (ids) => {
            list.ids = ids;
            list.dueAt = performance.now() + listTtlMs;
          },
          () => {
            list.dueAt = performance.now() + LIST_RETRY_MS;
          },
        )
        .finally(() => {
          list.refresh = undefined;
        });
    }
    if (list.refresh) await within(list.refresh, listWaitMs, undefined);
    return list.ids;
  }

  return {
    name: "kyberswap",
    routers: ROUTERS,
    excludedSources: EXCLUDED,
    ratePerSecond: 5,

    async quote(req, excluded, ctx) {
      const listed = await listedExclusions(req.chainId, ctx);
      const { routeSummary } = await routes(req, [...new Set([...excluded, ...listed])], ctx);
      const built = unwrap(
        await ctx.request(`${API}/${CHAINS[req.chainId]}/api/v1/route/build`, buildResponse, {
          method: "POST",
          headers,
          body: { routeSummary, sender: req.sender, recipient: req.recipient, slippageTolerance: req.slippageBps, source: CLIENT_ID },
        }),
        "build",
      );
      const desc = decodeKyberSwap(built.data);
      if (desc.amount !== built.amountIn) throw new Error(`KyberSwap calldata pulls ${desc.amount}, response says ${built.amountIn}`);
      return {
        router: built.routerAddress,
        spender: built.routerAddress,
        data: built.data,
        value: built.transactionValue ?? 0n,
        amountIn: desc.amount,
        amountOut: built.amountOut,
        minAmountOut: desc.minReturnAmount,
        gasEstimate: built.gas,
        gasPriceWei: BigInt(routeSummary.gasPrice),
        amountInUsd: built.amountInUsd,
        amountOutUsd: built.amountOutUsd,
        sources: routeSummary.route.flat().map((hop) => hop.exchange),
        decoded: { tokenIn: desc.srcToken, tokenOut: desc.dstToken, recipient: desc.dstReceiver },
      };
    },

    async price(p, ctx) {
      return BigInt((await routes(p, EXCLUDED, ctx)).routeSummary.amountOut);
    },
  };
}

export const kyberswap = createKyberSwap();
