import type { ChainConfig } from "../types.js";
import { NEED_TRY3, MARKER_TTL_MS, gtMarkerKey } from "./markers.js";
import { roundUnitPrice } from "./rounding.js";
import { getTokenStablecoinType, sanitizeStableEur } from "./stablecoins.js";
import type {
  PriceSource,
  PriceTokenCascadeOptions,
  PricingResult,
  PricingSourceSet,
  PricingToken,
  SourcePrice,
  SourcePriceLike,
} from "./types.js";
import { isPositiveFinite, normalizePriceKey } from "./types.js";

const DEFAULT_PRICE_STALE_MS = 60 * 60 * 1000;
// STALE_IS_NOT_FRESH: hard upper bound for serving a cached price after every live
// source failed, independent of the backing store TTL (MemoryPricingCache has none).
const MAX_STALE_FALLBACK_MS = 6 * 60 * 60 * 1000;
// Anyone can open a pool and choose its price: a holding is only worth what the pool could pay, with some
// margin. A depth nobody measured counts as the least the sources ask of a pool.
const MAX_VALUE_PER_DEPTH = 10;
const MIN_POOL_DEPTH_USD = 50;
// Our own list holds real tokens with thin pools, and others nobody trades, whose pool anyone could set.
const MIN_LISTED_DEPTH_USD = 1_000;
let _setPriceLogged = false;
const _symbolOnlyLogged = new Set<string>();

// Global contract -> DefiLlama alias map. Used when a chain's LLAMA_CONTRACT_MAP
// (auto-generated from chain configs) does not cover a known token variant
// (e.g. liquid-staking wrappers like rSTONE/lSTONE on Scroll that share the
// underlying STONE price 1:1). Keys are case-insensitive (normalized at lookup).
const TOKEN_LLAMA_ALIASES: Record<string, string> = {
  "scroll:0xad3d07d431b85b525d81372802504fa18dbd554c": "coingecko:stakestone-ether", // rSTONE (StakeStone Ether)
  "scroll:0xe5c40a3331d4fb9a26f5e48b494813d977ec0a8e": "coingecko:stakestone-ether", // lSTONE (LayerBank STONE)
  "worldchain:0xb1e80387ebe53ff75a89736097d34dc8d9e9045b": "coingecko:re7-usdc", // Re7USDC (Re7 USDC, yield-bearing)
  // Same CYBER as on Ethereum, BNB Chain and Optimism, but DefiLlama has no price for these two contracts.
  "cyber:0x14778860e937f509e651192a90589de711fb88a9": "coingecko:cyberconnect",
  "base:0x14778860e937f509e651192a90589de711fb88a9": "coingecko:cyberconnect",
  // Official contracts no price source lists (2026-12-23). A symbol proves nothing: each line has its own proof.
  "ton:0:b113a994b5024a16719f69139328eb759596c38a25f59028b146fecdc3621dfe": "coingecko:tether", // USDT issued on TON (tonapi whitelist)
  "unichain:0x4fb428cc179224a4e47819639e1782ac10911ab7": "coingecko:ethereum", // S*ETH: share of Stargate's ETH pool, one for one (Stargate's own list; total supply = pool deposits)
  "lisk:0x05d032ac25d322df992303dca074ee7392c117b9": "coingecko:tether", // Superchain token list
  "lens:0x88f08e304ec4f90d644cec3fb69b8ad414acf884": "coingecko:usd-coin", // only minter: the bridge that holds Ethereum USDC
  "gnosis:0x44fa8e6f47987339850636f88629646662444217": "coingecko:dai", // Omnibridge: nativeTokenAddress = Ethereum DAI
  // wstBTC of Bido, counted as one BTC: the choice of the registry (LLAMA_ID_MAP), tied here to the real contract.
  // Measured on 2026-12-23: 1.36 stBTC each, and as much BTC in the contract as stBTC. No source follows this rate:
  // one BTC would be too much if it fell below 1, or if the contract no longer held that BTC.
  "geb:0x2967e7bb9daa5711ac332caf874bd47ef99b3820": "coingecko:bitcoin",
  // Wrapped native coins: total supply = native balance of the contract.
  "zetachain:0x5f0b1a82749cb4e2278ec87f8bf6b618dc71a8bf": "coingecko:zetachain",
  "dbk_chain:0x4200000000000000000000000000000000000006": "coingecko:ethereum",
  "metal_l2:0x4200000000000000000000000000000000000006": "coingecko:ethereum",
  "manta_pacific:0x4200000000000000000000000000000000000006": "coingecko:ethereum",
};

