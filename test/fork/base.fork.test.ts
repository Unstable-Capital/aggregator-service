/**
 * Base (the first market, Morpho cbBTC/USDC): each aggregator's USDC ↔ cbBTC route, built for and executed from a
 * fresh EOA and from a contract caller (test/fork/fixture's SwapCaller: approve exactly, call the router, clear the
 * allowance, like the strategy's LeverageExecutor) on an anvil fork of Base. Run with `npm run test:fork`
 * (needs anvil and forge; BASE_FORK_URL, default https://base-rpc.publicnode.com).
 */
import { BASE } from "../helpers/chains.ts";
import { forkSwapSuite } from "../helpers/fork.ts";

forkSwapSuite(BASE);
