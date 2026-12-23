import type { FastifyInstance } from "fastify";
import { randomBytes } from "node:crypto";
import pLimit from "p-limit";
import type { PrismaClient } from "@wcore/db";
import type { CacheStore, CircuitBreaker, WalletAssets, CacheStats, IntraScanCache } from "@wcore/core";
import { metrics } from "@wcore/core";
import { AnyAddress, isAtlasBalanceChain } from "@wcore/shared";
import type { ChainScan, ScanResult } from "@wcore/shared";
import { ScanJobParamsSchema, ScanRequestBodySchema, BatchScanRequestBodySchema } from "../schemas.js";
import { getScanResultCacheKey, scanResultCacheFor, getEngineCacheForScan, hasCachedValue, isRetriableNonEvmResult, shouldCacheAssets, calcCleanChainValue, runWithTimeout, chainCircuitOutcome, applyChainCircuitOutcome, trackChainAnswers } from "./scan-utils.js";
import { getPostgresScanJobQueue, jobPrincipal, type ScanJobProgress, type ScanJobQueue } from "./scan-job.js";
import { SCAN_POLL_TOKEN_HEADER, scanPollToken, verifyScanPollToken } from "./scan-poll-token.js";
import { chargeScanWork, classifyScanError, createScanGate, hasDegradingErrors, isUnreachableScan, scanHistoryHasRoom, scanRequestCost } from "../server-helpers.js";
import { apiConfig } from "../config.js";
import { applyDeFiPositionMirrorsToWalletAssets, precomputeWCTStakeLockStatus } from "./gsheet.js";
import { runEnrichmentDiagnostics } from "../integrations/portfolio-enrichment/scan-enrichment.js";
import { awardScanQuests, isScannedChain } from "../gamification/quest-award.js";
import type { PortfolioEnrichmentScanStep } from "../integrations/portfolio-enrichment/scan-step.js";

const SCAN_CONCURRENCY = apiConfig.scan.scanConcurrency;
const NON_EVM_SCAN_CONCURRENCY = apiConfig.scan.nonEvmScanConcurrency;
const SCAN_RESULT_CACHE_TTL_MS = apiConfig.scan.scanResultCacheTtlMs;

// A result served from the scan-result cache keeps the time it was observed, so the response
// says how old its balances and prices are instead of presenting them as just scanned.
export function withCacheStamp(assets: WalletAssets, ts: unknown): WalletAssets {
  const observed = typeof ts === "number" && Number.isFinite(ts) ? new Date(ts) : null;
  if (!observed || Number.isNaN(observed.getTime())) {
    const { cachedAt: _drop, ...rest } = assets as WalletAssets & { cachedAt?: string };
    return rest as WalletAssets;
  }
  return { ...assets, cachedAt: observed.toISOString() } as WalletAssets;
}
const CHAIN_TIMEOUT_MS = apiConfig.scan.chainTimeoutMs;
const BATCH_CHAIN_TIMEOUT_MS = apiConfig.scan.batchChainTimeoutMs;

async function finalizeDeFiAssets(chain: string, address: string, assets: WalletAssets): Promise<WalletAssets> {
  await precomputeWCTStakeLockStatus(chain.toUpperCase(), address);
  return applyDeFiPositionMirrorsToWalletAssets(chain, address, assets);
}

function hasUnfinalizedDeFiAssets(chain: string, assets: WalletAssets): boolean {
  if (chain.toUpperCase() !== "OPTIMISM") return false;
  return ((assets.tokens ?? []) as Array<Record<string, unknown>>).some((token) => {
    const symbol = String(token.symbol ?? "");
    const isDeFiPosition = /^(WCT (Stake|Claimable)|Comp )/.test(symbol);
    const hasLiquiditySuffix = /\[(Flex|Lock)\]$/.test(String(token.name ?? ""));
    return isDeFiPosition && (token.priceEur == null || !hasLiquiditySuffix);
  });
}

async function fetchFxRate(cache?: CacheStore): Promise<number | { code: 503; body: { error: string; message: string } }> {
  try {
    const { getEurUsdRate } = await import("@wcore/core");
    // Without the shared store the cascade only memoises in process memory, so its four
    // HTTP calls ran again after every restart and were never shared across instances.
    return await getEurUsdRate({ cache });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error("[scan] FX rate unavailable:", msg);
    return { code: 503, body: { error: "fx_unavailable", message: `FX rate unavailable: ${msg}` } };
  }
}

export interface ScanPluginDeps {
  prisma: PrismaClient;
  sharedCache: CacheStore;
  getCircuitBreaker: (chain: string) => CircuitBreaker;
  validateChains: (input: unknown) => { ok: true; chains: string[]; skipped?: string[] } | { ok: false; error: string };
  resolveCustomTokens: (userId: string | undefined, requestTokens: unknown) => Promise<string[]>;
  buildChainScan: (chainKey: string, assets: WalletAssets, fxRate?: number) => ChainScan;
  getScanLimit: (userId: string) => Promise<number>;
  MAX_CHAINS_PER_SCAN: number;
  ANONYMOUS_MAX_CHAINS_PER_SCAN: number;
  scanJobQueue?: ScanJobQueue;
  /** Scan engine. Defaults to the one of @wcore/core; a test injects one that answers without network. */
  engine?: Partial<Pick<typeof import("@wcore/core"), "getWalletAssets" | "getEvmWalletsAssets">>;
  /**
   * WC-11 portfolio-enrichment seam. When omitted (default), enrichment is fully
   * disabled: no provider call, no RPC verification, byte-identical scan behavior.
   */
  enrichment?: { enabled: boolean; step: PortfolioEnrichmentScanStep };
}

export async function resolveScanChainLimit(
  userId: string | undefined,
  getAuthenticatedLimit: (userId: string) => Promise<number>,
  _maxChainsPerScan: number,
  anonymousMaxChainsPerScan: number,
): Promise<number> {
  if (!userId) return anonymousMaxChainsPerScan;
  return getAuthenticatedLimit(userId);
}

