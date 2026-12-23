import type { CacheStore } from "../../cache/types.js";
import type { PricingToken, RealTSource, SourcePriceLike } from "../types.js";
import { isPositiveFinite } from "../types.js";

const REGISTRY_REDIS_KEY = "realt:registry:v2";
const REGISTRY_TTL_MS = 6 * 60 * 60 * 1000;
// Defense-in-depth: hard Redis expiry so a polluted/stale registry cannot
// persist forever. Logical staleness (6h) + stale-serve fallback still apply;
// this only caps how long a never-refreshed snapshot can survive.
const REGISTRY_REDIS_SAFETY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PRODUCT_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 15_000;
// 2026-11-25 : api.realtoken.community repondait 522 apres ~20 s. Sans registre en cache, chaque vague
// de jetons relancait un chargement (une instance par scan, et la pause n'etait posee qu'avec un
// registre) : un scan GNOSIS a passe 60 s dans les prix puis 77 s dans leur reparation. D'ou une pause
// apres un echec, partagee entre les instances par le cache (Redis en production).
// 2026-12-22 : la pause ne suffit pas, le classeur relit GNOSIS toutes les 30 a 40 min et presque chaque
// lecture attendait encore 15 s. Quand le dernier appel a echoue, ou qu'un registre perime peut servir,
// une lecture n'attend donc que REGISTRY_WAIT_MS ; le chargement continue en fond et sert aux lectures
// suivantes. Sinon elle attend la reponse : sans registre, un jeton RealT au symbole inhabituel serait
// pris pour un jeton ordinaire et recevrait le prix d'un pool. Le catalogue (404) a la meme pause.
const REGISTRY_WAIT_MS = 2_000;
const CATALOGUE_TIMEOUT_MS = 5_000;
const FAILURE_PAUSE_MS = 30 * 60 * 1000;
// Le classeur, qui relit toutes les 30 a 40 min, entretient ce souvenir tant que la panne dure ; apres un
// long silence, plus rien ne dit que RealT est encore en panne : une lecture attend a nouveau sa reponse.
const FAILURE_MEMORY_MS = 3 * 60 * 60 * 1000;
const REGISTRY_FAILURE_KEY = "realt:registry:failed:v1";
const CATALOGUE_FAILURE_KEY = "realt:woo:failed:v1";
const SUPPORTED_CHAINS = new Set(["GNOSIS", "ETHEREUM"]);

interface RealTEntry {
  priceUsd: number;
  currency: string;
  symbol: string;
}

interface RealTRegistryCache {
  ts: number;
  entries: Array<[string, RealTEntry]>;
}

interface RealTApiRow {
  uuid?: string;
  xDaiContract?: string | null;
  gnosisContract?: string | null;
  ethereumContract?: string | null;
  symbol?: string;
  tokenPrice?: number;
  currency?: string;
}

interface RealTWooProduct {
  id?: number;
  name?: string;
  prices?: {
    price?: string;
    currency_code?: string;
    currency_minor_unit?: number;
  };
}

interface RealTWooCacheEntry {
  priceUsd: number;
  symbol: string;
  name: string;
  productId?: number;
}

/**
 * A RealT service that failed is not asked again during the pause: neither by this instance nor, through
 * the cache, by the next scans (each scan builds its own instance).
 */
class FailurePause {
  private failedAt = -Infinity;

  constructor(private readonly key: string, private readonly store?: CacheStore) {}

  /** What this instance knows, without reading the cache. */
  isActive(): boolean {
    return this.hasFailed() && Date.now() - this.failedAt < FAILURE_PAUSE_MS;
  }

  /** The last answer was a recent failure, even once the pause is over. */
  hasFailed(): boolean {
    return Date.now() - this.failedAt < FAILURE_MEMORY_MS;
  }

  /** Also looks for a pause started by another scan. */
  async check(): Promise<boolean> {
    if (!this.isActive() && this.store) {
      try {
        const ts = Number((await this.store.get<{ ts: number }>(this.key))?.ts);
        if (Number.isFinite(ts)) this.failedAt = ts;
      } catch { /* ignore */ }
    }
    return this.isActive();
  }

  async start(): Promise<void> {
    this.failedAt = Date.now();
    if (this.store) {
      try { await this.store.set(this.key, { ts: this.failedAt }, FAILURE_MEMORY_MS); } catch { /* ignore */ }
    }
  }

  async clear(): Promise<void> {
    if (!this.hasFailed()) return;
    this.failedAt = -Infinity;
    if (this.store) {
      try { await this.store.delete(this.key); } catch { /* ignore */ }
    }
  }
}

export class RealTPriceSource implements RealTSource {
  private registry: Map<string, RealTEntry> | null = null;
  private registryLoadedAt = 0;
  private inflight: Promise<void> | null = null;
  private readonly registryPause: FailurePause;
  private readonly cataloguePause: FailurePause;

