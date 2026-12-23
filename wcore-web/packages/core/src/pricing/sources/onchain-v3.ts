import type { ChainConfig } from "../../types.js";
import { MARKER_TTL_MS, NO_POOL, noPoolMarkerKey } from "../markers.js";
import type { PricingCache, PricingToken, SourcePriceLike, TokenPriceSource } from "../types.js";
import { isPositiveFinite, normalizePriceKey } from "../types.js";

export interface OnchainV3RpcCall {
  to: string;
  data: string;
}

export interface OnchainV3Rpc {
  batch(calls: OnchainV3RpcCall[]): Promise<Array<string | null>>;
}

export interface OnchainV3Factory {
  name: string;
  address: string;
  /** QuoterV2 of the same exchange, whose factory() is `address`: it says what a sale would bring back. */
  quoter: string;
}

export interface OnchainV3Spec {
  chainKey: string;
  weth: string;
  usdc: string;
  usdcDecimals: number;
  fees: number[];
  factories: OnchainV3Factory[];
  selectors: {
    getPool: string;
    slot0: string;
    liquidity: string;
    token0: string;
    decimals: string;
    balanceOf: string;
    quoteExactInputSingle: string;
  };
}

export interface OnchainV3SourceOptions {
  cache?: PricingCache;
  rpc?: OnchainV3Rpc;
  nativePriceUsd?: () => Promise<number | null> | number | null;
}

interface PoolCandidate {
  addr: string;
  fee: number;
  quote: string;
  quoteDecimals: number;
  quoteLabel: "USDC" | "WETH";
  factory: string;
  quoter: string;
}

interface PricedPool extends PoolCandidate {
  liquidity: bigint;
  priceUsd: number;
  quoteReserveUsd: number;
  /** What to sell to know if the price is real, and the least it must bring back, in units of each token. */
  saleAmount: bigint;
  minReceived: number;
}

const SELECTORS = {
  getPool: "0x1698ee82",
  slot0: "0x3850c7bd",
  liquidity: "0x1a686502",
  token0: "0x0dfe1681",
  decimals: "0x313ce567",
  balanceOf: "0x70a08231",
  quoteExactInputSingle: "0xc6a5026a",
} as const;

// Same parsing rules as envInt in geckoterminal.ts (kept local to avoid coupling).
function envInt(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}
// Minimum quote-token reserve ($) of a pool before its slot0 price is trusted: what it holds, and what its
// liquidity stands for at that price. One alone is not enough: a pool bought empty still held 3,526 USDC on
// Base, with no liquidity left at its price, 3.4e50 $ (2026-12-22).
const ONCHAIN_V3_MIN_QUOTE_RESERVE_USD = envInt("ONCHAIN_V3_MIN_QUOTE_RESERVE_USD", 50);
// Neither says how far that liquidity goes: a range a few ticks wide looks deep and buys almost nothing. So the
// exchange is asked what a sale of that same amount would bring back: at least this share of its value, fee
// (1 % at most) included. On Base a pool passed the reserve floor, bought nothing, and its price was 95 % off.
const MIN_SALE_SHARE = 0.9;

const SPEC_DEFAULTS = { usdcDecimals: 6, fees: [500, 3000, 10000] };