/** The same sources, which answer nothing more once the caller has left: even a search already begun stops at its next step. */
export function sourcesUntil(sources: PricingSourceSet, signal?: AbortSignal): PricingSourceSet {
  if (!signal) return sources;
  const until = <S extends object>(source: S): S => new Proxy(source, {
    get(target, name) {
      const member: unknown = Reflect.get(target, name);
      return typeof member === "function" ? (...args: unknown[]) => (signal.aborted ? Promise.resolve(null) : member.apply(target, args) as unknown) : member;
    },
  });
  return Object.fromEntries(Object.entries(sources).map(([name, source]) => [name, source && until(source as object)])) as unknown as PricingSourceSet;
}

/** Price and value of a holding, both null when its price comes from a pool that could never pay that much. */
export function holdingValue(balance: number, priced: { priceEur: number | null; maxValueEur?: unknown }): { priceEur: number | null; valueEur: number | null } {
  if (priced.priceEur == null) return { priceEur: null, valueEur: null };
  const value = balance * priced.priceEur;
  if (typeof priced.maxValueEur === "number" && value > priced.maxValueEur) return { priceEur: null, valueEur: null };
  return { priceEur: roundUnitPrice(priced.priceEur), valueEur: Math.round(value * 100) / 100 };
}

function maxValue({ token, fxRate }: PriceTokenCascadeOptions, source: string | undefined, depthUsd: number | undefined): { maxValueEur?: number } {
  if (token.vouched || (source && !isUntrustedStalePoolSource(source))) return {};
  return { maxValueEur: MAX_VALUE_PER_DEPTH * Math.max(depthUsd ?? 0, token.listed ? MIN_LISTED_DEPTH_USD : MIN_POOL_DEPTH_USD) * fxRate };
}

export async function priceTokenCascade(options: PriceTokenCascadeOptions): Promise<PricingResult> {
  const key = normalizePriceKey(options.token.key);

  // Intra-scan cache: deduplicate price lookups across concurrent workers
  if (options.intraScanCache) {
    // The limit of value depends on how the token is held, not only on its contract.
    const heldKey = `${key}|${options.token.vouched ? "vouched" : options.token.listed ? "listed" : ""}`;
    const cached = options.intraScanCache.get(heldKey);
    if (cached) return cached;
    const promise = priceTokenCascadeInner(options);
    options.intraScanCache.set(heldKey, promise);
    return promise;
  }

  return priceTokenCascadeInner(options);
}

