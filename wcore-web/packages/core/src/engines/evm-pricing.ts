import type { ChainConfig } from "../types.js";
import { getStablecoinType } from "../pricing/stablecoins.js";
import {
  CoinGeckoPriceSource,
  DefiLlamaPriceSource,
  DexScreenerPriceSource,
  GeckoTerminalPriceSource,
  JupiterPriceSource,
  MemoryPricingCache,
  OnchainV3PriceSource,
  RealTPriceSource,
  ZoraCoinPriceSource,
  holdingValue,
  priceTokenCascade,
  type IntraScanCache,
  type PricingCache,
  type PricingSourceSet,
  type PricingToken,
} from "../pricing/index.js";
import type { OnchainV3Rpc } from "../pricing/sources/onchain-v3.js";
import { roundUnitPrice } from "../pricing/rounding.js";
import type { CacheStore } from "../cache/index.js";
import { rpcHealth } from "../rpc/rpc-health.js";
import { readAgreed } from "../rpc/agreed.js";
import { decodeTryAggregateResult, encodeTryAggregate, isCanonicalAnswer, MULTICALL3_ADDRESS } from "../rpc/multicall.js";
import type { EvmRpc } from "../rpc/index.js";
import { formatUnits, isListedToken, prefetchTokenLogo, resolveTokenLogoCachedOrFallback } from "../tokens/index.js";
import type { DiscoveredToken } from "../tokens/index.js";
import { type WalletAssetPrice, type EvmWalletToken, roundMoney, getNativeLogo } from "./evm-types.js";

export const sharedPriceCache = new MemoryPricingCache();
export const defaultSources: PricingSourceSet = {
  defillama: new DefiLlamaPriceSource(),
  dexscreener: new DexScreenerPriceSource(),
  geckoterminal: new GeckoTerminalPriceSource(sharedPriceCache),
  coingecko: new CoinGeckoPriceSource(),
  jupiter: new JupiterPriceSource(),
  onchainV3: new OnchainV3PriceSource(sharedPriceCache),
  realt: new RealTPriceSource(),
  zora: new ZoraCoinPriceSource(),
};

export function buildSources(priceCache: PricingCache, _chain: ChainConfig, cache?: CacheStore): PricingSourceSet {
  return {
    ...defaultSources,
    geckoterminal: new GeckoTerminalPriceSource(priceCache),
    onchainV3: new OnchainV3PriceSource(priceCache),
    realt: new RealTPriceSource(cache),
  };
}

export async function priceNative(
  chain: ChainConfig,
  balance: bigint,
  fxRate: number,
  sources: PricingSourceSet,
  cache: PricingCache,
  errors: string[],
  intraScanCache?: IntraScanCache,
  skipCache?: boolean,
): Promise<WalletAssetPrice> {
  const numericBalance = formatUnits(balance, Number(chain.CHAIN?.NATIVE_DECIMALS ?? 18));
  const token: PricingToken = {
    key: `native@${chain.key.toLowerCase()}`,
    contract: "native",
    symbol: String(chain.CHAIN?.NATIVE_SYMBOL ?? "NATIVE"),
    name: String(chain.CHAIN?.NATIVE_NAME ?? chain.CHAIN?.NATIVE_SYMBOL ?? "Native"),
    chain,
    isNative: true,
  };
  const priced = await priceTokenCascade({ token, fxRate, cache, sources, intraScanCache, skipCache, allowStaleCacheOnMiss: skipCache });
  if (priced.reason) errors.push(`native price: ${priced.reason}`);
  const valueEur = priced.priceEur == null ? null : roundMoney(numericBalance * priced.priceEur);
  return {
    symbol: token.symbol ?? "NATIVE",
    balance: numericBalance,
    priceEur: priced.priceEur == null ? null : roundUnitPrice(priced.priceEur),
    valueEur,
    logoUrl: getNativeLogo(chain),
    priceSource: priced.priceEur == null ? null : (priced.source ?? null),
    ...(priced.stale ? { priceStale: true, priceTs: priced.priceTs } : {}),
  };
}

/** How long a scan reads the pools at the same block. */
const SHARED_BLOCK_MS = 10_000;
/** Two nodes stuck at the same height would agree on an old price. */
const MAX_BLOCK_AGE_S = 300;
/** Multicall3's getCurrentBlockTimestamp(). */
const BLOCK_TIMESTAMP_CALL = { target: MULTICALL3_ADDRESS, callData: "0x0f28c97d" };
/** A public node spreads its requests over several servers, not all at the height it has just given. */
const BLOCKS_BEHIND = 3;

