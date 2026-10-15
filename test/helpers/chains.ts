import type { Address } from "viem";
import { base, mainnet } from "viem/chains";

/** `balanceSlot`: the balances mapping slot, to fund fork accounts; absent for wstETH (funded by staking ETH). */
export interface Token {
  symbol: string;
  address: Address;
  decimals: number;
  balanceSlot?: bigint;
}

export interface Pair {
  name: string;
  tokenIn: Token;
  tokenOut: Token;
  amountIn: bigint;
}

export interface TestChain {
  name: string;
  chain: typeof base | typeof mainnet;
  /** RPC to fork from: an env var, else a default. */
  forkUrl: () => string;
  pairs: Pair[];
}

const pair = (tokenIn: Token, tokenOut: Token, amountIn: bigint): Pair => ({ name: `${tokenIn.symbol}→${tokenOut.symbol}`, tokenIn, tokenOut, amountIn });

// Base: USDC and cbBTC are both FiatToken-style, balances at slot 9 (found by probing a fork).
const BASE_USDC: Token = { symbol: "USDC", address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6, balanceSlot: 9n };
const BASE_CBBTC: Token = { symbol: "cbBTC", address: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", decimals: 8, balanceSlot: 9n };

/** The first market's swaps (Morpho cbBTC/USDC): ~5k USD each way. */
export const BASE: TestChain = {
  name: "Base",
  chain: base,
  forkUrl: () => process.env.BASE_FORK_URL || "https://base-rpc.publicnode.com",
  pairs: [pair(BASE_USDC, BASE_CBBTC, 5_000n * 10n ** 6n), pair(BASE_CBBTC, BASE_USDC, 6n * 10n ** 6n)],
};

const USDC: Token = { symbol: "USDC", address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", decimals: 6, balanceSlot: 9n };
const USDT: Token = { symbol: "USDT", address: "0xdAC17F958D2ee523a2206206994597C13D831ec7", decimals: 6, balanceSlot: 2n };
const WSTETH: Token = { symbol: "wstETH", address: "0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0", decimals: 18 };

/** The wstETH/USDT market's swaps (open, close, bridge legs): ~5k USD each. */
export const ETHEREUM: TestChain = {
  name: "Ethereum",
  chain: mainnet,
  forkUrl: () => process.env.ETH_FORK_URL || "http://127.0.0.1:8545",
  pairs: [pair(USDC, WSTETH, 5_000n * 10n ** 6n), pair(USDT, WSTETH, 5_000n * 10n ** 6n), pair(WSTETH, USDT, 2n * 10n ** 18n), pair(USDT, USDC, 5_000n * 10n ** 6n)],
};

export const TEST_CHAINS = [BASE, ETHEREUM];

/** A quote request for `pair` on `c`, built for and paid to `who`. */
export const quoteRequest = (c: TestChain, pair: Pair, who: Address, slippageBps: number) => ({
  chainId: c.chain.id,
  tokenIn: pair.tokenIn.address,
  tokenOut: pair.tokenOut.address,
  amountIn: pair.amountIn,
  sender: who,
  recipient: who,
  slippageBps,
  tokenInDecimals: pair.tokenIn.decimals,
  tokenOutDecimals: pair.tokenOut.decimals,
});