  constructor(private readonly store?: CacheStore, private readonly fetchImpl: typeof fetch = fetch) {
    this.registryPause = new FailurePause(REGISTRY_FAILURE_KEY, store);
    this.cataloguePause = new FailurePause(CATALOGUE_FAILURE_KEY, store);
  }

  private async ensureRegistry(): Promise<void> {
    if (this.registry && Date.now() - this.registryLoadedAt < REGISTRY_TTL_MS) return;
    if (this.registryPause.isActive()) return;
    this.inflight ??= this.loadRegistry().finally(() => { this.inflight = null; });
    if (await settlesWithin(this.inflight, REGISTRY_WAIT_MS)) return;
    if (!this.registry && !this.registryPause.hasFailed()) return this.inflight;
    // Too slow is a failure for this scan. The load goes on: a registry that arrives later is read from
    // the cache first, whatever the pause.
    await this.registryPause.start();
  }

  private async loadRegistry(): Promise<void> {
    if (this.store) {
      try {
        const cached = await this.store.get<RealTRegistryCache>(REGISTRY_REDIS_KEY);
        if (cached?.entries?.length) {
          this.registry = new Map(cached.entries);
          this.registryLoadedAt = cached.ts;
          if (Date.now() - cached.ts < REGISTRY_TTL_MS) {
            return;
          }
        }
      } catch { /* ignore */ }
    }
    // A stale registry keeps being served during the pause.
    if (await this.registryPause.check()) return;
    try {
      const res = await this.fetchImpl("https://api.realtoken.community/v1/token", {
        headers: { accept: "application/json", "User-Agent": "WCORE/1.0" },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) {
        await this.registryPause.start();
        return;
      }
      const rows = (await res.json()) as RealTApiRow[];
      const map = new Map<string, RealTEntry>();
      for (const r of rows) {
        const price = Number(r?.tokenPrice);
        if (!isPositiveFinite(price)) continue;
        const entry: RealTEntry = { priceUsd: price, currency: r.currency ?? "USD", symbol: r.symbol ?? "" };
        for (const c of [r.uuid, r.xDaiContract, r.gnosisContract, r.ethereumContract]) {
          if (typeof c === "string" && /^0x[0-9a-fA-F]{40}$/.test(c)) map.set(c.toLowerCase(), entry);
        }
      }
      if (map.size === 0) {
        await this.registryPause.start();
        return;
      }
      this.registry = map;
      this.registryLoadedAt = Date.now();
      await this.registryPause.clear();
      if (this.store) {
        try { await this.store.set(REGISTRY_REDIS_KEY, { ts: this.registryLoadedAt, entries: [...map.entries()] }, REGISTRY_REDIS_SAFETY_TTL_MS); } catch { /* ignore */ }
      }
    } catch {
      await this.registryPause.start();
    }
  }

  async isKnownRealTContract(token: PricingToken): Promise<boolean> {
    const chainKey = String(token.chain.key ?? "").toUpperCase();
    if (!SUPPORTED_CHAINS.has(chainKey)) return false;
    const contract = (token.contract ?? "").toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(contract)) return false; // "native" is never a RealT token
    await this.ensureRegistry();
    if (this.registry?.has(contract)) return true;
    // Fallback: recognize RealT tokens by symbol pattern when registry is unavailable
    const symbol = String(token.symbol ?? "");
    if (symbol.startsWith("REALTOKEN-")) return true;
    // Without any registry, the name tells too. REG, the governance token, has a market of its own.
    return !this.registry && /^RealToken (?!Ecosystem Governance)/i.test(String(token.name ?? ""));
  }

