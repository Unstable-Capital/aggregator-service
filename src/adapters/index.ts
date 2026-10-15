import type { Address } from "viem";
import type { Adapter, AggregatorName } from "../types.ts";
import { kyberswap, ROUTER as KYBERSWAP_ROUTER } from "./kyberswap.ts";
import { oneInch, ROUTER as ONEINCH_ROUTER } from "./oneinch.ts";
import { paraswap, ROUTER as PARASWAP_ROUTER } from "./paraswap.ts";
import { ALLOWANCE_HOLDER, settlerRegistry, zeroX } from "./zerox.ts";

export { kyberswap, oneInch, paraswap, settlerRegistry, zeroX };

/** The chains the service quotes on: Ethereum and Base. */
export const CHAIN_IDS = [1, 8453] as const;

/**
 * Each aggregator's pinned router (call target = spender) per chain: a route through any other address is rejected
 * (checkQuote). A caller that allow-lists routers on-chain, such as the strategy's executor, allows these. 0x's
 * (AllowanceHolder) is used only where 0x is enabled; see defaultAdapters.
 */
export const ROUTERS: Readonly<Record<number, Readonly<Record<AggregatorName, Address>>>> = Object.freeze(
  Object.fromEntries(
    CHAIN_IDS.map((chainId) => [
      chainId,
      Object.freeze({ kyberswap: KYBERSWAP_ROUTER, paraswap: PARASWAP_ROUTER, zerox: ALLOWANCE_HOLDER, oneinch: ONEINCH_ROUTER }),
    ]),
  ),
);

/**
 * A chain's read-only RPC URLs from the environment: `<PREFIX>_RPC_URLS`, comma-separated in priority order (as the
 * strategy names them), else the single `<PREFIX>_RPC_URL`.
 */
export function rpcUrlsFromEnv(env: NodeJS.ProcessEnv, prefix: "ETH" | "BASE"): string[] {
  const raw = env[`${prefix}_RPC_URLS`] || env[`${prefix}_RPC_URL`] || "";
  return raw
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean);
}

/**
 * KyberSwap and ParaSwap need no key; 1inch is added when ONEINCH_API_KEY is set, and 0x when ZERO_X_API_KEY is
 * set, on the chains with a read-only RPC to look up its Settler (ETH_RPC_URLS or ETH_RPC_URL, BASE_RPC_URLS or
 * BASE_RPC_URL). (Odos, also keyless, shut its API down on 2026-07-30.)
 */
export function defaultAdapters(env: NodeJS.ProcessEnv = process.env): Adapter[] {
  const rpcUrls: Record<number, string[]> = {};
  for (const [chainId, prefix] of [[1, "ETH"], [8453, "BASE"]] as const) {
    const urls = rpcUrlsFromEnv(env, prefix);
    if (urls.length) rpcUrls[chainId] = urls;
  }
  return [
    kyberswap,
    paraswap,
    ...(env.ZERO_X_API_KEY && Object.keys(rpcUrls).length ? [zeroX(env.ZERO_X_API_KEY, settlerRegistry(rpcUrls))] : []),
    ...(env.ONEINCH_API_KEY ? [oneInch(env.ONEINCH_API_KEY)] : []),
  ];
}