// Only factories that answer getPool(address,address,uint24). Aerodrome Slipstream (Base) and Trader Joe
// (Avalanche) do not have this function: they were asked for every token and could never answer.
const ONCHAIN_V3_SPECS: Record<string, Omit<OnchainV3Spec, "selectors" | keyof typeof SPEC_DEFAULTS> & Partial<typeof SPEC_DEFAULTS>> = {
  "8453": {
    chainKey: "base",
    weth: "0x4200000000000000000000000000000000000006",
    usdc: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    factories: [{ name: "uniswap-v3", address: "0x33128a8fc17869897dce68ed026d694621f6fdfd", quoter: "0x3d4e44eb1374240ce5f1b871ab261cd16335b76a" }],
  },
  "1": {
    chainKey: "ethereum",
    weth: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
    usdc: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
    factories: [{ name: "uniswap-v3", address: "0x1f98431c8ad98523631ae4a59f267346ea31f984", quoter: "0x61ffe014ba17989e743c5f6cb21bf9697530b21e" }],
  },
  "42161": {
    chainKey: "arbitrum",
    weth: "0x82af49447d8a07e3bd95bd0d56f35241523fbab1",
    usdc: "0xaf88d065e77c8cc2239327c5edb3a432268e5831",
    factories: [{ name: "uniswap-v3", address: "0x1f98431c8ad98523631ae4a59f267346ea31f984", quoter: "0x61ffe014ba17989e743c5f6cb21bf9697530b21e" }],
  },
  "10": {
    chainKey: "optimism",
    weth: "0x4200000000000000000000000000000000000006",
    usdc: "0x0b2c639c533813f4aa9d7837caf62653d097ff85",
    factories: [{ name: "uniswap-v3", address: "0x1f98431c8ad98523631ae4a59f267346ea31f984", quoter: "0x61ffe014ba17989e743c5f6cb21bf9697530b21e" }],
  },
  "137": {
    chainKey: "polygon",
    weth: "0x7ceb23fd6bc0add59e62ac25578270cff1b9f619",
    usdc: "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359",
    factories: [{ name: "uniswap-v3", address: "0x1f98431c8ad98523631ae4a59f267346ea31f984", quoter: "0x61ffe014ba17989e743c5f6cb21bf9697530b21e" }],
  },
  "56": {
    chainKey: "bsc",
    weth: "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c",
    usdc: "0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d",
    usdcDecimals: 18,
    fees: [500, 2500, 10000],
    factories: [{ name: "pancakeswap-v3", address: "0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865", quoter: "0xb048bbc1ee6b733fffcfb9e9cef7375518e25997" }],
  },
};

export function onchainV3SpecForChain(chain: ChainConfig): OnchainV3Spec | null {
  const id = String(chain.CHAIN?.CHAIN_ID ?? "").toLowerCase();
  const gtNetwork = String(chain.CHAIN?.GT_NETWORK ?? chain.CHAIN?.DEX_SLUG ?? "").toLowerCase();
  const spec = ONCHAIN_V3_SPECS[id] ?? (gtNetwork === "base" ? ONCHAIN_V3_SPECS["8453"] : undefined);
  if (!spec) return null;
  return { ...SPEC_DEFAULTS, ...spec, selectors: SELECTORS };
}

export function sqrtRatioX96ToPrice(
  sqrtPriceX96: bigint,
  tokenDecimals: number,
  quoteDecimals: number,
  tokenIsToken0: boolean,
): number | null {
  const ratio = Number(sqrtPriceX96) / 2 ** 96;
  if (!Number.isFinite(ratio) || ratio <= 0) return null;
  const rawPrice = tokenIsToken0 ? ratio * ratio : 1 / (ratio * ratio);
  const price = rawPrice * 10 ** (tokenDecimals - quoteDecimals);
  return isPositiveFinite(price) ? price : null;
}

export function encodeSqrtPriceX96ForPrice(
  price: number,
  tokenDecimals: number,
  quoteDecimals: number,
  tokenIsToken0: boolean,
): bigint {
  const rawPrice = price / 10 ** (tokenDecimals - quoteDecimals);
  const sqrt = Math.sqrt(tokenIsToken0 ? rawPrice : 1 / rawPrice);
  return BigInt(Math.round(sqrt * 2 ** 96));
}

export class OnchainV3PriceSource implements TokenPriceSource {
  private readonly cache?: PricingCache;
  private readonly rpc?: OnchainV3Rpc;
  private readonly nativePriceUsd?: OnchainV3SourceOptions["nativePriceUsd"];

  constructor(optionsOrCache?: OnchainV3SourceOptions | PricingCache) {
    if (optionsOrCache && "getPrice" in optionsOrCache) {
      this.cache = optionsOrCache;
    } else {
      this.cache = optionsOrCache?.cache;
      this.rpc = optionsOrCache?.rpc;
      this.nativePriceUsd = optionsOrCache?.nativePriceUsd;
    }
  }

