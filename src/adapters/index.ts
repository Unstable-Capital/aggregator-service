import type { Adapter } from "../types.ts";
import { kyberswap } from "./kyberswap.ts";
import { oneInch } from "./oneinch.ts";
import { paraswap } from "./paraswap.ts";
import { settlerRegistry, zeroX } from "./zerox.ts";

export { kyberswap, oneInch, paraswap, settlerRegistry, zeroX };

/**
 * KyberSwap and ParaSwap need no key; 1inch is added when ONEINCH_API_KEY is set, and 0x when ZERO_X_API_KEY is
 * set, on the chains with a read-only RPC to look up its Settler (ETH_RPC_URL, BASE_RPC_URL). (Odos, also keyless,
 * shut its API down on 2026-07-30.)
 */
export function defaultAdapters(env: NodeJS.ProcessEnv = process.env): Adapter[] {
  const rpcUrls: Record<number, string> = {};
  if (env.ETH_RPC_URL) rpcUrls[1] = env.ETH_RPC_URL;
  if (env.BASE_RPC_URL) rpcUrls[8453] = env.BASE_RPC_URL;
  return [
    kyberswap,
    paraswap,
    ...(env.ZERO_X_API_KEY && Object.keys(rpcUrls).length ? [zeroX(env.ZERO_X_API_KEY, settlerRegistry(rpcUrls))] : []),
    ...(env.ONEINCH_API_KEY ? [oneInch(env.ONEINCH_API_KEY)] : []),
  ];
}