  async getTokenPriceUsd(token: PricingToken): Promise<SourcePriceLike> {
    const chainKey = String(token.chain.key ?? "").toUpperCase();
    if (!SUPPORTED_CHAINS.has(chainKey)) return null;
    const contract = (token.contract ?? "").toLowerCase();
    if (!contract || !/^0x[0-9a-f]{40}$/.test(contract)) return null;

    await this.ensureRegistry();

    // If registry is loaded, look up the contract
    const entry = this.registry?.get(contract);
    if (entry) {
      if (entry.currency !== "USD") return null;
      return { priceUsd: entry.priceUsd, source: "realt", symbol: entry.symbol || undefined, name: undefined };
    }

    // Fallback: recognize RealT tokens by symbol pattern and try a direct API fetch.
    // Gated on cooldown to avoid double-fetching every REALTOKEN- token after
    // ensureRegistry() has already attempted (and either succeeded or set a cooldown).
    // Without this gate, a vague of N REALTOKEN- tokens fires N + 1 fetches per scan.
    const symbol = String(token.symbol ?? "");
    const withinCooldown = this.registryPause.isActive()
      || (this.registryLoadedAt > 0 && (Date.now() - this.registryLoadedAt) < REGISTRY_TTL_MS);
    if (symbol.startsWith("REALTOKEN-") && !withinCooldown) {
      // Try one more direct fetch in case the registry wasn't loaded
      try {
        const res = await this.fetchImpl("https://api.realtoken.community/v1/token", {
          headers: { accept: "application/json", "User-Agent": "WCORE/1.0" },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (res.ok) {
          const rows = (await res.json()) as RealTApiRow[];
          for (const r of rows) {
            const price = Number(r?.tokenPrice);
            if (!isPositiveFinite(price)) continue;
            const contracts = [r.uuid, r.xDaiContract, r.gnosisContract, r.ethereumContract];
            if (contracts.some(c => typeof c === "string" && c.toLowerCase() === contract)) {
              return { priceUsd: price, source: "realt", symbol: r.symbol || undefined, name: undefined };
            }
          }
        }
      } catch { /* API unavailable */ }
    }

    // A name proves nothing once the registry is there: it holds every contract of RealT.
    if (symbol.startsWith("REALTOKEN-") && !this.registry) {
      const woo = await this.getWooCommercePrice(token, contract, symbol);
      if (woo) return woo;
    }

    return null;
  }

  private async getWooCommercePrice(token: PricingToken, contract: string, symbol: string): Promise<SourcePriceLike> {
    const cacheKey = `realt:woo:${contract}`;
    if (this.store) {
      try {
        const cached = await this.store.get<RealTWooCacheEntry>(cacheKey);
        if (cached && isPositiveFinite(cached.priceUsd)) {
          return { priceUsd: cached.priceUsd, source: "realt", symbol: cached.symbol, name: cached.name };
        }
      } catch { /* cache miss */ }
    }

    const requirements = buildWooMatchRequirements(token);
    if (requirements.required.length === 0 || !requirements.search) return null;
    if (await this.cataloguePause.check()) return null;

    let rows: RealTWooProduct[];
    try {
      const url = `https://realt.co/wp-json/wc/store/v1/products?search=${encodeURIComponent(requirements.search)}`;
      const res = await this.fetchImpl(url, {
        headers: { accept: "application/json", "User-Agent": "WCORE/1.0" },
        signal: AbortSignal.timeout(CATALOGUE_TIMEOUT_MS),
      });
      if (!res.ok) {
        // A search refused for its own text says nothing of the service.
        if (![400, 413, 414, 422].includes(res.status)) await this.cataloguePause.start();
        return null;
      }
      rows = (await res.json()) as RealTWooProduct[];
    } catch {
      await this.cataloguePause.start();
      return null;
    }

    const matches = rows.filter((row) => isWooProductMatch(row, requirements.required));
    if (matches.length !== 1) return null;

    const product = matches[0]!;
    const priceUsd = parseWooUsdPrice(product);
    if (!isPositiveFinite(priceUsd)) return null;

    const entry: RealTWooCacheEntry = {
      priceUsd,
      symbol,
      name: product.name ?? symbol,
      productId: product.id,
    };
    if (this.store) {
      try { await this.store.set(cacheKey, entry, PRODUCT_CACHE_TTL_MS); } catch { /* ignore */ }
    }
    return { priceUsd, source: "realt", symbol, name: entry.name };
  }
}

/** True when `work` ends within `ms`. It is never interrupted: past that delay it goes on alone. */
async function settlesWithin(work: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); });
  try {
    return await Promise.race([work.then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

function buildWooMatchRequirements(token: PricingToken): { search: string; required: string[] } {
  const raw = String(token.name || token.symbol || "");
  if (raw.length > 160) return { search: "", required: [] }; // the longest names of RealT hold in half of that
  const tokens = normalizeWords(raw).filter((word) => !REAL_TOKEN_STOP_WORDS.has(word));
  const required = Array.from(new Set(tokens));
  const search = required.find((word) => /\d/.test(word) || word.length >= 5) ?? required[0] ?? "";
  return { search: search.toUpperCase(), required };
}

const REAL_TOKEN_STOP_WORDS = new Set([
  "realtoken",
  "real",
  "token",
  "loan",
  "s",
  "sl",
  "pa",
  "se",
  "sel",
  "ph",
]);

function normalizeWords(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function isWooProductMatch(product: RealTWooProduct, required: string[]): boolean {
  const productWords = new Set(normalizeWords(product.name ?? ""));
  return required.every((word) => productWords.has(word));
}

function parseWooUsdPrice(product: RealTWooProduct): number | null {
  if (product.prices?.currency_code !== "USD") return null;
  const rawPrice = Number(product.prices?.price);
  const minorUnit = Number(product.prices?.currency_minor_unit ?? 2);
  if (!isPositiveFinite(rawPrice) || !Number.isFinite(minorUnit) || minorUnit < 0) return null;
  return rawPrice / 10 ** minorUnit;
}
