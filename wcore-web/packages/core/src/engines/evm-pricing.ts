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

const noPrice = { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null };
/** For a scan nobody waits for any more: only prices already in cache. */
export const NO_SOURCES: PricingSourceSet = { defillama: noPrice, dexscreener: noPrice, geckoterminal: noPrice, coingecko: noPrice, jupiter: noPrice, onchainV3: noPrice };

/** Pool reads for on-chain prices: two nodes must say the same, since the price is kept for every wallet. */
export function onchainReader(chainKey: string, endpoints: string[], rpc: Pick<EvmRpc, "batch">, signal?: AbortSignal): OnchainV3Rpc {
  return {
    async batch(calls) {
      const ethCalls = calls.map((c) => ({ method: "eth_call", params: [{ to: c.to, data: c.data }, "latest"] }));
      const { value } = await readAgreed(endpoints, async (endpoint) => {
        try {
          const results = await rpc.batch(endpoint, ethCalls, { timeoutMs: 5000, signal });
          rpcHealth.recordSuccess(chainKey, endpoint);
          return results.map((r) => (r && "result" in r && typeof r.result === "string") ? r.result : null);
        } catch (error) {
          if (!signal?.aborted) rpcHealth.recordFailure(chainKey, endpoint);
          throw error;
        }
      });
      return value ?? calls.map(() => null);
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
    vouched: requested || vetted || isListedToken(chain.key, pricingContract),
  };
  const priced = await priceTokenCascade({
    token,
    fxRate,
    cache,
    sources,
    allowCoinGeckoTokenFallback: vetted,
    skipCache: skipCache || chain.key === "GNOSIS",
    intraScanCache,
  });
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
