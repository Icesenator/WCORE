import { getChain } from "../chains/index.js";
import { EvmRpc, RpcDispatcher, multicall, type MulticallCall } from "../rpc/index.js";
import { getLogScanEndpoints, getRpcEndpoints, getVerifiedEvmRpcEndpoints } from "../rpc/endpoints.js";
import {
  decodeUint256,
  discoverTokensByTransferLogs,
  boundTokenList,
  discoverTokensForWallet,
  discoverTokensFromExplorer,
  encodeBalanceOf,
  formatUnits,
  getErc20Metadata,
  forgetWrongKnownContracts,
  getDiscoveryCacheKey,
  hasExplorerDiscovery,
  registryTokenDiscovery,
  getKnownTokensForChain,
} from "../tokens/index.js";
import { getCompoundV3Tokens } from "../defi/compound-v3.js";
import type { DiscoveredToken, TokenDiscovery } from "../tokens/index.js";
import { nextDiscoveryCursor, resolveLogPagination, resumeFromCursor, type LogCoverage } from "../tokens/log-pagination.js";
import {
  GeckoTerminalPriceSource,
  OnchainV3PriceSource,
  RealTPriceSource,
  sourcesUntil,
  type IntraScanCache,
  type PricingCache,
  type PricingSourceSet,
} from "../pricing/index.js";
import { confirmGtBatchPrices } from "../pricing/sources/geckoterminal.js";
import type { CacheStore } from "../cache/index.js";
import { DISCOVERY_CACHE_TTL_MS } from "../cache/index.js";
import type { BalanceDecision, BalanceSource } from "../balances/index.js";
import { staleBalanceFields } from "../balances/index.js";
import {
  effectiveLogScanWindow,
  normalizeEvmAddress,
  normalizeChainKey,
  roundMoney,
  pushBalanceDecisionError,
  liveVote,
  cacheEntry,
  type WalletAssetPrice,
  type EvmWalletToken,
  type EvmWalletAssets,
} from "./evm-types.js";
import { answeredLive, getRecentLogRange, headAnswersLive, readNativeBalance, canServeEmptyCache, readErc20Balance, isAbiWord } from "./evm-balances.js";
import { sharedPriceCache, defaultSources, priceNative, priceToken, priceCacheKey, onchainReader } from "./evm-pricing.js";
import { getWatchlistForChain } from "../tokens/watchlist.js";
import { WRONG_KNOWN_CONTRACTS } from "../tokens/registry.js";
import { findHeldWatchlistTokens, findStillHeldTokens, heldUnreadError } from "./evm-watchlist.js";
import { mapWithConcurrencyLimit } from "../concurrency.js";
import { cacheKey, isAtlasBalanceChain } from "@wcore/shared";
import type { RequestedTokenStatus } from "./types.js";

/** A zero is only "confirmed" when it comes from a reliable live read (never a cache or failed vote). */
function isReliableLiveDecision(decision: BalanceDecision): boolean {
  return !decision.degraded && decision.source !== "none" && decision.source !== "cache";
}

export function normalizeBalanceSelectorExtraArgs(args: string[] | undefined): string[] | null | undefined {
  if (args === undefined) return undefined;
  if (!Array.isArray(args)) return null;
  const out: string[] = [];
  for (const arg of args) {
    const hex = String(arg || "").replace(/^0x/i, "");
    if (/^[0-9a-fA-F]{64}$/.test(hex)) {
      out.push(`0x${hex.toLowerCase()}`);
      continue;
    }
    if (/^[0-9a-fA-F]{40}$/.test(hex)) {
      out.push(`0x${hex.toLowerCase().padStart(64, "0")}`);
      continue;
    }
    return null;
  }
  return out;
}

export function discoveredTokenVariantKey(token: Pick<DiscoveredToken, "contract" | "balanceSelector" | "balanceSelectorExtraArgs">): string {
  return `${token.contract.toLowerCase()}:${(token.balanceSelector || "").toLowerCase()}:${(token.balanceSelectorExtraArgs || []).join(",").toLowerCase()}`;
}

export function normalizeCachedDiscoveryTokens(tokens: unknown, errors: string[]): DiscoveredToken[] | undefined {
  if (!Array.isArray(tokens)) return undefined;
  const out: DiscoveredToken[] = [];
  for (const token of tokens as DiscoveredToken[]) {
    // Compound positions are rebuilt from Comet on every scan. Persisted V1
    // entries used the collateral asset as the call target and must not survive.
    if (token?.defi?.protocol === "compound-v3") continue;
    if (!token?.balanceSelector) {
      out.push(token);
      continue;
    }
    const extraArgs = normalizeBalanceSelectorExtraArgs(token.balanceSelectorExtraArgs);
    if (extraArgs === null) {
      errors.push(`[cache] invalid balance selector extra args skipped: ${token.symbol || token.contract}`);
      continue;
    }
    out.push({ ...token, ...(extraArgs !== undefined ? { balanceSelectorExtraArgs: extraArgs } : {}) });
  }
  return out;
}