  async getTokenPriceUsd(token: PricingToken): Promise<SourcePriceLike> {
    const contract = normalizeEvmAddress(token.contract ?? token.key);
    if (!contract) return null;
    const spec = onchainV3SpecForChain(token.chain);
    if (!spec) return null;

    if (!this.rpc) return null;

    // Pools seldom appear: once every factory has answered "none", they are left alone for a while.
    const marker = noPoolMarkerKey(token, this.nativePriceUsd ? "usdc+weth" : "usdc");
    if ((await this.cache?.getMarker(marker)) === NO_POOL) return null;

    const pools: PoolCandidate[] = [];
    let allAnswered = true;
    for (const factory of spec.factories) {
      const found = await this.findPools(contract, spec, factory);
      pools.push(...found.pools);
      allAnswered &&= found.answered;
    }
    if (!pools.length) {
      if (allAnswered) await this.cache?.setMarker(marker, NO_POOL, MARKER_TTL_MS);
      return null;
    }

    const funded = (await this.pricePools(contract, spec, pools))
      .filter((pool) => pool.quoteReserveUsd >= ONCHAIN_V3_MIN_QUOTE_RESERVE_USD)
      .sort((a, b) => Number(b.liquidity) - Number(a.liquidity));
    const best = await this.firstThatSells(contract, spec, funded);
    if (!best) return null;
    return {
      priceUsd: best.priceUsd,
      source: "onchain-v3",
      reason: `${best.factory}:${best.quoteLabel}:${best.fee}`,
      depthUsd: best.quoteReserveUsd,
    };
  }

  /** `answered` is false when a call got no answer: a pool may then have been missed. */
  private async findPools(contract: string, spec: OnchainV3Spec, factory: OnchainV3Factory): Promise<{ pools: PoolCandidate[]; answered: boolean }> {
    if (!this.rpc) return { pools: [], answered: false };
    const quotes = [
      { quote: spec.usdc, quoteDecimals: spec.usdcDecimals, quoteLabel: "USDC" as const },
      // A WETH pool only gives a price through the native one.
      ...(this.nativePriceUsd ? [{ quote: spec.weth, quoteDecimals: 18, quoteLabel: "WETH" as const }] : []),
    ];
    const lookup: Array<Omit<PoolCandidate, "addr">> = [];
    const calls: OnchainV3RpcCall[] = [];
    for (const quote of quotes) {
      for (const fee of spec.fees) {
        calls.push({
          to: factory.address,
          data: `${spec.selectors.getPool}${padAddress(contract)}${padAddress(quote.quote)}${padUint(fee)}`,
        });
        lookup.push({ fee, quote: quote.quote, quoteDecimals: quote.quoteDecimals, quoteLabel: quote.quoteLabel, factory: factory.name, quoter: factory.quoter });
      }
    }
    const rows = await this.rpc.batch(calls);
    const pools: PoolCandidate[] = [];
    for (let i = 0; i < rows.length; i++) {
      const pool = normalizeEvmAddress(wordToAddress(rows[i]));
      const meta = lookup[i];
      if (!pool || !meta || /^0x0{40}$/.test(pool)) continue;
      pools.push({ ...meta, addr: pool });
    }
    return { pools, answered: calls.every((_, i) => hexWord(rows[i]) != null) };
  }