async function priceTokenCascadeInner(options: PriceTokenCascadeOptions): Promise<PricingResult> {
  const nowMs = options.nowMs ?? Date.now();
  const key = normalizePriceKey(options.token.key);
  const trail: PricingResult["trail"] = [];

  if (!isPositiveFinite(options.fxRate)) {
    return result(key, null, null, null, "BAD_FX", trail);
  }

  const stableType = getTokenStablecoinType(options.token);
  if (stableType === "EUR") return result(key, 1, 1 / options.fxRate, "stablecoin-eur", null, trail);
  if (stableType === "USD") return result(key, options.fxRate, 1, "stablecoin-usd", null, trail);

  const token = options.token;

  // RealT short-circuit: known RealT tokens must be priced by the RealT registry only.
  // DEX/GT pools for these tokens are illiquid and yield wildly wrong prices, so we
  // also bypass the main price cache (which may have been poisoned by a previous DEX hit).
  if (options.sources.realt) {
    if (await options.sources.realt.isKnownRealTContract(token)) {
      const realT = await trySource("realt", trail, () => options.sources.realt!.getTokenPriceUsd(token));
      const realTResult = commitSourcePrice(options, key, realT, trail, nowMs, null);
      if (realTResult) return realTResult;
      return result(key, null, null, null, "REALT_PRICE_UNAVAILABLE", trail);
    }
  }

  const isNative = token.isNative || key === "native" || key.startsWith("native@");
  // A token price from CoinGecko was found by symbol: once cached, it is no better than the symbol.
  const readCache = async () => {
    const price = await options.cache.getPrice(key);
    return price?.source === "coingecko" && !isNative && !options.allowCoinGeckoTokenFallback ? null : price;
  };
  const cached = options.skipCache ? null : await readCache();
  const staleMs = options.priceStaleMs ?? DEFAULT_PRICE_STALE_MS;
  const mappedLlamaId = getContractLlamaId(token);
  if (cached && nowMs - cached.ts >= 0 && nowMs - cached.ts < staleMs) {
    // GeckoTerminal may price a token from a pool nobody trades: a token whose identity is known
    // asks for its real price first, and keeps the cached one when that price is unavailable.
    if (mappedLlamaId && (cached.source === "gt-batch" || cached.source === "gt")) {
      const mapped = await trySource("llama-map", trail, () => options.sources.defillama.getTokenPriceUsd(token, mappedLlamaId));
      const mappedResult = commitSourcePrice(options, key, mapped, trail, nowMs, cached.priceEur);
      if (mappedResult?.priceEur) return mappedResult;
    }
    if (cached.symbol || cached.name || isBulkPriceSource(cached.source)) {
      trail.push({ source: "cache", status: "hit" });
      return {
        ...result(
          key,
          cached.priceEur,
          cached.priceEur / options.fxRate,
          cached.source ?? "cache",
          null,
          trail,
          undefined,
          cached.symbol,
          cached.name,
        ),
        ...maxValue(options, cached.source, cached.depthUsd),
      };
    }
    // Fresh price without identity from a per-token source: fall through once
    // so market sources can enrich symbol/name and rewrite the cache entry.
    trail.push({ source: "cache", status: "hit", reason: "missing_identity" });
  }
  const staleFallback = options.skipCache && options.allowStaleCacheOnMiss
    ? await readCache()
    : cached;
  // Capture once: the only consumer (commitSourcePrice → sanitizeStableEur) needs the previous EUR price
  // for stable sanity checks. Reading it on every cascade step would mean N Redis GETs per token.
  const previousPriceEur = staleFallback?.priceEur ?? null;

  if (isNative) {
    return priceNative(options, key, trail, previousPriceEur, staleFallback?.ts ?? null);
  }

  if (mappedLlamaId) {
    const mapped = await trySource("llama-map", trail, () => options.sources.defillama.getTokenPriceUsd(token, mappedLlamaId));
    const mappedResult = commitSourcePrice(options, key, mapped, trail, nowMs, previousPriceEur);
    if (mappedResult) return mappedResult;
  }

  const [dex, llamaCoins] = await Promise.all([
    trySource("dex", trail, () => options.sources.dexscreener.getTokenPriceUsd(token)),
    trySource("llama-coins", trail, () => options.sources.defillama.getTokenPriceUsd(token)),
  ]);
  // A sure price has no limit of value: a thin pool must not take one away from a token of our own list.
  const sureFirst = token.listed && llamaCoins?.source === "llama-coins";
  for (const price of sureFirst ? [llamaCoins, dex] : [dex, llamaCoins]) {
    const committed = commitSourcePrice(options, key, price, trail, nowMs, previousPriceEur);
    if (committed) return committed;
  }

  const gt = await trySource("gt", trail, () => options.sources.geckoterminal.getTokenPriceUsd(token));
  if (gt?.marker === NEED_TRY3) {
    await options.cache.setMarker(gtMarkerKey(token), NEED_TRY3, MARKER_TTL_MS);
  }
  const gtResult = commitSourcePrice(options, key, gt, trail, nowMs, previousPriceEur);
  if (gtResult) return gtResult;

  if (token.chain.vm === "SVM") {
    const jupiter = await trySource("jupiter", trail, () => options.sources.jupiter.getTokenPriceUsd(token));
    const jupiterResult = commitSourcePrice(options, key, jupiter, trail, nowMs, previousPriceEur);
    if (jupiterResult) return jupiterResult;
  }

  // GeckoTerminal knows this token's pools and refuses them: reading one of them again proves nothing.
  const refusedPools = gt?.reason === "gt_untraded_price";

  // On-chain V3 before CoinGecko — on-chain pool prices are more reliable
  // than CG fallback for long-tail tokens with stale/incorrect CG data.
  const onchain = refusedPools ? null : await trySource("onchain-v3", trail, () => options.sources.onchainV3.getTokenPriceUsd(token));
  const onchainResult = commitSourcePrice(options, key, onchain, trail, nowMs, previousPriceEur);
  if (onchainResult) return onchainResult;

  if (options.sources.zora && !refusedPools) {
    const zora = await trySource("zora", trail, () => options.sources.zora!.getTokenPriceUsd(token));
    const zoraResult = commitSourcePrice(options, key, zora, trail, nowMs, previousPriceEur);
    if (zoraResult) return zoraResult;
  }

  // CoinGecko as last-resort fallback (only when explicitly allowed)
  const symbolLlamaId = getSymbolLlamaId(token.symbol, token.chain);
  if (options.allowCoinGeckoTokenFallback) {
    const geckoId = symbolLlamaId?.replace(/^coingecko:/, "");
    const coingecko = await trySource("coingecko", trail, () => options.sources.coingecko.getTokenPriceUsd(token, geckoId));
    const coingeckoResult = commitSourcePrice(options, key, coingecko, trail, nowMs, previousPriceEur);
    if (coingeckoResult) return coingeckoResult;
  } else if (symbolLlamaId) {
    // Nearly always an impostor. Logged once, so that a real contract missing from our lists can be added.
    trail.push({ source: "coingecko", status: "skipped", reason: "symbol_only" });
    const label = `${token.chain.key} ${String(token.symbol).toUpperCase()}`;
    if (!_symbolOnlyLogged.has(label)) {
      _symbolOnlyLogged.add(label);
      console.warn(`[pricing] ${label}: no price by contract, not priced by its symbol`);
    }
  }

  // Fallback to stale cache if all live sources failed (rate limiting during massive scans)
  if ((!options.skipCache || options.allowStaleCacheOnMiss) && previousPriceEur != null && staleFallback) {
    // Refuse stale AMM-pool prices (dex/gt/onchain/jupiter/zora) on EVERY path, not only
    // under forceRefresh: dust pools fabricate prices (sbFUSE, BONSAI, RBF) and a live
    // source that now rejects the pool must not be overridden by its own old answer.
    // An entry without a source is not provably trusted either.
    if (!staleFallback.source || isUntrustedStalePoolSource(staleFallback.source)) {
      trail.push({ source: "cache-stale", status: "skipped", reason: "untrusted_amm_stale" });
      return result(key, null, null, null, "NO_PRICE", trail, gt?.marker);
    }
    const staleAgeMs = nowMs - staleFallback.ts;
    if (!(staleAgeMs >= 0 && staleAgeMs < MAX_STALE_FALLBACK_MS)) {
      trail.push({ source: "cache-stale", status: "skipped", reason: "stale_too_old" });
      return result(key, null, null, null, "NO_PRICE", trail, gt?.marker);
    }
    trail.push({ source: "cache-stale", status: "hit", reason: `origin=${staleFallback.source}` });
    return {
      ...result(
        key,
        previousPriceEur,
        previousPriceEur / options.fxRate,
        "cache-stale",
        null,
        trail,
        undefined,
        staleFallback.symbol,
        staleFallback.name,
      ),
      stale: true,
      priceTs: staleFallback.ts,
    };
  }

  return result(key, null, null, null, "NO_PRICE", trail, gt?.marker);
}