export async function getEvmWalletAssets(
  address: string,
  chainKey: string,
  opts: {
    dispatcher?: RpcDispatcher;
    rpc?: EvmRpc;
    sources?: PricingSourceSet;
    sharedPriceCache?: PricingCache;
    tokenDiscovery?: TokenDiscovery;
    fxRate?: number;
    cache?: CacheStore;
    logBlockRange?: number;
    customTokens?: string[];
    /** Contracts the caller already shows: each is read again, or the scan says it is incomplete. */
    heldContracts?: string[];
    /** See DispatchOptions.ownedContracts. */
    ownedContracts?: string[];
    strictTokens?: boolean;
    intraScanCache?: IntraScanCache;
    forceRefresh?: boolean;
    /** Cancels the scan's outbound work; the caller's timeout stopped here before. */
    signal?: AbortSignal;
    /** See DispatchOptions.onChainAnswered. */
    onChainAnswered?: () => void;
  } = {},
): Promise<EvmWalletAssets> {
  const normalizedAddress = normalizeEvmAddress(address);
  if (!normalizedAddress) throw new Error("invalid EVM address");

  const key = normalizeChainKey(chainKey);
  const chain = getChain(key);
  if (!chain || chain.vm !== "EVM") throw new Error(`unsupported EVM chain: ${chainKey}`);
  // Zone ATLAS : son RPC renvoie toujours 0, le solde vient de engines/atlas.ts (dispatch).
  if (isAtlasBalanceChain(chain)) throw new Error(`ATLAS chain is not scanned by RPC: ${chainKey}`);

  const isDeepScan = opts.logBlockRange != null && opts.logBlockRange > 50_000;
  const rpcTimeout = isDeepScan ? 5000 : Number(chain.TIMEOUTS?.HTTP_MS ?? 2500);
  const rpc = opts.rpc ?? new EvmRpc(undefined, rpcTimeout);
  // Injected dispatchers are test/internal seams and own endpoint validation.
  const endpoints = opts.dispatcher
    ? getRpcEndpoints(key)
    : await getVerifiedEvmRpcEndpoints(key, { rpc, signal: opts.signal });
  const priceCache = opts.sharedPriceCache ?? sharedPriceCache;
  if (!endpoints.length) throw new Error(`no chain-verified RPC endpoints for ${key}`);

  const effectiveEndpoints = endpoints;

  const dispatcher = opts.dispatcher ?? new RpcDispatcher(undefined, {
    minRpcs: Number(chain.RPC?.CONSENSUS_MIN_RPCS ?? 2),
    maxRpcs: Number(chain.RPC?.CONSENSUS_MAX_RPCS ?? 3),
    timeoutMs: rpcTimeout,
    // The caller's timeout now reaches the RPC layer instead of stopping at this scan.
    signal: opts.signal,
  });

  const cache = opts.cache;
  const balanceCacheKey = `bal_cache:${key.toLowerCase()}:${normalizedAddress}`;
  if (cache && opts.forceRefresh) {
    await cache.delete(balanceCacheKey);
  }
  const sources = sourcesUntil(opts.sources ?? {
    ...defaultSources,
    geckoterminal: new GeckoTerminalPriceSource(priceCache),
    onchainV3: new OnchainV3PriceSource({ cache: priceCache, rpc: onchainReader(key, effectiveEndpoints, rpc, opts.signal) }),
    realt: new RealTPriceSource(cache),
  }, opts.signal);
  const tokenDiscovery = opts.tokenDiscovery ?? registryTokenDiscovery;
  if (!opts.fxRate) throw new Error("FX rate required in opts (use getEurUsdRate from ./fx.js)");
  const fxRate: number = opts.fxRate;
  const logBlockWindow = effectiveLogScanWindow(chain, opts.logBlockRange);
  const errors: string[] = [];

  const startTime = Date.now();
  const disableNative = chain.FLAGS?.DISABLE_NATIVE_BALANCE === true;

  // Negative cache: empty wallet/chain results are cached for a short TTL so
  // repeated scans of inactive (wallet, chain) pairs skip the full RPC cascade.
  const hasCustomTokens = (opts.customTokens?.length ?? 0) > 0;
  const emptyCacheKey = cache && !hasCustomTokens && !opts.heldContracts?.length && !opts.forceRefresh ? cacheKey("emptyWallet", { chainKey: key.toLowerCase(), address: normalizedAddress }) : undefined;
  if (cache && emptyCacheKey) {
    const cachedEmpty = await cache.get<{ chain: string; chainName: string; nativeSymbol: string; nativeLogo?: string }>(emptyCacheKey);
    if (cachedEmpty && await canServeEmptyCache(dispatcher, rpc, effectiveEndpoints, normalizedAddress, key, cache, disableNative)) {
      const scanMs = Date.now() - startTime;
      return {
        chain: cachedEmpty.chain,
        chainName: cachedEmpty.chainName,
        native: { symbol: cachedEmpty.nativeSymbol, balance: 0, priceEur: null, valueEur: null, logoUrl: cachedEmpty.nativeLogo },
        tokens: [],
        errors: ["[CACHED_EMPTY] wallet/chain has no assets within TTL"],
        totalValueEur: 0,
        scanMs,
        phases: { nativeMs: 0, discoveryMs: 0, balancesMs: 0, pricingMs: 0 },
        cacheStats: { hits: 1, misses: 0, stale: 0, skipped: 0 },
      };
    }
  }

  // Phase A (native) and Phase B (discovery) run in parallel — independent.
  const nativeStart = Date.now();
  const nativePromise: Promise<{ native: WalletAssetPrice; nativeMs: number; nativeRaw: bigint; nativeReadMs: number; nativePriceMs: number }> = (async () => {
    const nativeDecision = disableNative
      ? { raw: 0n, source: "none" as BalanceSource, confidence: 0, degraded: false, reason: "disabled", votes: [] }
      : await readNativeBalance(dispatcher, rpc, effectiveEndpoints, normalizedAddress, key, cache);
    const nativeBalance = nativeDecision.raw;
    pushBalanceDecisionError(errors, "native", nativeDecision);
    if (disableNative ? await headAnswersLive(dispatcher, rpc, effectiveEndpoints) : answeredLive(nativeDecision)) opts.onChainAnswered?.();
    const nativeReadMs = Date.now() - nativeStart;

    const nativePriceStart = Date.now();
    const native = { ...await priceNative(chain, nativeBalance, fxRate, sources, priceCache, errors, opts.intraScanCache, opts.forceRefresh), ...staleBalanceFields(nativeDecision) };
    return { native, nativeMs: Date.now() - nativeStart, nativeRaw: nativeBalance, nativeReadMs, nativePriceMs: Date.now() - nativePriceStart };
  })();

  // Read incremental discovery state. We merge cached tokens ourselves and
  // overwrite the cache atomically at the end of the scan, so we never delete
  // the cursor preemptively (a mid-scan failure would otherwise lose it).
  const discoveryKey = cache ? getDiscoveryCacheKey(normalizedAddress, key) : undefined;
  let cachedDiscoveryTokens: DiscoveredToken[] | undefined;
  let cachedLastBlock: number | undefined;
  if (cache && discoveryKey && !opts.tokenDiscovery) {
    try {
      const results = await cache.mget([discoveryKey, `${discoveryKey}:block`]);
      const cached = normalizeCachedDiscoveryTokens(results[0], errors);
      cachedDiscoveryTokens = cached && forgetWrongKnownContracts(key, cached);
      cachedLastBlock = results[1] as number | undefined;
    } catch { /* cache miss */ }
  }
  const hasCachedDiscovery = Array.isArray(cachedDiscoveryTokens);

  // Always include the local registry tokens (covers non-ERC-20 contracts that
  // need a custom balanceSelector and would otherwise be skipped). New registry
  // entries appear on the next scan without needing to bust the 24h discovery
  // cache. Existing entries are deduplicated against the discovered set below.
  if (!opts.tokenDiscovery) {
    const registryTokens = await getKnownTokensForChain(key);
    const merged = Array.isArray(cachedDiscoveryTokens) ? [...cachedDiscoveryTokens] : [];
    const seen = new Set(merged.map((t) => discoveredTokenVariantKey(t)));
    for (const t of registryTokens) {
      const k = discoveredTokenVariantKey(t);
      if (seen.has(k)) continue;
      merged.push(t);
      seen.add(k);
    }

    // v0.3.x: Compound V3 on-chain discoverer — enumerates cToken addresses per
    // collateral (via Comet.numAssets + getAssetInfo) and adds the borrow
    // position. Each cToken is unique per collateral type, so the
    // Portefeuille Crypto Details SUMPRODUCT lookup no longer collides.
    // CToken addresses are constant per market — cached 7 days to avoid
    // repeated on-chain calls on every scan (saves ~17 RPC calls/scan).
    try {
      const comp3 = await getCompoundV3Tokens(key, normalizedAddress, rpc, effectiveEndpoints, { cache });
      for (const t of comp3.tokens) {
        const k = discoveredTokenVariantKey(t);
        if (seen.has(k)) continue;
        merged.push(t);
        seen.add(k);
      }
      if (comp3.errors.length) errors.push(...comp3.errors.map((e) => `[compound-v3] ${e}`));
    } catch (e) {
      // Discoverer failure must not block the rest of the scan
      errors.push(`[compound-v3] discoverer failed: ${(e as Error).message}`);
    }

    cachedDiscoveryTokens = merged;
  }

  const discoveryStart = Date.now();
  const { chunkSize, maxBlocks } = resolveLogPagination(key);
  let logCoverage: LogCoverage | undefined;
  let logSearch = "log search: not completed, contracts: 0";
  let skippedBlocks = 0;
  const discoveryPromise: Promise<{ discovered: DiscoveredToken[]; discoveryMs: number; usedIncremental: boolean; currentBlock: number; failed?: boolean }> = (async () => {
    let discoveredTokens: DiscoveredToken[];
    let usedIncremental = false;
    let currentBlock = 0;
    if (opts.tokenDiscovery) {
      discoveredTokens = await tokenDiscovery.discoverTokensForWallet(normalizedAddress, key);
    } else {
      const logRange = await getRecentLogRange(dispatcher, rpc, effectiveEndpoints, logBlockWindow, errors, key, maxBlocks);
      currentBlock = parseInt(logRange.toBlock, 16) || 0;

      // Search the unseen delta, no more and no less, when a valid cursor exists.
      if (cachedLastBlock != null && hasCachedDiscovery && currentBlock > cachedLastBlock) {
        ({ fromBlock: logRange.fromBlock, skippedBlocks } = resumeFromCursor(cachedLastBlock, currentBlock, maxBlocks));
        usedIncremental = true;
      }

      discoveredTokens = await discoverTokensForWallet(normalizedAddress, key, {
        errors,
        // Bypass the discovery cache whenever we already hold cached tokens —
        // we merge them back below, regardless of whether the range is incremental.
        cache: hasCachedDiscovery ? undefined : cache,
        cacheKey: discoveryKey,
        retry: cache ? { cache, key: `${discoveryKey}:retry` } : undefined,
        logDiscovery: async () => {
          const logs = await discoverTokensByTransferLogs({
            address: normalizedAddress,
            endpoints: await getLogScanEndpoints(key, effectiveEndpoints, logRange.toBlock, { rpc, signal: opts.signal }),
            dispatcher,
            rpc,
            fromBlock: logRange.fromBlock,
            toBlock: logRange.toBlock,
            maxBlockRange: chunkSize,
            maxChunksPerDirection: Math.ceil(maxBlocks / chunkSize),
            skipped: { chainKey: key, blocks: skippedBlocks },
            signal: opts.signal,
          });
          logCoverage = logs.coverage;
          // Without a head block only the latest one is searched, with no coverage and no error: not complete.
          logSearch = `log search: ${logs.coverage?.complete && !logs.errors.length ? "complete" : "partial"}, contracts: ${logs.contracts.length}`;
          return logs;
        },
        explorerDiscovery: () => discoverTokensFromExplorer(normalizedAddress, key, undefined, cache, opts.signal),
        trustExplorerWhenClean: hasExplorerDiscovery(key),
        metadata: (contract) => getErc20Metadata({
          contract,
          endpoints,
          dispatcher,
          rpc,
          cache,
          chainKey: key,
          tokenDecimals: chain.RPC?.TOKEN_DECIMALS,
        }),
      });
    }
    return { discovered: discoveredTokens, discoveryMs: Date.now() - discoveryStart, usedIncremental, currentBlock };
  })().catch(() => {
    // As in the batch engine: what is already known is still read, and nothing is written over it.
    errors.push("discovery failed; using cached tokens");
    return { discovered: [], discoveryMs: Date.now() - discoveryStart, usedIncremental: false, currentBlock: 0, failed: true };
  });

  const readsWatchlist = !opts.tokenDiscovery && !(opts.strictTokens && opts.customTokens?.length);
  const [nativeResult, discoveryResult, heldWatchlist] = await Promise.all([
    nativePromise,
    discoveryPromise,
    readsWatchlist
      ? findHeldWatchlistTokens({ owner: normalizedAddress, chainKey: key, rpc, dispatcher, endpoints: effectiveEndpoints, errors })
      : [],
  ]);
  const native = nativeResult.native;
  const nativeMs = nativeResult.nativeMs;
  const nativeRaw = nativeResult.nativeRaw;
  const discoveryMs = discoveryResult.discoveryMs;
  const _usedIncremental = discoveryResult.usedIncremental;
  const currentBlock = discoveryResult.currentBlock;
  let discoveredTokens = discoveryResult.discovered;

  // Merge previously-cached tokens whenever any are present — independent of
  // whether the new fetch was incremental — so the union is always re-persisted.
  if (cachedDiscoveryTokens && cachedDiscoveryTokens.length > 0) {
    const seen = new Set(discoveredTokens.map((t) => discoveredTokenVariantKey(t)));
    for (const cached of cachedDiscoveryTokens) {
      if (!seen.has(discoveredTokenVariantKey(cached))) {
        // Skip stale UNKNOWN entries from before the metadata fix
        if (cached.symbol === "UNKNOWN" || cached.name === "Unknown Token") continue;
        discoveredTokens.push(cached);
        seen.add(discoveredTokenVariantKey(cached));
      }
    }
  }
  discoveredTokens = boundTokenList(key, discoveredTokens, errors);
  // Fire-and-forget cache + cursor refresh — the caller doesn't consume the
  // result. Reuses the toBlock already fetched by getRecentLogRange — no
  // extra blockNumber RPC. Awaiting these added ~4-8ms (2 × Redis RTT) on
  // every scan response for no benefit.
  if (cache && discoveryKey && !opts.tokenDiscovery && !discoveryResult.failed) {
    cache.set(discoveryKey, discoveredTokens, DISCOVERY_CACHE_TTL_MS).catch(() => { /* discovery cache write failed */ });
    // Le curseur ne dépasse jamais le dernier bloc couvert sans trou : la lecture suivante reprend les autres.
    const nextCursor = nextDiscoveryCursor({ currentBlock, cachedLastBlock, coverage: logCoverage });
    if (nextCursor !== undefined) {
      cache.set(`${discoveryKey}:block`, nextCursor, DISCOVERY_CACHE_TTL_MS).catch(() => { /* cursor write failed */ });
    }
  }
  // Added after the memory is written: a correction of the watchlist must apply at the next reading.
  const discoveredContracts = new Set(discoveredTokens.map((t) => t.contract.toLowerCase()));
  discoveredTokens = [...discoveredTokens, ...heldWatchlist.filter((t) => !discoveredContracts.has(t.contract))];

  const tokens: EvmWalletToken[] = [];
  const seenContracts = new Map<string, DiscoveredToken>();
  // Skip native precompile addresses that duplicate the native balance, plus any
  // contract the chain declares as a native alias (FLAGS.EXCLUDE_CONTRACTS —
  // e.g. Arc: the 6-dec ERC-20 USDC interface shares the 18-dec native balance,
  // and the EIP-7708 system emitter logs native transfers without being an ERC-20).
  const SKIP_NATIVE_PRECOMPILES = new Set([
    "0x0000000000000000000000000000000000001010", // POL/MATIC precompile (Polygon)
    "0x471ece3750da237f93b8e339c536989b8978a438", // CELO native token (Celo)
  ]);
  const chainNativeAliases = chain.FLAGS?.EXCLUDE_CONTRACTS;
  if (Array.isArray(chainNativeAliases)) {
    for (const alias of chainNativeAliases) {
      const normalized = alias ? normalizeEvmAddress(String(alias)) : null;
      if (normalized) SKIP_NATIVE_PRECOMPILES.add(normalized);
    }
  }
  const strictTokenSet = opts.strictTokens && opts.customTokens?.length
    ? new Set(opts.customTokens.map((ct) => ct.trim().toLowerCase()).filter((ct) => /^0x[0-9a-f]{40}$/.test(ct)))
    : null;
  if (opts.heldContracts?.length && !strictTokenSet) {
    const read = new Set([
      ...discoveredTokens.map((t) => t.contract.toLowerCase()), ...(readsWatchlist ? getWatchlistForChain(key) : []).map((t) => t.contract),
      ...(opts.customTokens ?? []).map((ct) => ct.trim().toLowerCase()), ...SKIP_NATIVE_PRECOMPILES, ...(WRONG_KNOWN_CONTRACTS[key] ?? []),
    ]);
    const contracts = [...new Set(opts.heldContracts.map((contract) => contract.trim().toLowerCase()))]
      .filter((contract) => /^0x[0-9a-f]{40}$/.test(contract) && !read.has(contract));
    discoveredTokens.push(...await findStillHeldTokens({
      owner: normalizedAddress, chainKey: key, rpc, dispatcher, endpoints: effectiveEndpoints, errors, contracts,
      metadata: (contract) => getErc20Metadata({ contract, endpoints, dispatcher, rpc, cache, chainKey: key, tokenDecimals: chain.RPC?.TOKEN_DECIMALS }),
    }));
  }
  const filteredTokens = discoveredTokens.filter(t => {
    const contract = t.contract.toLowerCase();
    if (SKIP_NATIVE_PRECOMPILES.has(contract)) return false;
    return !strictTokenSet || strictTokenSet.has(contract);
  });
  for (const t of filteredTokens) seenContracts.set(t.contract.toLowerCase(), t);

  // Explicit outcome per requested custom token. Starts "unknown" and becomes "held"/"zero"
  // only when its balance read actually lands, so a failed read is never mistaken for a sale.
  const requestedStatus = new Map<string, RequestedTokenStatus>();
  for (const ct of opts.customTokens ?? []) {
    const addr = String(ct).trim().toLowerCase();
    if (!addr || requestedStatus.has(addr)) continue;
    const unsupported = !/^0x[0-9a-f]{40}$/.test(addr) || SKIP_NATIVE_PRECOMPILES.has(addr);
    requestedStatus.set(addr, {
      contract: addr, status: "unknown", reason: unsupported ? "unsupported_contract" : "not_read",
      ...(seenContracts.get(addr)?.nonFungible ? { nonFungible: true as const } : {}),
    });
  }
  /** Same outcome for each contract the caller already shows and that the usual reading asks for. */
  const heldStatus = new Map<string, RequestedTokenStatus>();
  const recordRequested = (contract: string, balance: number, reliable: boolean, reason: string) => {
    for (const status of [requestedStatus, heldStatus]) recordOutcome(status.get(contract.toLowerCase()), balance, reliable, reason);
  };
  const recordOutcome = (entry: RequestedTokenStatus | undefined, balance: number, reliable: boolean, reason: string) => {
    // A positive read is final: a second variant of the same contract never downgrades it.
    if (!entry || entry.status === "held") return;
    if (balance > 0) {
      entry.status = "held";
      entry.reason = reason;
    } else if (reliable) {
      // Every variant must read zero: an unread or failed variant keeps the token unknown.
      if (entry.status === "unknown" && entry.reason !== "not_read") return;
      entry.status = "zero";
      entry.reason = reason;
    } else {
      entry.status = "unknown";
      entry.reason = reason;
    }
  };

  // Add custom tokens (user-provided contract addresses)
  if (opts.customTokens) {
    // Lectures de metadonnees en parallele par groupes : une lecture sans cache (jeton dont
    // symbol/name/decimals echouent, jamais mis en cache) coute plusieurs secondes, et la
    // boucle sequentielle d'origine portait le scan de Gnosis a ~19 s, trop pres des 30 s de la
    // fonction personnalisee du classeur (30/11/2026). Application des resultats dans l'ordre d'origine.
    const CUSTOM_META_CONCURRENCY = 8;
    const pending: Array<{ addr: string; existing: DiscoveredToken | undefined }> = [];
    const queued = new Set<string>();
    for (const ct of opts.customTokens) {
      const addr = ct.trim().toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(addr) || SKIP_NATIVE_PRECOMPILES.has(addr)) continue;
      const existing = seenContracts.get(addr);
      if (existing?.symbol && existing.name) continue;
      if (queued.has(addr)) continue;
      queued.add(addr);
      pending.push({ addr, existing });
    }
    const metaResults: Array<Awaited<ReturnType<typeof getErc20Metadata>>> = [];
    for (let i = 0; i < pending.length; i += CUSTOM_META_CONCURRENCY) {
      const group = pending.slice(i, i + CUSTOM_META_CONCURRENCY);
      metaResults.push(...await Promise.all(group.map(({ addr }) => getErc20Metadata({
        contract: addr,
        endpoints,
        dispatcher,
        rpc,
        cache,
        chainKey: key,
        tokenDecimals: chain.RPC?.TOKEN_DECIMALS,
      }))));
    }
    for (let pi = 0; pi < pending.length; pi++) {
      const { addr } = pending[pi]!;
      const meta = metaResults[pi]!;
      const existing = seenContracts.get(addr);
      const customDecimals = chain.RPC?.TOKEN_DECIMALS?.[addr] != null ? chain.RPC.TOKEN_DECIMALS[addr] : 18;
      if (meta.token) {
        if (existing) {
          Object.assign(existing, meta.token);
        } else {
          discoveredTokens.push(meta.token);
          filteredTokens.push(meta.token);
          seenContracts.set(addr, meta.token);
        }
      } else if (!existing) {
        const t: DiscoveredToken = { contract: addr, symbol: "CUSTOM", name: addr.slice(0, 10), decimals: customDecimals, source: "indexer" };
        discoveredTokens.push(t);
        filteredTokens.push(t);
        seenContracts.set(addr, t);
      }
    }
  }

  // Balance no-TX shortcut: if no tokens were discovered/added and we have a cached
  // balance from a previous scan, return the cached balances immediately without RPC calls.
  // The cache TTL (1h) acts as the "no activity" window — if the user had activity,
  // the next scan after TTL expiry will do a full scan.
  const BALANCE_CACHE_TTL_MS = 3600_000;
  const hasNoNewTokens = discoveredTokens.length === 0 && !hasCustomTokens;
  if (cache && hasNoNewTokens && !opts.forceRefresh) {
    try {
      const cachedBal = await cache.get<{
        nativeBalance: string;
        nativePriceEur: number | null;
        tokens?: unknown[];
        block: number;
        ts: number;
      }>(balanceCacheKey);

      // Kept tokens that this reading no longer finds contradict "no activity": they may have been sold.
      if (cachedBal && !cachedBal.tokens?.length && (Date.now() - cachedBal.ts) < BALANCE_CACHE_TTL_MS) {
        const scanMs = Date.now() - startTime;
        const nd = Number(chain.CHAIN?.NATIVE_DECIMALS ?? 18);
        const nb = Number(formatUnits(BigInt(cachedBal.nativeBalance), nd));
        const totalValueEur = cachedBal.nativePriceEur != null ? nb * cachedBal.nativePriceEur : 0;
        return {
          chain: key.toLowerCase(),
          chainName: String(chain.CHAIN?.NAME ?? key),
          native: { symbol: native.symbol, logoUrl: native.logoUrl, balance: nb, priceEur: cachedBal.nativePriceEur, valueEur: cachedBal.nativePriceEur != null ? roundMoney(nb * cachedBal.nativePriceEur) : null },
          tokens: [],
          // "No new token" comes from this reading's search: what it could not cover still stands.
          errors: [...errors, "[BAL_CACHE] No activity since last scan"],
          totalValueEur: roundMoney(totalValueEur),
          scanMs,
          phases: { nativeMs: 0, discoveryMs: 0, balancesMs: 0, pricingMs: 0 },
          cacheStats: { hits: 1, misses: 0, stale: 0, skipped: 0 },
        };
      }
    } catch { /* balance cache miss or error — proceed with full scan */ }
  }

  if (!strictTokenSet) {
    const shown = new Set((opts.heldContracts ?? []).map((contract) => contract.trim().toLowerCase()));
    for (const { contract } of filteredTokens) {
      const addr = contract.toLowerCase();
      if (shown.has(addr) && !requestedStatus.has(addr)) heldStatus.set(addr, { contract: addr, status: "unknown", reason: "not_read" });
    }
  }

  // Phase 1: Batch all balanceOf calls via Multicall3 (1 RPC instead of N).
  // Tokens with a custom balanceSelector (non-standard ERC-20) are read
  // per-token after the multicall phase.
  const balancesStart = Date.now();
  const standardTokens = filteredTokens.filter((t) => !t.balanceSelector);
  const customSelectorTokens = filteredTokens.filter((t) => !!t.balanceSelector);
  const balanceCalls: MulticallCall[] = standardTokens.map((t) => ({
    target: t.contract,
    callData: encodeBalanceOf(normalizedAddress),
  }));
  const balanceResults = balanceCalls.length > 0
    ? await multicall(rpc, dispatcher, effectiveEndpoints, balanceCalls)
    : [];

  // Phase 1.5: Re-batch Multicall3 misses once before falling back to per-token
  // consensus reads. The fallback path is ~3 RPC calls per missed token, so on
  // chains where Multicall3 returns partial failures (RPC throttle, transient
  // revert) a single retry-batch saves up to N*3 RPCs.
  if (balanceResults.length > 0) {
    const missIndices: number[] = [];
    for (let i = 0; i < balanceResults.length; i++) {
      const r = balanceResults[i];
      if (!r || !r.success || !r.returnData || !isAbiWord(r.returnData)) missIndices.push(i);
    }
    if (missIndices.length > 0 && missIndices.length < balanceResults.length) {
      const retryCalls = missIndices.map((idx) => balanceCalls[idx]!);
      try {
        const retry = await multicall(rpc, dispatcher, effectiveEndpoints, retryCalls);
        for (let i = 0; i < missIndices.length; i++) {
          const r = retry[i];
          if (r?.success && r.returnData && isAbiWord(r.returnData)) {
            balanceResults[missIndices[i]!] = r;
          }
        }
      } catch { /* retry failed → originals stay, per-token fallback handles them */ }
    }
  }

  // Phase 2: Decode + filter > 0, with per-token fallback if multicall result failed.
  // Standard tokens use multicall + indexed balanceResults; custom-selector
  // tokens are read per-token with their custom selector.
  const withBalances: Array<{ known: DiscoveredToken; balance: number; stale: ReturnType<typeof staleBalanceFields> }> = [];
  const BALANCE_FALLBACK_CONCURRENCY = 10;
  for (let i = 0; i < standardTokens.length; i += BALANCE_FALLBACK_CONCURRENCY) {
    const group = standardTokens.slice(i, i + BALANCE_FALLBACK_CONCURRENCY);
    const resolved = await Promise.all(group.map(async (known, offset) => {
      const result = balanceResults[i + offset];
      let raw: bigint;
      let reliable: boolean;
      let reason = "multicall";
      let stale: ReturnType<typeof staleBalanceFields> = {};
      if (result?.success && result.returnData && isAbiWord(result.returnData)) {
        try {
          raw = decodeUint256(result.returnData);
          reliable = true;
          if (cache) {
            const decision: BalanceDecision = {
              raw,
              source: "multicall",
              confidence: 0.9,
              degraded: false,
              reason: "live_consensus",
              votes: [liveVote("multicall", raw, true, 0.9)],
            };
            const tcKey = `token:${key.toLowerCase()}:${known.contract.toLowerCase()}:${normalizedAddress}`;
            cache.set(tcKey, cacheEntry(decision), 3600_000).catch(() => {});
          }
        } catch {
          const ercDecision = await readErc20Balance(dispatcher, rpc, effectiveEndpoints, known.contract, normalizedAddress, key, cache);
          if (ercDecision.skipped) {
            recordRequested(known.contract, 0, false, ercDecision.decision.reason);
            return null;
          }
          raw = ercDecision.decision.raw;
          reliable = isReliableLiveDecision(ercDecision.decision) && ercDecision.wellFormed === true;
          reason = ercDecision.decision.reason;
          stale = staleBalanceFields(ercDecision.decision);
          pushBalanceDecisionError(errors, known.symbol, ercDecision.decision);
        }
      } else {
        const ercDecision = await readErc20Balance(dispatcher, rpc, effectiveEndpoints, known.contract, normalizedAddress, key, cache);
        if (ercDecision.skipped) {
          recordRequested(known.contract, 0, false, ercDecision.decision.reason);
          return null;
        }
        raw = ercDecision.decision.raw;
        reliable = isReliableLiveDecision(ercDecision.decision) && ercDecision.wellFormed === true;
        reason = ercDecision.decision.reason;
        stale = staleBalanceFields(ercDecision.decision);
        pushBalanceDecisionError(errors, known.symbol, ercDecision.decision);
      }
      const explicitDecimals = chain.RPC?.TOKEN_DECIMALS?.[known.contract.toLowerCase()];
      const effectiveDecimals = explicitDecimals != null ? explicitDecimals : known.decimals;
      const balance = formatUnits(raw, effectiveDecimals);
      recordRequested(known.contract, balance, reliable, reason);
      return balance > 0 ? { known, balance, stale } : null;
    }));
    for (const item of resolved) {
      if (item) withBalances.push(item);
    }
  }

  // Custom-selector tokens: per-token balance read with their own selector
  for (let i = 0; i < customSelectorTokens.length; i += BALANCE_FALLBACK_CONCURRENCY) {
    const group = customSelectorTokens.slice(i, i + BALANCE_FALLBACK_CONCURRENCY);
    const resolved = await Promise.all(group.map(async (known) => {
      const ercDecision = await readErc20Balance(
        dispatcher, rpc, effectiveEndpoints, known.contract, normalizedAddress, key, cache, known.balanceSelector,
        known.balanceSelectorExtraArgs,
      );
      if (ercDecision.skipped) {
        recordRequested(known.contract, 0, false, ercDecision.decision.reason);
        return null;
      }
      const raw = ercDecision.decision.raw;
      pushBalanceDecisionError(errors, known.symbol, ercDecision.decision);
      const explicitDecimals = chain.RPC?.TOKEN_DECIMALS?.[known.contract.toLowerCase()];
      const effectiveDecimals = explicitDecimals != null ? explicitDecimals : known.decimals;
      const balance = formatUnits(raw, effectiveDecimals);
      recordRequested(known.contract, balance, isReliableLiveDecision(ercDecision.decision) && ercDecision.wellFormed === true, ercDecision.decision.reason);
      return balance > 0 ? { known, balance, stale: staleBalanceFields(ercDecision.decision) } : null;
    }));
    for (const item of resolved) {
      if (item) withBalances.push(item);
    }
  }

  const unreadHeld = [...heldStatus.values()].filter(({ status }) => status === "unknown").length;
  if (unreadHeld > 0) errors.push(heldUnreadError(unreadHeld));

  const balancesMs = Date.now() - balancesStart;

  // Is « No tokens found » ever wrong? The balances just read on chain are the reference (counts only).
  if (errors.some((error) => error.startsWith("explorer API No tokens found"))) {
    const held = withBalances.filter(({ known, stale }) => !known.balanceSelector && !stale.balanceStale).length;
    console.log(`[explorer-check] ${key} explorer says empty, tokens held: ${held}, ${logSearch}`);
  }

  // Phase 3: Price tokens (GT bulk pre-fetch + per-token cascade in groups)
  const pricingStart = Date.now();

  // Bulk pre-fetch DefiLlama prices (1 HTTP for N tokens). Hits before GT/dex per-token,
  // so a cache hit on llama-batch short-circuits the entire cascade for that token.
  const livePrefetchedPriceContracts = new Set<string>();
  const skipBulkLlama = chain.CHAIN?.SKIP_LLAMA_BATCH === true || chain.key === "GNOSIS";
  // Skip Gnosis — RealT tokens need the dedicated realtoken.community API
  const skipBulkGt = chain.key === "GNOSIS";
  const bulkContracts = withBalances.map((item) => item.known.contract);

  // These are two independent single-HTTP prefetches that were awaited one after the
  // other, so every scan paid both latencies in a row. They are issued together;
  // GeckoTerminal only prices what DefiLlama does not.
  const llamaSlug = String(chain.CHAIN?.LLAMA_CHAIN_SLUG ?? chain.CHAIN?.DEX_SLUG ?? "");
  const gtNetwork = String(chain.CHAIN?.GT_NETWORK ?? chain.CHAIN?.DEX_SLUG ?? chain.key);
  const wantLlama = !skipBulkLlama && bulkContracts.length > 0 && typeof sources.defillama.batchTokenPrices === "function" && !!llamaSlug;
  const wantGt = !skipBulkGt && bulkContracts.length > 0 && typeof sources.geckoterminal.batchTokenPrices === "function";

  const [llamaBatch, gtBatch] = await Promise.all([
    wantLlama
      // Each keeps its own catch: one batch failing must still degrade only its own
      // source to the per-token cascade, never the other's.
      ? sources.defillama.batchTokenPrices!(llamaSlug, bulkContracts).catch(() => null)
      : Promise.resolve(null),
    wantGt
      ? sources.geckoterminal.batchTokenPrices!(gtNetwork, bulkContracts).catch(() => null)
      : Promise.resolve(null),
  ]);

  const applyBulkPrices = (batch: Map<string, number> | null | undefined, source: string) => {
    if (!(batch instanceof Map) || batch.size === 0) return;
    const nowMs = Date.now();
    for (const [contract, priceUsd] of batch) {
      const priceEur = roundPrice(priceUsd * fxRate);
      if (priceEur > 0) {
        priceCache.setPrice(priceCacheKey(chain, String(contract)), { priceEur, ts: nowMs, source });
        livePrefetchedPriceContracts.add(String(contract).toLowerCase());
      }
    }
  };

  applyBulkPrices(llamaBatch, "llama-batch");
  applyBulkPrices(await confirmGtBatchPrices(gtNetwork, gtBatch, llamaBatch, priceCache), "gt-batch");

  const ownedContracts = new Set((opts.ownedContracts ?? opts.customTokens ?? []).map((contract) => contract.trim().toLowerCase()));
  const PRICE_CONCURRENCY = 10;
  tokens.push(...await mapWithConcurrencyLimit(withBalances, PRICE_CONCURRENCY, async ({ known, balance, stale }) => ({
    ...await priceToken(chain, known, balance, fxRate, sources, priceCache, cache, errors, opts.intraScanCache, opts.forceRefresh && !livePrefetchedPriceContracts.has(known.contract.toLowerCase()), ownedContracts.has(known.contract.toLowerCase())),
    ...stale,
    ...(known.nonFungible ? { nonFungible: true } : {}),
  })));
  const pricingCut = opts.signal?.aborted === true;
  if (pricingCut) errors.push(`[DEGRADED] ${key.toLowerCase()} pricing stopped: the caller has left`);
  const pricingMs = Date.now() - pricingStart;

  const totalValueEur = roundMoney(
    (native.valueEur ?? 0) + tokens.reduce((sum, token) => sum + (token.valueEur ?? 0), 0),
  );

  const scanMs = Date.now() - startTime;

  // Persist negative cache only when scan was completely clean (no errors at all)
  // and wallet truly has nothing on this chain. Any error — degraded, consensus,
  // discovery, RPC failure — means the scan may be incomplete and the wallet might
  // not actually be empty.
  if (cache && emptyCacheKey && native.balance === 0 && tokens.length === 0 && errors.length === 0) {
    const EMPTY_TTL_MS = 10 * 60 * 1000;
    await cache.set(emptyCacheKey, {
      chain: chain.key.toLowerCase(),
      chainName: String(chain.CHAIN?.NAME ?? chain.key),
      nativeSymbol: native.symbol,
      nativeLogo: native.logoUrl,
    }, EMPTY_TTL_MS);
  }

  // Fire-and-forget: cache balances for no-TX shortcut on next scan
  const hasUnavailableBalance = errors.some((error) => error.includes("balance unavailable"));
  // A balance taken from the cache after a failed live read must not come back as a
  // fresh one through the no-activity shortcut, without its balanceStale mark.
  const hasStaleBalance = native.balanceStale === true || tokens.some((token) => token.balanceStale === true);
  if (cache && !hasCustomTokens && !hasUnavailableBalance && !hasStaleBalance && !pricingCut) {
    cache.set(balanceCacheKey, {
      nativeBalance: String(nativeRaw),
      nativePriceEur: native.priceEur,
      tokens: tokens.map(t => ({ contract: t.contract, symbol: t.symbol, name: t.name, balance: String(t.balance), decimals: t.decimals, priceEur: t.priceEur })),
      block: currentBlock || 0,
      ts: Date.now(),
    }, BALANCE_CACHE_TTL_MS).catch(() => {});
  }

  return {
    chain: chain.key.toLowerCase(),
    chainName: String(chain.CHAIN?.NAME ?? chain.key),
    native,
    tokens,
    errors,
    totalValueEur,
    scanMs,
    phases: { nativeMs, nativeReadMs: nativeResult.nativeReadMs, nativePriceMs: nativeResult.nativePriceMs, discoveryMs, balancesMs, pricingMs },
    cacheStats: { hits: 0, misses: 0, stale: 0, skipped: 0 },
    ...(requestedStatus.size > 0 ? { requestedTokens: [...requestedStatus.values()] } : {}),
  };
}

function roundPrice(value: number): number {
  return Math.round(value * 1_000_000_000_000) / 1_000_000_000_000;
}
