/**
 * Ethereum (the wstETH/USDT market): each aggregator's route for USDC/USDT → wstETH, wstETH → USDT and USDT → USDC,
 * built for and executed from a fresh EOA and from a contract caller (SwapCaller, as in base.fork.test.ts) on an
 * anvil fork. Run with `npm run test:fork` (needs anvil and forge; ETH_FORK_URL, default http://127.0.0.1:8545).
 */
import { ETHEREUM } from "../helpers/chains.ts";
import { forkSwapSuite } from "../helpers/fork.ts";

forkSwapSuite(ETHEREUM);