async function priceNative(
  options: PriceTokenCascadeOptions,
  key: string,
  trail: PricingResult["trail"],
  previousPriceEur: number | null,
  previousTs: number | null,
): Promise<PricingResult> {
  const llamaId = stringField(options.token.chain.CHAIN?.NATIVE_LLAMA_ID) ?? getSymbolLlamaId(options.token.symbol ?? options.token.chain.CHAIN?.NATIVE_SYMBOL, options.token.chain);
  const llama = await trySource("llama-native", trail, () => options.sources.defillama.getNativePriceUsd(options.token, llamaId ?? undefined));
  const llamaResult = commitSourcePrice(options, key, llama, trail, options.nowMs ?? Date.now(), previousPriceEur);
  if (llamaResult) return llamaResult;

  const geckoId = stringField(options.token.chain.CHAIN?.NATIVE_GECKO_ID);
  const cg = await trySource("coingecko", trail, () => options.sources.coingecko.getNativePriceUsd(options.token, geckoId ?? undefined));
  const cgResult = commitSourcePrice(options, key, cg, trail, options.nowMs ?? Date.now(), previousPriceEur);
  if (cgResult) return cgResult;

  // Fallback to stale cache if all live sources failed (rate limiting during massive scans)
  if ((!options.skipCache || options.allowStaleCacheOnMiss) && previousPriceEur != null && previousTs != null) {
    const nativeAgeMs = (options.nowMs ?? Date.now()) - previousTs;
    if (nativeAgeMs >= 0 && nativeAgeMs < MAX_STALE_FALLBACK_MS) {
      trail.push({ source: "cache-stale", status: "hit" });
      return { ...result(key, previousPriceEur, previousPriceEur / options.fxRate, "cache-stale", null, trail), stale: true, priceTs: previousTs };
    }
    trail.push({ source: "cache-stale", status: "skipped", reason: "stale_too_old" });
  }

  return result(key, null, null, null, "NO_PRICE", trail);
}

