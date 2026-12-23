import type { FastifyInstance } from "fastify";
import type { CircuitBreaker, CacheStore, CoinGeckoSimplePrice } from "@wcore/core";
import { NativePriceQuerySchema } from "../schemas.js";
import { isAdminAuthorized } from "../admin-auth.js";

declare module "fastify" {
  interface FastifyInstance {
    /** Price of a chain's native coin, as GET /api/price/native answers it. */
    nativePriceUsd(chainKey: string): Promise<number | null>;
  }
}

export interface ChainsPluginDeps {
  circuitBreakers: Map<string, CircuitBreaker>;
  cache: CacheStore;
}

export async function chainsPlugin(app: FastifyInstance, deps: ChainsPluginDeps) {
  const { circuitBreakers, cache } = deps;
  const { chainList, getChain, getChainlistEntry, getExplorerUrl, getRpcEndpoints, metrics, getEurUsdRate, getFxMetadata, isChainDisabled, freshCoinGeckoUsd } = await import("@wcore/core");
  const requireAdmin = (req: { headers: Record<string, string | string[] | undefined> }, reply: { code: (statusCode: number) => unknown }) => {
    if (isAdminAuthorized(req)) return true;
    reply.code(401);
    return false;
  };

  // --- Chains List ---

  app.get("/api/chains", async (_req, reply) => {
    // Chain config is near-static — safe to cache at the edge/browser.
    reply.header("Cache-Control", "public, max-age=300, stale-while-revalidate=3600");
    return {
    count: chainList.length,
    byVm: chainList.reduce<Record<string, number>>((acc, c) => {
      acc[c.vm] = (acc[c.vm] ?? 0) + 1;
      return acc;
    }, {}),
    chains: chainList.map((c) => {
      const entry = c.CHAIN?.CHAIN_ID ? getChainlistEntry(Number(c.CHAIN.CHAIN_ID)) : undefined;
      const chainId = c.CHAIN?.CHAIN_ID;
      return {
        key: c.key,
        vm: c.vm,
        name: c.CHAIN?.NAME ?? c.key,
        chainId,
        disabled: isChainDisabled(c.key),
        nativeSymbol: c.CHAIN?.NATIVE_SYMBOL,
        rpcCount: getRpcEndpoints(c.key, { includeDynamic: false, useHealth: false }).length,
        explorerUrl: chainId ? getExplorerUrl(Number(chainId)) : null,
        iconUrl: entry?.icon && chainId ? `https://raw.githubusercontent.com/ethereum-lists/chains/master/_data/chains/eip155-${chainId}.json` : null,
      };
    }),
    };
  });

  // --- Stats ---

  app.get("/api/stats", async (req, reply) => {
    if (!requireAdmin(req, reply)) return { error: "unauthorized" };
    return {
      ...metrics.snapshot(),
      chainCount: chainList.length,
      circuits: Object.fromEntries(Array.from(circuitBreakers.entries()).map(([k, v]) => [k, v.getStatus()])),
    };
  });

  // --- Single Chain ---

  app.get<{ Params: { key: string } }>("/api/chains/:key", async (req, reply) => {
    const chain = getChain(req.params.key.toUpperCase());
    if (!chain) { reply.code(404); return { error: "chain_not_found", key: req.params.key }; }
    reply.header("Cache-Control", "public, max-age=300, stale-while-revalidate=3600");
    return chain;
  });

  // --- Circuit Breakers ---

  app.get("/api/circuit", async (req, reply) => {
    if (!requireAdmin(req, reply)) return { error: "unauthorized" };
    return {
      circuits: Object.fromEntries(Array.from(circuitBreakers.entries()).map(([k, v]) => [k, v.getStatus()])),
    };
  });

  // --- Pricing: ETH ---

  app.get("/api/price/eth", async (_req, reply) => {
    // Native price changes slowly enough that a short shared cache cuts
    // upstream CoinGecko/DefiLlama hits without showing stale numbers.
    reply.header("Cache-Control", "public, max-age=60, stale-while-revalidate=120");
    const sources = [
      async () => {
        const res = await fetch("https://coins.llama.fi/prices/current/coingecko:ethereum?searchWidth=4h");
        const data = await res.json() as { coins?: Record<string, { price: number }> };
        return data.coins?.["coingecko:ethereum"]?.price;
      },
      async () => {
        const res = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd&include_last_updated_at=true");
        const data = await res.json() as { ethereum?: CoinGeckoSimplePrice };
        return freshCoinGeckoUsd(data.ethereum);
      },
    ];
    for (const source of sources) {
      try {
        const price = await source();
        if (price && price > 0) return { price, source: "pricing-oracle", timestamp: Date.now() };
      } catch { /* continue */ }
    }
    return { price: null, source: "unavailable", timestamp: Date.now(), error: "All price sources failed" };
  });

  // --- Pricing: Native ---

  // The last price stands in for a provider that does not answer, for as long as it is stored. When every
  // provider answers and none has a fresh price, the coin has none any more: six hours, as everywhere else.
  const LAST_PRICE_TTL_MS = 24 * 60 * 60 * 1000;
  const LAST_PRICE_WITHOUT_MARKET_MS = 6 * 60 * 60 * 1000;

  // One upstream refresh per chain at a time: the GM page asks for ~130 prices at once.
  type RefreshedPrice = { price: number; source: string } | { price: null; unanswered: boolean };
  const nativePriceInFlight = new Map<string, Promise<RefreshedPrice>>();

  // The GM page asks for every chain at once: one provider call per chain timed out and left
  // chains without a price. Both providers take a list, so requests arriving together share one call.
  const batchPrices = (load: (ids: string) => Promise<Record<string, number | undefined>>) => {
    let batch: { ids: Set<string>; prices: Promise<Record<string, number | undefined>> } | null = null;
    return (id: string) => {
      if (!batch) {
        const ids = new Set<string>();
        const prices = new Promise<void>((resolve) => setTimeout(resolve, 50)).then(() => {
          batch = null;
          return load([...ids].join(","));
        });
        batch = { ids, prices };
      }
      batch.ids.add(id);
      return batch.prices.then((prices) => prices[id]);
    };
  };
  // A coin without a price is not asked again for a minute; when a provider did not answer, nothing is known and the next request asks.
  const noPrice = new Map<string, { until: number; answer: { price: null; unanswered: boolean } }>();
  const llamaPrice = batchPrices(async (ids) => {
    const res = await fetch(`https://coins.llama.fi/prices/current/${ids}?searchWidth=4h`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json() as { coins?: Record<string, { price: number; confidence?: number }> };
    // Same rule as the scan's own reader: an uncertain price is no price.
    return Object.fromEntries(Object.entries(data.coins ?? {}).filter(([, coin]) => (coin.confidence ?? 1) >= 0.6).map(([id, coin]) => [id, coin.price]));
  });
  const geckoPrice = batchPrices(async (ids) => {
    const res = await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd&include_last_updated_at=true`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json() as Record<string, CoinGeckoSimplePrice>;
    return Object.fromEntries(Object.entries(data).map(([id, coin]) => [id, freshCoinGeckoUsd(coin)]));
  });

  const readNativePrice = async (chainKey: string): Promise<{ price: number; source: string } | { price: null }> => {
    const cfg = getChain(chainKey.toUpperCase());
    const llamaId = cfg?.CHAIN?.NATIVE_LLAMA_ID;
    // Never guessed from the chain name: a coin of the same name gave SKALE, KiteAI and others a wrong price.
    const geckoId = cfg?.CHAIN?.NATIVE_GECKO_ID;
    // No provider id in the registry: no price, and nothing read from the cache, which may still
    // hold a price stored under a guessed id.
    if (cfg && !llamaId && !geckoId) return { price: null };

    // v2: under the first key, CoinGecko's stale prices were stored again at every refresh, dated of that refresh.
    const cacheKey = `native_price:v2:${chainKey}`;
    type CachedPrice = { price: number; source: string; at?: number };
    const readCache = () => cache.get<CachedPrice>(cacheKey).catch(() => undefined);
    const persist = (price: number, source: string) => {
      // 24h TTL: long enough to survive prolonged upstream outages, the GM tip
      // only needs an approximate native price.
      cache.set(cacheKey, { price, source, at: Date.now() }, LAST_PRICE_TTL_MS).catch(() => { /* best-effort */ });
      return { price, source };
    };

    // Answer from a fresh (< 60 s) cached price instead of calling the upstreams each time.
    const cached = await readCache();
    if (cached?.price && typeof cached.at === "number" && Date.now() - cached.at < 60_000) {
      return { price: cached.price, source: cached.source };
    }

    // Upstreams only for a chain of the registry (every GM chain is one): an unknown
    // key can be read from the cache but never triggers a provider call.
    const refresh = async (): Promise<RefreshedPrice> => {
      let unanswered = false;
      // Both sources can hiccup transiently. Use explicit timeouts so a hung
      // request fails fast and the next source is tried, instead of returning a
      // null price that hard-breaks the GM tip flow ("Native price zero for X").
      if (llamaId) {
        try {
          const price = await llamaPrice(llamaId);
          // The GM tip is worth $0.05 at this price: one that falls to a fifth in a day needs the second source to say so.
          if (price && price > 0 && Number.isFinite(price) && !(cached?.price && price * 5 < cached.price)) return persist(price, "defillama");
        } catch (e) { unanswered = true; console.error("native price defillama error:", (e as Error).message); }
      }
      if (geckoId) {
        try {
          const price = await geckoPrice(geckoId);
          if (price && price > 0 && Number.isFinite(price)) return persist(price, "coingecko");
        } catch (e) { unanswered = true; console.error("native price coingecko error:", (e as Error).message); }
      }
      return { price: null, unanswered };
    };
    let lastPriceMaxAge = LAST_PRICE_TTL_MS;
    if (cfg) {
      const known = noPrice.get(chainKey);
      let pending = known && known.until > Date.now() ? Promise.resolve<RefreshedPrice>(known.answer) : nativePriceInFlight.get(chainKey);
      if (!pending) {
        pending = refresh().then((answer) => {
          if (cfg && answer.price === null && !answer.unanswered) noPrice.set(chainKey, { until: Date.now() + 60_000, answer });
          return answer;
        }).finally(() => nativePriceInFlight.delete(chainKey));
        nativePriceInFlight.set(chainKey, pending);
      }
      const fresh = await pending;
      if (fresh.price !== null) return fresh;
      if (!fresh.unanswered) lastPriceMaxAge = LAST_PRICE_WITHOUT_MARKET_MS;
    }

    // Both upstreams failed (or returned no price). Serve the last-known-good
    // price (read again: another request may have stored one meanwhile) so a
    // transient outage doesn't break the GM tip flow.
    const lastKnown = (await readCache()) ?? cached;
    if (lastKnown?.price && Date.now() - (lastKnown.at ?? 0) <= lastPriceMaxAge) return { price: lastKnown.price, source: `${lastKnown.source}-cached` };
    return { price: null };
  };
  app.decorate("nativePriceUsd", async (chainKey: string) => (await readNativePrice(chainKey.toLowerCase())).price);

  app.get("/api/price/native", async (req, reply) => {
    const answer = await readNativePrice((NativePriceQuerySchema.parse(req.query).chain || "ethereum").toLowerCase());
    // An empty answer must not be cached: the GM button's retries would read it again for 60 s.
    reply.header("Cache-Control", answer.price === null ? "no-store" : "public, max-age=60, stale-while-revalidate=120");
    return answer;
  });

  // --- Pricing: EUR/USD rate ---

  app.get("/api/price/fx", async (_req, reply) => {
    reply.header("Cache-Control", "public, max-age=300, stale-while-revalidate=3600");
    const rate = await getEurUsdRate({ cache: deps.cache });
    const now = Date.now();
    const fxMetadata = getFxMetadata(rate, now);
    // Self-telemetry: publish the web runtime's current rate to the cross-runtime
    // drift cache so /api/diag/fx-parity can compare against gsheet's report.
    // Fire-and-forget — never let telemetry failure break the public endpoint.
    cache
      .set(
        "fx_telemetry:web",
        { rate, ts: now, sources: fxMetadata?.sources.map(source => source.source) ?? [], runtime: "web", fxMetadata },
        2 * 60 * 60 * 1000,
      )
      .catch((e: unknown) => app.log.warn({ err: String(e) }, "fx self-telemetry failed"));
    return { eurUsd: rate, timestamp: Date.now() };
  });
}