/** Pool reads for on-chain prices: two nodes must say the same, since the price is kept for every wallet. */
export function onchainReader(chainKey: string, endpoints: string[], rpc: Pick<EvmRpc, "call">, signal?: AbortSignal): OnchainV3Rpc {
  // A busy pool changes with every block: nodes asked for their latest one would never say the same.
  let shared: { ts: number; block: Promise<string | null> } | undefined;
  const sharedBlock = async (): Promise<string | null> => {
    const heads = (await Promise.all(endpoints.slice(0, 4).map(async (endpoint) => {
      try {
        return Number(await rpc.call<string>(endpoint, "eth_blockNumber", [], { timeoutMs: 2000, signal }));
      } catch {
        return NaN;
      }
    }))).filter((head) => Number.isSafeInteger(head) && head > 0).sort((a, b) => b - a);
    // The highest one that two nodes have reached.
    const block = heads[endpoints.length === 1 ? 0 : 1];
    return block === undefined ? null : `0x${Math.max(0, block - BLOCKS_BEHIND).toString(16)}`;
  };
  return {
    async batch(calls) {
      if (!shared || Date.now() - shared.ts > SHARED_BLOCK_MS) shared = { ts: Date.now(), block: sharedBlock() };
      const block = await shared.block;
      if (block == null) return calls.map(() => null);
      // In one call: several public nodes refuse a request that groups more than a few.
      const data = encodeTryAggregate(false, [...calls.map((c) => ({ target: c.to, callData: c.data })), BLOCK_TIMESTAMP_CALL]);
      const { value } = await readAgreed(endpoints, async (endpoint) => {
        try {
          const answer = await rpc.call<string>(endpoint, "eth_call", [{ to: MULTICALL3_ADDRESS, data }, block], { timeoutMs: 5000, signal });
          if (!isCanonicalAnswer(answer, calls.length + 1)) throw new Error("unreadable grouped answer");
          rpcHealth.recordSuccess(chainKey, endpoint);
          return decodeTryAggregateResult(answer).map((r) => (r.success ? r.returnData : null));
        } catch (error) {
          if (!signal?.aborted) rpcHealth.recordFailure(chainKey, endpoint);
          throw error;
        }
      });
      const readAt = Number(value?.at(-1) ?? 0);
      return value && Date.now() / 1000 - readAt <= MAX_BLOCK_AGE_S ? value.slice(0, -1) : calls.map(() => null);
    },
  };
}

export async function priceToken(
  chain: ChainConfig,
  known: DiscoveredToken,
  balance: number,
  fxRate: number,
  sources: PricingSourceSet,
  cache: PricingCache,
  logoCache: CacheStore | undefined,
  errors: string[],
  intraScanCache?: IntraScanCache,
  skipCache?: boolean,
  requested?: boolean,
  largestBalance = balance,
): Promise<EvmWalletToken> {
  const pricingContract = known.pricingContract ?? known.contract;
  const pricingMode = known.defi?.pricing?.mode;
  if (pricingMode === "mirror_native" || pricingMode === "mirror_underlying") {
    return {
      contract: pricingContract,
      symbol: known.symbol,
      name: known.name,
      decimals: known.decimals,
      balanceSelector: known.balanceSelector,
      balanceSelectorExtraArgs: known.balanceSelectorExtraArgs,
      defi: known.defi,
      logoUrl: known.logoUrl,
      balance,
      priceEur: null,
      valueEur: null,
    };
  }
  // Only our registry vouches for a contract. Elsewhere a symbol is what its author chose to write.
  const vetted = known.source === "registry";
  const token: PricingToken = {
    key: priceCacheKey(chain, pricingContract),
    contract: pricingContract,
    symbol: known.symbol,
    name: known.name,
    chain,
    isStable: vetted && getStablecoinType(known.symbol) !== null,
    peg: getStablecoinType(known.symbol) ?? "USD",
    // A DeFi position is read from its protocol: nobody can send one.
    vouched: requested || (vetted && known.pricingContract != null),
    listed: vetted || isListedToken(chain.key, pricingContract),
  };
  const pricing = { token, fxRate, cache, sources, allowCoinGeckoTokenFallback: vetted };
  let priced = await priceTokenCascade({ ...pricing, skipCache: skipCache || chain.key === "GNOSIS", intraScanCache });
  // A bulk price comes without the depth of its pool: measure it before a holding loses its value for that.
  if (priced.source === "gt-batch" && priced.priceEur != null && holdingValue(largestBalance, priced).priceEur == null) {
    const measured = await priceTokenCascade({ ...pricing, skipCache: true });
    if (measured.priceEur != null) priced = measured;
  }
  if (priced.reason && priced.reason !== "NO_PRICE") errors.push(`${known.symbol} price: ${priced.reason}`);
  const held = holdingValue(balance, priced);
  return {
    contract: pricingContract,
    symbol: known.symbol,
    name: known.name,
    decimals: known.decimals,
    // v0.3.x: preserve custom-selector + DeFi metadata so the API adapter can remap
    // Compound V3 collateral to display the cToken contract and apply the [Flex]/[Lock] suffix.
    balanceSelector: known.balanceSelector,
    balanceSelectorExtraArgs: known.balanceSelectorExtraArgs,
    defi: known.defi,
    logoUrl: known.logoUrl || await (async () => {
      const params = { symbol: known.symbol, chainKey: chain.key, contract: pricingContract, cache: logoCache };
      const fast = await resolveTokenLogoCachedOrFallback(params);
      // Single-flight background HTTP resolution so the next scan returns the high-quality logo
      // without ever blocking the pricing hot path.
      prefetchTokenLogo(params);
      return fast;
    })(),
    balance,
    ...held,
    priceSource: held.priceEur == null ? null : (priced.source ?? null),
    ...(priced.maxValueEur == null ? {} : { maxValueEur: priced.maxValueEur }),
    ...(priced.stale ? { priceStale: true, priceTs: priced.priceTs } : {}),
  };
}

export function priceCacheKey(chain: ChainConfig, contract: string): string {
  return `${String(chain.key).toLowerCase()}:${contract.toLowerCase()}`;
}