  /** Leaves out the pools that something is missing for. */
  private async pricePools(contract: string, spec: OnchainV3Spec, pools: PoolCandidate[]): Promise<PricedPool[]> {
    if (!this.rpc) return [];
    const detailCalls: OnchainV3RpcCall[] = [];
    for (const pool of pools) {
      detailCalls.push({ to: pool.addr, data: spec.selectors.slot0 });
      detailCalls.push({ to: pool.addr, data: spec.selectors.liquidity });
      detailCalls.push({ to: pool.addr, data: spec.selectors.token0 });
      // Quote-token balance held by the pool, for the USD reserve floor.
      detailCalls.push({ to: pool.quote, data: `${spec.selectors.balanceOf}${padAddress(pool.addr)}` });
    }
    const detailRows = await this.rpc.batch(detailCalls);
    const decimals = await this.getTokenDecimals(contract, spec);
    if (decimals == null) return [];
    const nativeUsd = this.nativePriceUsd ? await this.nativePriceUsd() : null;

    return pools.flatMap((pool, index) => {
      const slot0 = hexWordToBigInt(detailRows[index * 4]);
      const liquidity = hexWordToBigInt(detailRows[index * 4 + 1]);
      const token0 = normalizeEvmAddress(wordToAddress(detailRows[index * 4 + 2]));
      const quoteBalance = hexWordToBigInt(detailRows[index * 4 + 3]);
      const quoteUsd = pool.quoteLabel === "WETH" ? nativeUsd : 1;
      if (slot0 == null || liquidity == null || !token0 || quoteBalance == null || !isPositiveFinite(quoteUsd)) return [];
      const priceQuote = sqrtRatioX96ToPrice(slot0, decimals, pool.quoteDecimals, token0 === contract);
      if (!isPositiveFinite(priceQuote)) return [];
      const priceUsd = priceQuote * quoteUsd;
      const sqrtRatio = Number(slot0) / 2 ** 96;
      const activeQuote = token0 === contract ? Number(liquidity) * sqrtRatio : Number(liquidity) / sqrtRatio;
      // At least one unit: a token without decimals can be worth more than the floor.
      const sold = Math.ceil((ONCHAIN_V3_MIN_QUOTE_RESERVE_USD / priceUsd) * 10 ** decimals);
      if (!(sold < 2 ** 255)) return [];
      return [{
        ...pool,
        liquidity,
        priceUsd,
        quoteReserveUsd: (Math.min(Number(quoteBalance), activeQuote) / 10 ** pool.quoteDecimals) * quoteUsd,
        saleAmount: BigInt(sold),
        minReceived: (sold / 10 ** decimals) * priceQuote * 10 ** pool.quoteDecimals * MIN_SALE_SHARE,
      }];
    });
  }

  /** The first pool where the sale brings back what its price promises. No answer counts as a refusal. */
  private async firstThatSells(contract: string, spec: OnchainV3Spec, pools: PricedPool[]): Promise<PricedPool | undefined> {
    if (!this.rpc || !pools.length) return undefined;
    const rows = await this.rpc.batch(pools.map((pool) => ({
      to: pool.quoter,
      // (tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96), no price limit
      data: `${spec.selectors.quoteExactInputSingle}${padAddress(contract)}${padAddress(pool.quote)}${padUint(pool.saleAmount)}${padUint(pool.fee)}${padUint(0)}`,
    })));
    return pools.find((pool, i) => Number(hexWordToBigInt(rows[i]) ?? 0n) >= pool.minReceived);
  }

  private async getTokenDecimals(contract: string, spec: OnchainV3Spec): Promise<number | null> {
    if (!this.rpc) return null;
    const rows = await this.rpc.batch([{ to: contract, data: spec.selectors.decimals }]);
    const value = hexWordToBigInt(rows[0]);
    if (value == null || value < 0n || value > 36n) return null;
    return Number(value);
  }
}

function normalizeEvmAddress(value: unknown): string | null {
  const s = normalizePriceKey(String(value ?? ""));
  return /^0x[0-9a-f]{40}$/.test(s) ? s : null;
}

function padAddress(address: string): string {
  return normalizePriceKey(address).replace(/^0x/, "").padStart(64, "0");
}

function padUint(value: number | bigint): string {
  return BigInt(value).toString(16).padStart(64, "0");
}

function wordToAddress(value: string | null | undefined): string | null {
  const word = hexWord(value);
  if (!word) return null;
  return `0x${word.slice(24)}`;
}

function hexWordToBigInt(value: string | null | undefined): bigint | null {
  const word = hexWord(value);
  if (!word) return null;
  return BigInt(`0x${word}`);
}

/** First word of an answer, null when there is none: a call that failed must not read as zero. */
function hexWord(value: string | null | undefined): string | null {
  const clean = String(value ?? "").replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{64,}$/.test(clean)) return null;
  return clean.slice(0, 64);
}