export async function scanPlugin(app: FastifyInstance, deps: ScanPluginDeps) {
  const { prisma, sharedCache, getCircuitBreaker, validateChains, resolveCustomTokens, buildChainScan, getScanLimit, MAX_CHAINS_PER_SCAN, ANONYMOUS_MAX_CHAINS_PER_SCAN } = deps;
  const scanJobQueue = deps.scanJobQueue ?? getPostgresScanJobQueue(prisma);

  /**
   * Charge a scan against the per-minute chain-check budget.
   *
   * The request-count rate limit runs in onRequest, before the body exists, so it
   * cannot see how much work a request actually asks for. This runs where the chain
   * and wallet counts are known and is the only control that bounds outbound RPC.
   */
  async function chargeScanBudget(
    req: { user?: { id: string } | null; ip: string },
    chainCount: number,
    walletCount = 1,
    deep = false,
    customTokenCount = 0,
  ): Promise<boolean> {
    return chargeScanWork(sharedCache, { userId: req.user?.id, ip: req.ip }, scanRequestCost(chainCount, walletCount, deep, customTokenCount), {
      signedIn: apiConfig.limits.rateLimitScanChainChecks,
      anonymous: apiConfig.limits.rateLimitScanChainChecksAnon,
    });
  }

  // One request keeps to its own share, and all of them together to the share of the process.
  const scanGate = createScanGate(SCAN_CONCURRENCY * 4, SCAN_CONCURRENCY * 8);
  const requestPool = (concurrency: number) => {
    const own = pLimit(concurrency);
    return <T>(scan: () => Promise<T>): Promise<T> => own(() => scanGate.run(scan));
  };
  const serverBusy = { error: "server_busy", message: "Too many scans in progress. Retry shortly." } as const;

  const budgetExceeded = { error: "rate_limited", message: "Scan budget exhausted. Wait 1 minute." } as const;

  // --- Sync Scan ---

  app.post("/api/scan", async (req, reply) => {
    const bodyParsed = ScanRequestBodySchema.safeParse(req.body ?? {});
    if (!bodyParsed.success) { reply.code(400); return { error: "invalid_body", message: bodyParsed.error.issues[0]?.message ?? "invalid body" }; }
    const body = bodyParsed.data;
    const parsedAddress = AnyAddress.safeParse(body.address);
    if (!parsedAddress.success) { reply.code(400); return { error: "invalid_address", message: parsedAddress.error.issues[0]?.message ?? "invalid address" }; }

    const chainValidation = validateChains(body.chains);
    if (!chainValidation.ok) { reply.code(400); return { error: "invalid_chains", message: chainValidation.error }; }

    const maxChains = await resolveScanChainLimit(req.user?.id, getScanLimit, MAX_CHAINS_PER_SCAN, ANONYMOUS_MAX_CHAINS_PER_SCAN);
    if (chainValidation.chains.length > maxChains) { reply.code(400); return { error: "too_many_chains", message: `Max ${maxChains} chains per scan.` }; }

    const customTokens = await resolveCustomTokens(req.user?.id, body.customTokens);
    if (scanGate.isFull()) { reply.code(503); return serverBusy; }
    if (!await chargeScanBudget(req, chainValidation.chains.length, 1, body.deepScan === true, customTokens.length)) { reply.code(429); return budgetExceeded; }

    const deepScan = typeof body.deepScan === "boolean" ? body.deepScan : false;
    const forceRefresh = typeof body.forceRefresh === "boolean" ? body.forceRefresh : false;
    const strictTokens = typeof body.strictTokens === "boolean" ? body.strictTokens : false;
    const logBlockRange = deepScan ? 200_000 : 5_000;
    const requestedChains = chainValidation.chains;
    const resultCache = scanResultCacheFor(sharedCache, strictTokens, customTokens);

    const fxResult = await fetchFxRate(sharedCache);
    if (typeof fxResult !== "number") { reply.code(fxResult.code); return fxResult.body; }
    const fxRate = fxResult;

    const openCircuits = requestedChains.filter((chain) => !getCircuitBreaker(chain).allowRequest());
    const activeChains = requestedChains.filter((chain) => getCircuitBreaker(chain).allowRequest());
    if (activeChains.length === 0) {
      const { metrics } = await import("@wcore/core");
      for (let i = 0; i < openCircuits.length; i++) metrics.recordCircuitBreakerTrip();
      reply.code(503);
      return { error: "circuit_open", message: `All ${openCircuits.length} requested chain(s) have open circuit breakers.` };
    }

    const { getWalletAssets: coreGetWalletAssets, metrics, detectScam, RedisPricingCache, getChain } = await import("@wcore/core");
    const getWalletAssets = deps.engine?.getWalletAssets ?? coreGetWalletAssets;
    const pricingCache = new RedisPricingCache(sharedCache);
    const intraScanPriceCache = new Map() as IntraScanCache;
    const answers = trackChainAnswers(getChain);

    const rawChains: WalletAssets[] = [];
    for (const chain of openCircuits) {
      rawChains.push({ chain, chainName: chain, native: { symbol: "NATIVE", balance: 0, priceEur: null, valueEur: null }, tokens: [], errors: [`circuit_open: Circuit breaker open for ${chain}.`], totalValueEur: 0, scanMs: 0 } as WalletAssets);
    }

    // Check scan result cache for already-scanned chains (skip when forceRefresh).
    // Single mget round-trip instead of N sequential Redis gets.
    const cachedChains: WalletAssets[] = [];
    const uncachedChains: string[] = [];
    if (!forceRefresh) {
      let cachedEntries: ((WalletAssets & { ts: number }) | undefined)[] = [];
      try {
        cachedEntries = await resultCache.mget<WalletAssets & { ts: number }>(
          activeChains.map((chain) => getScanResultCacheKey(parsedAddress.data, chain)),
        );
      } catch { cachedEntries = []; }
      activeChains.forEach((chain, i) => {
        const cached = cachedEntries[i];
        if (cached && Date.now() - cached.ts < SCAN_RESULT_CACHE_TTL_MS) {
          const { ts, ...result } = cached;
          const assets = withCacheStamp(result as WalletAssets, ts);
          if (hasCachedValue(assets) && !hasUnfinalizedDeFiAssets(chain, assets)) {
            cachedChains.push(assets);
            return;
          }
          // Cached result has no value (empty or errored) ��� skip and re-scan
        }
        uncachedChains.push(chain);
      });
    } else {
      uncachedChains.push(...activeChains);
    }

    const scanPool = requestPool(SCAN_CONCURRENCY);
    const rawResults = await Promise.all(uncachedChains.map((chain) => scanPool(async () => {
      const timeoutMsg = `chain_timeout: ${chain} exceeded ${CHAIN_TIMEOUT_MS}ms`;
      let chainPromise: Promise<WalletAssets> | undefined;
      try {
        const engineCache = getEngineCacheForScan(forceRefresh, getChain(chain)?.vm, sharedCache);
        const handle = runWithTimeout<WalletAssets>((signal) => {
          const p = getWalletAssets(parsedAddress.data, chain, { onChainAnswered: answers.onChainAnswered(chain), cache: engineCache, sharedPriceCache: pricingCache, logBlockRange, customTokens, strictTokens, intraScanCache: intraScanPriceCache, forceRefresh, fxRate, signal });
          chainPromise = p;
          return p;
        }, CHAIN_TIMEOUT_MS);
        return await handle.promise;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (msg.includes("chain_timeout")) {
          // The AbortController was fired: chainPromise continues but the
          // engine observed signal.aborted === true and short-circuited its
          // internal fetches. We still cache the result if the engine
          // eventually produces usable data (fire-and-forget).
          if (chainPromise) {
            chainPromise.then(async (assets) => {
              const finalized = await finalizeDeFiAssets(chain, parsedAddress.data, assets);
              if (shouldCacheAssets(finalized)) {
                const scanCacheKey = getScanResultCacheKey(parsedAddress.data, chain);
                resultCache.set(scanCacheKey, { ...finalized, ts: Date.now() }, SCAN_RESULT_CACHE_TTL_MS).catch(() => {});
              }
            }).catch(() => {});
          }
          metrics.recordChainTimeout(chain);
          // The breaker is charged once, below, where every result is accounted for.
          // Charging it here too made a timeout count twice.
          return { chain, chainName: chain, native: { symbol: "NATIVE", balance: 0, priceEur: null, valueEur: null }, tokens: [], errors: [timeoutMsg], totalValueEur: 0, scanMs: 0 } as WalletAssets;
        }
        metrics.recordOtherError(chain, msg);
        return { chain, chainName: chain, native: { symbol: "NATIVE", balance: 0, priceEur: null, valueEur: null }, tokens: [], errors: [msg], totalValueEur: 0, scanMs: 0 } as WalletAssets;
      }
    })));

    const finalizedRawResults = await Promise.all(rawResults.map((result) => finalizeDeFiAssets(result.chain, parsedAddress.data, result)));

    // Cache successful scan results
    for (const result of finalizedRawResults) {
      if (shouldCacheAssets(result)) {
        const scanCacheKey = getScanResultCacheKey(parsedAddress.data, result.chain);
        resultCache.set(scanCacheKey, { ...result, ts: Date.now() }, SCAN_RESULT_CACHE_TTL_MS).catch(() => {});
      }
    }

    rawChains.push(...cachedChains, ...finalizedRawResults);

    // WC-11: flag-gated enrichment diagnostics. Never mutates rawChains and never
    // affects scan status/degraded (runEnrichmentDiagnostics cannot throw).
    await runEnrichmentDiagnostics({
      enabled: deps.enrichment?.enabled === true,
      step: deps.enrichment?.step,
      address: parsedAddress.data,
      chains: requestedChains,
      chainAssets: new Map(rawChains.map((c) => [c.chain, c] as const)),
      log: (message, data) => console.log(message, data),
    });

    for (const c of rawChains) {
      applyChainCircuitOutcome(getCircuitBreaker(c.chain), c, answers.atFault(c.chain, [parsedAddress.data]));
    }

    const chains: ChainScan[] = rawChains.map((chain) => buildChainScan(chain.chain, chain, fxRate));

    // Apply scam filtering per-chain and compute clean totals
    for (const c of chains) {
      c.totals.valueEur = calcCleanChainValue(c, detectScam);
    }
    const cleanTotalEur = Math.round(chains.reduce((sum, c) => sum + c.totals.valueEur, 0) * 100) / 100;

    // Aggregate cacheStats from chain results
    const totalCacheStats: CacheStats = { hits: 0, misses: 0, stale: 0, skipped: 0 };
    for (const c of rawChains) {
      const cs = (c as { cacheStats?: CacheStats }).cacheStats;
      if (cs) {
        totalCacheStats.hits += cs.hits ?? 0;
        totalCacheStats.misses += cs.misses ?? 0;
        totalCacheStats.stale += cs.stale ?? 0;
        totalCacheStats.skipped += cs.skipped ?? 0;
      }
    }
    const totalCacheOps = totalCacheStats.hits + totalCacheStats.misses;
    const cacheHitRate = totalCacheOps > 0 ? (totalCacheStats.hits / totalCacheOps).toFixed(2) : "N/A";

    const scanMetrics = { totalMs: chains.reduce((sum, c) => sum + c.scanMs, 0), chainsScanned: chains.length, chainsWithErrors: chains.filter((c) => c.errors.length > 0).length, totalTokens: chains.reduce((sum, c) => sum + c.totals.tokenCount, 0), pricedTokens: chains.reduce((sum, c) => sum + c.totals.pricedCount, 0), cacheStats: totalCacheStats, cacheHitRate };

    for (const c of chains) {
      // Une seule classification, partagee par le comptage et l'enregistrement.
      // Les deux divergeaient, et les categories se chevauchaient au point de
      // rendre le compteur "other" negatif (cf. classifyScanError).
      const kinds = c.errors.map((e) => classifyScanError(e.message));
      const rpcErrs = kinds.filter((k) => k === "rpc").length;
      const priceErrs = kinds.filter((k) => k === "pricing").length;
      const otherErrs = kinds.filter((k) => k === "other").length;
      metrics.recordScan(c.chainKey, c.scanMs || 0, c.totals.tokenCount, c.totals.pricedCount, rpcErrs, priceErrs, otherErrs, isUnreachableScan(c.errors.map((e) => e.message)));
      c.errors.forEach((e, i) => {
        switch (kinds[i]) {
          case "balCache": return;
          case "rpc": return metrics.recordRpcError(c.chainKey, e.message);
          case "pricing": return metrics.recordPricingError(c.chainKey, e.message);
          case "timeout": return metrics.recordChainTimeout(c.chainKey);
          default: return metrics.recordOtherError(c.chainKey, e.message);
        }
      });
    }

    const result: ScanResult = { address: parsedAddress.data, requestedChains, chains, totals: { valueEur: cleanTotalEur, tokenCount: chains.reduce((sum, c) => sum + c.totals.tokenCount, 0), pricedCount: chains.reduce((sum, c) => sum + c.totals.pricedCount, 0), chainsWithErrors: chains.filter((c) => c.errors.length > 0).length }, generatedAt: new Date().toISOString(), metrics: scanMetrics };

    if (req.user) {
      // Fire-and-forget: history persistence must not add latency to the response path.
      const userId = req.user.id;
      scanHistoryHasRoom(sharedCache, { userId, ip: req.ip }, chains.length + result.totals.tokenCount)
        .then((room) => room ? prisma.walletScan.create({ data: { userId, address: parsedAddress.data, chains: requestedChains, totalEur: cleanTotalEur, tokenCount: result.totals.tokenCount, result: result as never } }) : null)
        .catch((err) => { console.error("walletScan.create failed:", (err as Error).message); });
      void awardScanQuests(prisma, req.user.id, [{ address: parsedAddress.data, scannedChainKeys: chains.filter(isScannedChain).map((c) => c.chainKey) }]);
    }

    return result;
  });

  // --- Batch Scan (multi-wallet) ---

  app.post("/api/scan/batch", async (req, reply) => {
    const bodyParsed = BatchScanRequestBodySchema.safeParse(req.body ?? {});
    if (!bodyParsed.success) { reply.code(400); return { error: "invalid_body", message: bodyParsed.error.issues[0]?.message ?? "invalid body" }; }
    const body = bodyParsed.data;

    // Validate every address up-front: a bad address must be a 400, not an
    // unhandled throw (previously a raw Error inside .map() ��� 500).
    const addresses: string[] = [];
    for (const a of body.addresses as string[]) {
      const parsed = AnyAddress.safeParse(a);
      if (!parsed.success) { reply.code(400); return { error: "invalid_address", message: `invalid address: ${a}` }; }
      addresses.push(parsed.data);
    }

    const chainValidation = validateChains(body.chains);
    if (!chainValidation.ok) { reply.code(400); return { error: "invalid_chains", message: chainValidation.error }; }

    const maxChains = await resolveScanChainLimit(req.user?.id, getScanLimit, MAX_CHAINS_PER_SCAN, ANONYMOUS_MAX_CHAINS_PER_SCAN);
    if (chainValidation.chains.length > maxChains) { reply.code(400); return { error: "too_many_chains", message: `Max ${maxChains} chains per scan.` }; }

    // Batch multiplies the work by the number of wallets, so the cost must too.
    const customTokens = await resolveCustomTokens(req.user?.id, body.customTokens);
    if (scanGate.isFull()) { reply.code(503); return serverBusy; }
    if (!await chargeScanBudget(req, chainValidation.chains.length, addresses.length, body.deepScan === true, customTokens.length)) { reply.code(429); return budgetExceeded; }

    const deepScan = typeof body.deepScan === "boolean" ? body.deepScan : false;
    const forceRefresh = typeof body.forceRefresh === "boolean" ? body.forceRefresh : false;
    const strictTokens = typeof body.strictTokens === "boolean" ? body.strictTokens : false;
    const logBlockRange = deepScan ? 200_000 : 5_000;
    const requestedChains = chainValidation.chains;
    const resultCache = scanResultCacheFor(sharedCache, strictTokens, customTokens);

    const fxResult = await fetchFxRate(sharedCache);
    if (typeof fxResult !== "number") { reply.code(fxResult.code); return fxResult.body; }
    const fxRate = fxResult;

    const openCircuits = requestedChains.filter((chain) => !getCircuitBreaker(chain).allowRequest());
    const activeChains = requestedChains.filter((chain) => getCircuitBreaker(chain).allowRequest());
    if (activeChains.length === 0) {
      const { metrics } = await import("@wcore/core");
      for (let i = 0; i < openCircuits.length; i++) metrics.recordCircuitBreakerTrip();
      reply.code(503);
      return { error: "circuit_open", message: `All ${openCircuits.length} requested chain(s) have open circuit breakers.` };
    }

    const { getEvmWalletsAssets: coreGetEvmWalletsAssets, getWalletAssets: coreGetWalletAssets, metrics, detectScam, RedisPricingCache, getChain } = await import("@wcore/core");
    const getEvmWalletsAssets = deps.engine?.getEvmWalletsAssets ?? coreGetEvmWalletsAssets;
    const getWalletAssets = deps.engine?.getWalletAssets ?? coreGetWalletAssets;
    const pricingCache = new RedisPricingCache(sharedCache);
    const intraScanPriceCache = new Map<string, Promise<any>>();
    const answers = trackChainAnswers(getChain);

    // Group chains by VM type for batching. Previously used require() which
    // throws "require is not defined" under ESM ��� evmChains stayed empty and
    // every chain fell through to the non-EVM individual-scan path (no
    // Multicall3 batching, BASE timing out on multi-wallet scans).
    // Zone ATLAS (33003) : adresses EVM mais soldes lus par l'API ATLAS, donc scannée hors du lot EVM.
    const evmChains = activeChains.filter(c => getChain(c)?.vm === "EVM" && !isAtlasBalanceChain(getChain(c)));
    const nonEvmChains = activeChains.filter(c => !evmChains.includes(c));

    // For EVM chains, use batched multi-wallet scan
    const walletChainResults: Map<string, Map<string, WalletAssets>> = new Map();
    for (const addr of addresses) {
      walletChainResults.set(addr, new Map());
    }

    // Check scan result cache before calling RPCs (skip when forceRefresh).
    // For each (address, chain) pair, check if we have a fresh cached result.
    // Only uncached pairs trigger RPC calls via getEvmWalletsAssets.
    const cachedEvmByAddr = new Map<string, Map<string, WalletAssets>>();
    const uncachedEvmPairs: Array<{ chain: string; uncachedAddrs: string[] }> = [];
    if (!forceRefresh) {
      // Single mget round-trip for all (chain, address) pairs instead of N+�M gets.
      const pairs: Array<{ chain: string; addr: string }> = [];
      for (const chain of evmChains) for (const addr of addresses) pairs.push({ chain, addr });
      let cachedEntries: ((WalletAssets & { ts: number }) | undefined)[] = [];
      try {
        cachedEntries = await resultCache.mget<WalletAssets & { ts: number }>(
          pairs.map(({ chain, addr }) => getScanResultCacheKey(addr, chain)),
        );
      } catch { cachedEntries = []; }
      const uncachedByChain = new Map<string, string[]>();
      pairs.forEach(({ chain, addr }, i) => {
        const cached = cachedEntries[i];
        if (cached && Date.now() - cached.ts < SCAN_RESULT_CACHE_TTL_MS) {
          const { ts, ...result } = cached;
          const assets = withCacheStamp(result as WalletAssets, ts);
          if (hasCachedValue(assets) && !hasUnfinalizedDeFiAssets(chain, assets)) {
            if (!cachedEvmByAddr.has(addr)) cachedEvmByAddr.set(addr, new Map());
            cachedEvmByAddr.get(addr)!.set(chain, assets);
            return;
          }
          // Cached result has no value ��� skip and re-scan
        }
        if (!uncachedByChain.has(chain)) uncachedByChain.set(chain, []);
        uncachedByChain.get(chain)!.push(addr);
      });
      for (const chain of evmChains) {
        const uncachedAddrs = uncachedByChain.get(chain);
        if (uncachedAddrs && uncachedAddrs.length > 0) uncachedEvmPairs.push({ chain, uncachedAddrs });
      }
    } else {
      for (const chain of evmChains) {
        uncachedEvmPairs.push({ chain, uncachedAddrs: addresses.slice() });
      }
    }

    // Merge cached results into walletChainResults (skip RPC for these)
    for (const [addr, chainMap] of cachedEvmByAddr) {
      for (const [chain, assets] of chainMap) {
        walletChainResults.get(addr)?.set(chain, assets);
      }
    }

    // EVM batch scan with per-chain timeout ��� only for uncached pairs
    const evmScanPool = requestPool(SCAN_CONCURRENCY);
    const evmResults = await Promise.all(uncachedEvmPairs.map(({ chain, uncachedAddrs }) => evmScanPool(async () => {
      const timeoutMsg = `chain_timeout: ${chain} exceeded ${BATCH_CHAIN_TIMEOUT_MS}ms`;
      const engineCache = getEngineCacheForScan(forceRefresh, "EVM", sharedCache);
      let chainPromise: Promise<{ wallets: Array<{ address: string; assets: WalletAssets }> }> | undefined;
      try {
        const handle = runWithTimeout<{ wallets: Array<{ address: string; assets: WalletAssets }> }>((signal) => {
          const p = getEvmWalletsAssets(uncachedAddrs, chain, { onChainAnswered: answers.onChainAnswered(chain), cache: engineCache, sharedPriceCache: pricingCache, logBlockRange, customTokens, strictTokens, intraScanCache: intraScanPriceCache, forceRefresh, fxRate, signal });
          chainPromise = p;
          return p;
        }, BATCH_CHAIN_TIMEOUT_MS);
        const result = await handle.promise;
        const wallets = await Promise.all(result.wallets.map(async ({ address, assets }) => ({
          address,
          assets: await finalizeDeFiAssets(chain, address, assets),
        })));
        return { chain, wallets };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (msg.includes("chain_timeout")) {
          // chainPromise continues but the engine observed signal.aborted and
          // short-circuited its internal fetches. Cache the partial data if it
          // eventually lands.
          if (chainPromise) {
            chainPromise.then(async (batchResult) => {
              for (const { address, assets } of batchResult.wallets) {
                const finalized = await finalizeDeFiAssets(chain, address, assets);
                if (shouldCacheAssets(finalized)) {
                  const scanCacheKey = getScanResultCacheKey(address, chain);
                  resultCache.set(scanCacheKey, { ...finalized, ts: Date.now() }, SCAN_RESULT_CACHE_TTL_MS).catch(() => {});
                }
              }
            }).catch(() => {});
          }
          metrics.recordChainTimeout(chain);
          if (answers.atFault(chain, uncachedAddrs)) getCircuitBreaker(chain).onFailure();
          return { chain, wallets: uncachedAddrs.map(addr => ({ address: addr, assets: { chain, chainName: chain, native: { symbol: "NATIVE", balance: 0, priceEur: null, valueEur: null }, tokens: [], errors: [timeoutMsg], totalValueEur: 0, scanMs: 0 } })) };
        }
        metrics.recordOtherError(chain, msg);
        if (answers.atFault(chain, uncachedAddrs)) getCircuitBreaker(chain).onFailure();
        return { chain, wallets: uncachedAddrs.map(addr => ({ address: addr, assets: { chain, chainName: chain, native: { symbol: "NATIVE", balance: 0, priceEur: null, valueEur: null }, tokens: [], errors: [msg], totalValueEur: 0, scanMs: 0 } })) };
      }
    })));

    for (const { chain, wallets } of evmResults) {
      for (const { address, assets } of wallets) {
        walletChainResults.get(address)?.set(chain, assets);
        // Write scan result cache so the next batch scan can skip this RPC call
        if (shouldCacheAssets(assets)) {
          const scanCacheKey = getScanResultCacheKey(address, chain);
          resultCache.set(scanCacheKey, { ...assets, ts: Date.now() }, SCAN_RESULT_CACHE_TTL_MS).catch(() => {});
        }
      }
    }

    // Non-EVM chains (SVM, Cosmos): scan individually per (addr, chain).
    // Reads scan-result cache before hitting RPC, races against
    // BATCH_CHAIN_TIMEOUT_MS, and writes successful results back to cache.
    // Without this, every SVM/Cosmos scan re-hit flaky RPCs, producing
    // inconsistent results between retries (no consensus on SVM/Cosmos).
    if (nonEvmChains.length > 0) {
      const nonEvmScanPool = requestPool(NON_EVM_SCAN_CONCURRENCY);
      const NON_EVM_MAX_ATTEMPTS = apiConfig.scan.nonEvmMaxAttempts;

      // One mget round-trip for every (address, chain) pair, like the EVM path above.
      // Reading them one by one cost addresses x chains round-trips to Redis before a
      // single RPC call had been made.
      const servedFromCache = new Set<string>();
      if (!forceRefresh) {
        const pairs: Array<{ chain: string; addr: string }> = [];
        for (const addr of addresses) for (const chain of nonEvmChains) pairs.push({ chain, addr });
        let cachedEntries: ((WalletAssets & { ts: number }) | undefined)[] = [];
        try {
          cachedEntries = await resultCache.mget<WalletAssets & { ts: number }>(
            pairs.map(({ chain, addr }) => getScanResultCacheKey(addr, chain)),
          );
        } catch { cachedEntries = []; }
        pairs.forEach(({ chain, addr }, i) => {
          const cached = cachedEntries[i];
          if (!cached || Date.now() - cached.ts >= SCAN_RESULT_CACHE_TTL_MS) return;
          const { ts, ...result } = cached;
          const assets = withCacheStamp(result as WalletAssets, ts);
          // A cached result carrying no value is skipped and rescanned.
          if (!hasCachedValue(assets)) return;
          walletChainResults.get(addr)?.set(chain, assets);
          servedFromCache.add(`${addr}:${chain}`);
        });
      }

      await Promise.all(addresses.flatMap(addr =>
        nonEvmChains.map((chain) => nonEvmScanPool(async () => {
          if (servedFromCache.has(`${addr}:${chain}`)) return;


          // Scan with retry-on-degradation. SVM/Cosmos RPCs throttle and have
          // no consensus, so a single flaky call yields a false 0. Retry up to
          // NON_EVM_MAX_ATTEMPTS with backoff, keeping the best result seen.
          let best: WalletAssets | undefined;
          // Zone ATLAS : une seule tentative (délai de 5 s) pour ne pas retarder un lot mixte au-delà du
          // délai du client ; un échec reste une erreur visible, jamais un solde nul.
          const maxAttempts = isAtlasBalanceChain(getChain(chain)) ? 1 : NON_EVM_MAX_ATTEMPTS;
          for (let attempt = 0; attempt < maxAttempts; attempt++) {
            let assets: WalletAssets;
            try {
              const chainVm = getChain(chain)?.vm;
              const engineCache = getEngineCacheForScan(forceRefresh, chainVm, sharedCache);
              const handle = runWithTimeout<WalletAssets>((signal) => getWalletAssets(addr, chain, { cache: engineCache, sharedPriceCache: pricingCache, logBlockRange, customTokens, strictTokens, intraScanCache: intraScanPriceCache, forceRefresh, fxRate, signal }), BATCH_CHAIN_TIMEOUT_MS);
              assets = await handle.promise;
            } catch (error) {
              const msg = error instanceof Error ? error.message : String(error);
              assets = { chain, chainName: chain, native: { symbol: "NATIVE", balance: 0, priceEur: null, valueEur: null }, tokens: [], errors: [msg], totalValueEur: 0, scanMs: 0 } as WalletAssets;
            }

            // Keep the result with value; otherwise remember the last attempt.
            if (hasCachedValue(assets)) { best = assets; break; }
            best = assets;
            // Retry only if the failure looks transient (RPC/throttle/timeout).
            if (attempt < maxAttempts - 1 && isRetriableNonEvmResult(assets)) {
              await new Promise(r => setTimeout(r, 1500 + attempt * 1500));
              continue;
            }
            break;
          }

          const assets = best ?? ({ chain, chainName: chain, native: { symbol: "NATIVE", balance: 0, priceEur: null, valueEur: null }, tokens: [], errors: ["scan_failed"], totalValueEur: 0, scanMs: 0 } as WalletAssets);
          walletChainResults.get(addr)?.set(chain, assets);
          // Write scan result cache so future scans can skip this (addr, chain) pair
          if (shouldCacheAssets(assets)) {
            const scanCacheKey = getScanResultCacheKey(addr, chain);
            resultCache.set(scanCacheKey, { ...assets, ts: Date.now() }, SCAN_RESULT_CACHE_TTL_MS).catch(() => {});
          }
        }))
      ));
    }

    // Build results per wallet
    const walletResults: Array<{ address: string; chains: ChainScan[]; totals: { valueEur: number; tokenCount: number; pricedCount: number; chainsWithErrors: number } }> = [];

    for (const addr of addresses) {
      const chainResults = walletChainResults.get(addr) ?? new Map();
      const chains: ChainScan[] = [];
      let totalValueEur = 0;
      let totalTokens = 0;
      let totalPriced = 0;
      let chainsWithErrors = 0;

      for (const chain of requestedChains) {
        const assets = chainResults.get(chain);
        if (assets) {
          const chainScan = buildChainScan(chain, assets, fxRate);
          chainScan.totals.valueEur = calcCleanChainValue(chainScan, detectScam);
          chains.push(chainScan);
          totalValueEur += chainScan.totals.valueEur;
          totalTokens += chainScan.totals.tokenCount;
          totalPriced += chainScan.totals.pricedCount;
          if (chainScan.errors.length > 0) chainsWithErrors++;
        } else {
          chains.push({ chainKey: chain, chainName: chain, vm: "EVM", native: null, tokens: [], errors: [{ stage: "init", message: "circuit_open" }], degraded: true, fxRate, scanMs: 0, totals: { valueEur: 0, tokenCount: 0, pricedCount: 0 }, cachedAt: null, scriptVersion: "" });
        }
      }

      // WC-11: flag-gated enrichment diagnostics per wallet (never mutates, never throws).
      await runEnrichmentDiagnostics({
        enabled: deps.enrichment?.enabled === true,
        step: deps.enrichment?.step,
        address: addr,
        chains: requestedChains,
        chainAssets: chainResults,
        log: (message, data) => console.log(message, data),
      });

      walletResults.push({
        address: addr,
        chains,
        totals: {
          valueEur: Math.round(totalValueEur * 100) / 100,
          tokenCount: totalTokens,
          pricedCount: totalPriced,
          chainsWithErrors,
        },
      });
    }

    if (req.user) void awardScanQuests(prisma, req.user.id, walletResults.map((wallet) => ({ address: wallet.address, scannedChainKeys: wallet.chains.filter(isScannedChain).map((c) => c.chainKey) })));
    return { wallets: walletResults, generatedAt: new Date().toISOString() };
  });

  // --- Async Scan ---

  // Shared by every claimed job in this process. A limiter per job would let
  // WORKER_CONCURRENCY jobs multiply the configured RPC concurrency.
  const asyncScanPool = pLimit(SCAN_CONCURRENCY);

  scanJobQueue.start(async ({ job, signal, publish }) => {
    const { getWalletAssets: coreGetWalletAssets, RedisPricingCache, detectScam, getChain } = await import("@wcore/core");
    const getWalletAssets = deps.engine?.getWalletAssets ?? coreGetWalletAssets;
    const { activeChains, forceRefresh, strictTokens, logBlockRange, customTokens, fxRate } = job.request;
    const resultCache = scanResultCacheFor(sharedCache, strictTokens, customTokens);
    const progress = structuredClone(job.progress);
    const pricingCache = new RedisPricingCache(sharedCache);
    const asyncIntraScanCache = new Map<string, Promise<any>>();
    const answers = trackChainAnswers(getChain);
    let publishQueue = Promise.resolve(true);

    const publishLatest = () => {
      publishQueue = publishQueue.then(() => publish(structuredClone(progress)));
      return publishQueue;
    };
    const recompute = () => {
      progress.totalEur = 0;
      progress.tokenCount = 0;
      progress.errors = [];
      for (const entry of progress.chains) {
        if (!entry.result) continue;
        progress.totalEur += entry.cleanValueEur ?? 0;
        progress.tokenCount += entry.result.totals.tokenCount;
        for (const error of entry.result.errors) progress.errors.push(`${entry.chainKey}: ${error.message}`);
      }
    };

    // A reclaimed attempt keeps completed results and retries unfinished/error work.
    for (const entry of progress.chains) {
      if (activeChains.includes(entry.chainKey) && entry.status !== "done") entry.status = "pending";
    }
    recompute();
    if (!await publishLatest()) return { status: "error", progress };

    const chainsToRun = activeChains.filter((chain) => progress.chains.find((entry) => entry.chainKey === chain)?.status !== "done");
    await Promise.all(chainsToRun.map((chain) => asyncScanPool(async () => {
      if (signal.aborted) return;
      const entry = progress.chains.find((item) => item.chainKey === chain);
      if (entry) entry.status = "scanning";
      if (!await publishLatest() || signal.aborted) return;

      let chainPromise: Promise<WalletAssets> | undefined;
      try {
        const engineCache = getEngineCacheForScan(forceRefresh, getChain(chain)?.vm, sharedCache);
        const handle = runWithTimeout<WalletAssets>((chainSignal) => {
          const p = getWalletAssets(job.address, chain, { onChainAnswered: answers.onChainAnswered(chain), cache: engineCache, sharedPriceCache: pricingCache, logBlockRange, customTokens, strictTokens, intraScanCache: asyncIntraScanCache, forceRefresh, fxRate, signal: chainSignal });
          chainPromise = p;
          return p;
        }, CHAIN_TIMEOUT_MS, signal);
        const assets = await finalizeDeFiAssets(chain, job.address, await handle.promise);
        if (signal.aborted) return;
        const chainScan = buildChainScan(chain, assets, fxRate);
        const cleanValue = calcCleanChainValue(chainScan, detectScam);
        const scanErrors = chainScan.errors.map((error) => error.message);
        const tokens = chainScan.tokens;
        const phases = (assets as { phases?: { discoveryMs: number; balancesMs: number; pricingMs: number } }).phases;
        if (phases) {
          console.log(`[scan] ${chain}: ${tokens.length}/${chainScan.totals.pricedCount} tokens (with balance/priced), clean=${cleanValue.toFixed(2)}EUR, discovery=${phases.discoveryMs}ms, balances=${phases.balancesMs}ms, pricing=${phases.pricingMs}ms, scan=${(assets as { scanMs?: number }).scanMs ?? 0}ms`);
        }
        if (entry) {
          entry.status = (hasDegradingErrors(scanErrors) && tokens.length === 0) ? "error" : "done";
          entry.result = chainScan;
          entry.cleanValueEur = cleanValue;
        }
        recompute();
        if (!await publishLatest() || signal.aborted) return;

        if (shouldCacheAssets(assets)) {
          const scanCacheKey = getScanResultCacheKey(job.address, chain);
          resultCache.set(scanCacheKey, { ...assets, ts: Date.now() }, SCAN_RESULT_CACHE_TTL_MS).catch(() => {});
        }
        const outcome = chainCircuitOutcome({ errors: scanErrors, totalValueEur: assets.totalValueEur, tokens });
        applyChainCircuitOutcome(getCircuitBreaker(chain), { errors: scanErrors, totalValueEur: assets.totalValueEur, tokens }, answers.atFault(chain, [job.address]));
        if (outcome === "failure") console.log(`[scan] ${chain}: failed (errors: ${scanErrors.slice(0, 2).join("; ")})`);
      } catch (error) {
        if (signal.aborted) return;
        const rawMessage = error instanceof Error ? error.message : String(error);
        const timedOut = rawMessage.includes("chain_timeout");
        const message = timedOut ? `chain_timeout: ${chain} exceeded ${CHAIN_TIMEOUT_MS}ms` : rawMessage;
        if (timedOut) {
          metrics.recordChainTimeout(chain);
          if (chainPromise) {
            chainPromise.then(async (assets) => {
              const finalized = await finalizeDeFiAssets(chain, job.address, assets);
              if (shouldCacheAssets(finalized)) {
                const scanCacheKey = getScanResultCacheKey(job.address, chain);
                resultCache.set(scanCacheKey, { ...finalized, ts: Date.now() }, SCAN_RESULT_CACHE_TTL_MS).catch(() => {});
              }
            }).catch(() => {});
          }
        }
        if (entry) {
          const failedAssets: WalletAssets = { chain, chainName: chain, native: { symbol: "NATIVE", balance: 0, priceEur: null, valueEur: null }, tokens: [], errors: [message], totalValueEur: 0, scanMs: 0 };
          entry.status = "error";
          entry.result = buildChainScan(chain, failedAssets, fxRate);
          entry.cleanValueEur = 0;
        }
        recompute();
        await publishLatest();
        if (!signal.aborted && answers.atFault(chain, [job.address])) getCircuitBreaker(chain).onFailure();
        console.log(`[scan] ${chain}: exception - ${message}`);
      }
    })));

    await publishQueue;
    if (signal.aborted) return { status: "error", progress };
    const completed = progress.chains.filter((chain) => chain.status === "done").length;
    const errored = progress.chains.filter((chain) => chain.status === "error").length;
    console.log(`[scan] Job ${job.id}: ${completed} done, ${errored} error, ${progress.chains.length} total`);
    if (job.userId) void awardScanQuests(prisma, job.userId, [{ address: job.address, scannedChainKeys: progress.chains.filter((chain) => chain.status === "done").map((chain) => chain.chainKey) }]);
    return { status: completed > 0 ? "done" : "error", progress };
  });

  app.addHook("onClose", async () => { await scanJobQueue.stop(); });

  app.post("/api/scan/async", async (req, reply) => {
    const bodyParsed = ScanRequestBodySchema.safeParse(req.body ?? {});
    if (!bodyParsed.success) { reply.code(400); return { error: "invalid_body", message: bodyParsed.error.issues[0]?.message ?? "invalid body" }; }
    const body = bodyParsed.data;
    const parsedAddress = AnyAddress.safeParse(body.address);
    if (!parsedAddress.success) { reply.code(400); return { error: "invalid_address", message: parsedAddress.error.issues[0]?.message ?? "invalid address" }; }

    const chainValidation = validateChains(body.chains);
    if (!chainValidation.ok) { reply.code(400); return { error: "invalid_chains", message: chainValidation.error }; }

    const asyncMaxChains = await resolveScanChainLimit(req.user?.id, getScanLimit, MAX_CHAINS_PER_SCAN, ANONYMOUS_MAX_CHAINS_PER_SCAN);
    if (chainValidation.chains.length > asyncMaxChains) { reply.code(400); return { error: "too_many_chains", message: `Max ${asyncMaxChains} chains` }; }

    const customTokens = await resolveCustomTokens(req.user?.id, body.customTokens);
    if (!await chargeScanBudget(req, chainValidation.chains.length, 1, body.deepScan === true, customTokens.length)) { reply.code(429); return budgetExceeded; }

    const requestedChains = chainValidation.chains;
    const openCircuits = requestedChains.filter((chain) => !getCircuitBreaker(chain).allowRequest());
    const activeChains = requestedChains.filter((chain) => getCircuitBreaker(chain).allowRequest());
    if (activeChains.length === 0) {
      const { metrics } = await import("@wcore/core");
      for (let i = 0; i < openCircuits.length; i++) metrics.recordCircuitBreakerTrip();
      reply.code(503);
      return { error: "circuit_open", message: `All ${openCircuits.length} requested chain(s) have open circuit breakers.` };
    }

    const jobId = randomBytes(16).toString("hex");
    const forceRefresh = typeof body.forceRefresh === "boolean" ? body.forceRefresh : false;
    const strictTokens = typeof body.strictTokens === "boolean" ? body.strictTokens : false;
    const logBlockRange = typeof body.deepScan === "boolean" && body.deepScan ? 200_000 : 5_000;

    const fxResult = await fetchFxRate(sharedCache);
    if (typeof fxResult !== "number") { reply.code(fxResult.code); return fxResult.body; }
    const fxRate = fxResult;

    const progress: ScanJobProgress = {
      chains: [
        ...openCircuits.map((chain) => ({ chainKey: chain, chainName: chain, status: "error" as const, result: { chainKey: chain, chainName: chain, vm: "EVM" as const, native: null, tokens: [], errors: [{ stage: "init" as const, message: `circuit_open: Circuit breaker open for ${chain}.` }], degraded: true, fxRate, scanMs: 0, totals: { valueEur: 0, tokenCount: 0, pricedCount: 0 }, cachedAt: null, scriptVersion: "" } })),
        ...activeChains.map((chain) => ({ chainKey: chain, chainName: chain, status: "pending" as const })),
      ],
      totalEur: 0,
      tokenCount: 0,
      errors: openCircuits.map((chain) => `${chain}: circuit_open: Circuit breaker open for ${chain}.`),
    };
    const principal = jobPrincipal({ userId: req.user?.id, ip: req.ip });
    const admission = await scanJobQueue.enqueue({
      jobId,
      principal,
      userId: req.user?.id,
      ip: req.ip,
      address: parsedAddress.data,
      request: { activeChains, forceRefresh, strictTokens, logBlockRange, customTokens, fxRate },
      progress,
    });
    if (!admission.ok) {
      reply.code(429);
      return admission.reason === "global"
        ? serverBusy
        : { error: "too_many_jobs", message: `Max ${admission.limit} concurrent scans. Wait for one to finish.` };
    }

    return { jobId, chains: requestedChains.length, pollToken: scanPollToken(apiConfig.auth.jwtSecret, jobId) };
  });

  app.get("/api/scan/async/:jobId", async (req, reply) => {
    const { jobId } = ScanJobParamsSchema.parse(req.params);
    const pollTokenValid = verifyScanPollToken(apiConfig.auth.jwtSecret, jobId, req.headers[SCAN_POLL_TOKEN_HEADER]);
    const job = await scanJobQueue.getOwned(jobId, req.user?.id, req.ip, pollTokenValid);
    if (!job) return reply.code(404).send({ error: "job_not_found" });
    return job;
  });
}