async function trySource(
  source: PriceSource,
  trail: PricingResult["trail"],
  fn: () => Promise<SourcePriceLike>,
): Promise<SourcePrice | null> {
  try {
    const raw = await fn();
    const normalized = normalizeSourcePrice(raw, source);
    trail.push({
      source,
      status: normalized && isPositiveFinite(normalized.priceUsd) ? "hit" : "miss",
      reason: normalized?.reason,
      marker: normalized?.marker,
    });
    return normalized;
  } catch (error) {
    trail.push({ source, status: "error", reason: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

function commitSourcePrice(
  options: PriceTokenCascadeOptions,
  key: string,
  source: SourcePrice | null,
  _trail: PricingResult["trail"],
  nowMs: number,
  previousPriceEur: number | null,
): PricingResult | null {
  if (!source || !isPositiveFinite(source.priceUsd)) return null;
  const rawPriceEur = source.priceUsd * options.fxRate;
  const priceEur = sanitizeStableEur(rawPriceEur, options.token, previousPriceEur);
  if (!isPositiveFinite(priceEur)) return result(key, null, source.priceUsd, source.source, "STABLE_SANITY_REJECTED", _trail);
  // Best-effort cache write: awaiting blocks the cascade return, but we log failures
  // so silent Redis outages don't go undetected.
  Promise.resolve(options.cache.setPrice(key, {
    priceEur,
    ts: nowMs,
    source: source.source,
    ...(source.symbol ? { symbol: source.symbol } : {}),
    ...(source.name ? { name: source.name } : {}),
    ...(source.depthUsd == null ? {} : { depthUsd: source.depthUsd }),
  })).catch((e) => {
    if (!_setPriceLogged) { _setPriceLogged = true; console.error("[cascade] cache.setPrice failed:", e?.message ?? e); }
  });
  return {
    ...result(key, priceEur, source.priceUsd, source.source, null, _trail, source.marker, source.symbol, source.name),
    ...maxValue(options, source.source, source.depthUsd),
  };
}

function normalizeSourcePrice(raw: SourcePriceLike, fallbackSource: PriceSource): SourcePrice | null {
  if (typeof raw === "number") return isPositiveFinite(raw) ? { priceUsd: raw, source: fallbackSource } : null;
  if (!raw) return null;
  return {
    ...raw,
    source: raw.source || fallbackSource,
    priceUsd: isPositiveFinite(raw.priceUsd) ? raw.priceUsd : null,
  };
}

function result(
  key: string,
  priceEur: number | null,
  priceUsd: number | null,
  source: PriceSource | string | null,
  reason: string | null,
  trail: PricingResult["trail"],
  marker?: PricingResult["marker"],
  symbol?: string,
  name?: string,
): PricingResult {
  return {
    key,
    priceEur,
    priceUsd,
    source,
    reason,
    trail,
    ...(marker ? { marker } : {}),
    ...(symbol ? { symbol } : {}),
    ...(name ? { name } : {}),
  };
}

function getContractLlamaId(token: PricingToken): string | null {
  const map = token.chain.LLAMA_CONTRACT_MAP;
  if (map) {
    const contract = normalizePriceKey(token.contract ?? token.key);
    const direct = stringField(map[contract]) ?? stringField(map[token.contract ?? token.key]);
    if (direct) return direct;
  }
  const aliasKey = `${String(token.chain.key).toLowerCase()}:${normalizePriceKey(token.contract ?? token.key)}`;
  return stringField(TOKEN_LLAMA_ALIASES[aliasKey]);
}

function getSymbolLlamaId(symbol: unknown, chain: ChainConfig): string | null {
  const sym = String(symbol || "");
  if (!sym) return null;
  // Own entries only: a token may be called "constructor", which every object inherits.
  const chainMap = new Map(Object.entries(chain.LLAMA_ID_MAP ?? {}));
  return chainMap.get(sym) ?? chainMap.get(sym.toUpperCase()) ?? null;
}

function stringField(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

const UNTRUSTED_STALE_POOL_SOURCES = new Set([
  "dex",
  "dex-batch",
  "gt",
  "gt-batch",
  "gt-l1",
  "onchain-v3",
  "onchain-v3-l1",
  "jupiter",
  "zora",
  "llama-pool",
]);

const BULK_PRICE_SOURCES = new Set(["gt-batch", "llama-batch", "dex-batch", "llama-map"]);

/** Bulk pre-fetch prices are trustworthy enough to serve even without identity. */
function isBulkPriceSource(source: string | undefined): boolean {
  return !!source && BULK_PRICE_SOURCES.has(String(source).toLowerCase());
}

/** AMM/aggregator pool prices can be fabricated by dust liquidity; never trust them as a stale fallback. */
function isUntrustedStalePoolSource(source: string): boolean {
  const s = String(source || "").toLowerCase();
  return UNTRUSTED_STALE_POOL_SOURCES.has(s);
}
