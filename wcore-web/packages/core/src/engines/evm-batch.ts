import { getChain } from "../chains/index.js";
import { EvmRpc, RpcDispatcher, multicall, type MulticallCall, type MulticallResult } from "../rpc/index.js";
import { getLogScanEndpoints, getRpcEndpoints, getVerifiedEvmRpcEndpoints } from "../rpc/endpoints.js";
import {
  decodeUint256,
  discoverTokensByTransferLogs,
  boundTokenList,
  discoverTokensForWallet,
  discoverTokensFromExplorer,
  encodeBalanceOf,
  encodeCustomBalanceCall,
  formatUnits,
  getErc20Metadata,
  forgetWrongKnownContracts,
  getDiscoveryCacheKey,
  getKnownTokensForChain,
  hasExplorerDiscovery,
} from "../tokens/index.js";
import type { DiscoveredToken, TokenDiscovery } from "../tokens/index.js";
import { nextDiscoveryCursor, resolveLogPagination, resumeFromCursor, type LogCoverage } from "../tokens/log-pagination.js";
import { getCompoundV3Tokens } from "../defi/index.js";
import {
  type IntraScanCache,
  type PricingCache,
  type PricingSourceSet,
  holdingValue,
  sourcesUntil,
} from "../pricing/index.js";
import type { CacheStore } from "../cache/index.js";
import { DISCOVERY_CACHE_TTL_MS } from "../cache/index.js";
import type { BalanceDecision, BalanceSource } from "../balances/index.js";
import { staleBalanceFields } from "../balances/index.js";
import type { CacheStats } from "./types.js";
import {
  effectiveLogScanWindow,
  normalizeEvmAddress,
  normalizeChainKey,
  roundMoney,
  getNativeLogo,
  liveVote,
  cacheEntry,
  pushBalanceDecisionError,
  type EvmWalletToken,
  type EvmWalletAssets,
} from "./evm-types.js";
import { answeredLive, getRecentLogRange, headAnswersLive, readNativeBalance, canServeEmptyCache, readErc20Balance, isAbiWord } from "./evm-balances.js";
import { sharedPriceCache, buildSources, priceNative, priceToken, priceCacheKey } from "./evm-pricing.js";
import { confirmGtBatchPrices } from "../pricing/sources/geckoterminal.js";
import { findHeldWatchlistTokens } from "./evm-watchlist.js";
import { mapWithConcurrencyLimit } from "../concurrency.js";
import { cacheKey, isAtlasBalanceChain } from "@wcore/shared";

// ÔöÇÔöÇÔöÇ Multi-Wallet Batch Scan ÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇ

// Some EVM chains expose their native balance through precompile-like ERC-20
// addresses. They duplicate the native row and must not be shown as tokens.
const SKIP_NATIVE_PRECOMPILES = new Set([
  "0x0000000000000000000000000000000000001010", // POL/MATIC precompile (Polygon)
  "0x471ece3750da237f93b8e339c536989b8978a438", // CELO native token (Celo)
]);

function tokenVariantKey(token: Pick<DiscoveredToken, "contract" | "balanceSelector" | "balanceSelectorExtraArgs">): string {
  return `${token.contract.toLowerCase()}:${token.balanceSelector || ""}:${(token.balanceSelectorExtraArgs || []).join(",")}`;
}

function tokenBalanceCacheKey(chainKey: string, token: DiscoveredToken, owner: string): string {
  const base = `token:${chainKey.toLowerCase()}:${token.contract.toLowerCase()}`;
  if (!token.balanceSelector) return `${base}:${owner}`;
  return `${base}:${token.balanceSelector.toLowerCase()}:${(token.balanceSelectorExtraArgs || []).join(",").toLowerCase()}:${owner}`;
}

export interface EvmWalletsAssetsResult {
  wallets: Array<{ address: string; assets: EvmWalletAssets }>;
  cacheStats: CacheStats;
}

/**
 * Scan multiple wallets on the same chain in a single pass.
 * Key optimization: ONE Multicall3 call for ALL wallets ├ù ALL tokens
 * instead of N separate multicall batches.
 */
export async function getEvmWalletsAssets(
  addresses: string[],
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
    strictTokens?: boolean;
    intraScanCache?: IntraScanCache;
    forceRefresh?: boolean;
    signal?: AbortSignal;
    /** See DispatchOptions.onChainAnswered. */
    onChainAnswered?: () => void;
  } = {},
): Promise<EvmWalletsAssetsResult> {
  const key = normalizeChainKey(chainKey);
  const chain = getChain(key);
  if (!chain || chain.vm !== "EVM") throw new Error(`unsupported EVM chain: ${chainKey}`);
  // Zone ATLAS : son RPC renvoie toujours 0, le solde vient de engines/atlas.ts (dispatch).
  if (isAtlasBalanceChain(chain)) throw new Error(`ATLAS chain is not scanned by RPC: ${chainKey}`);

  const isDeepScan = opts.logBlockRange != null && opts.logBlockRange > 50_000;
  const rpcTimeout = isDeepScan ? 5000 : Number(chain.TIMEOUTS?.HTTP_MS ?? 2500);
  const rpc = opts.rpc ?? new EvmRpc(undefined, rpcTimeout);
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
    // The batch timeout now reaches the RPC layer instead of stopping at this scan.
    signal: opts.signal,
  });

  const normalizedAddresses = addresses.map(a => normalizeEvmAddress(a)).filter(Boolean) as string[];
  if (!normalizedAddresses.length) throw new Error("no valid EVM addresses");
  if (opts.cache && opts.forceRefresh) {
    await Promise.all(normalizedAddresses.map((address) =>
      opts.cache!.delete(`bal_cache:${key.toLowerCase()}:${address}`),
    ));
  }

  const t0 = Date.now();
  const cacheStats: CacheStats = { hits: 0, misses: 0, stale: 0, skipped: 0 };
  const disableNative = chain.FLAGS?.DISABLE_NATIVE_BALANCE === true;
  // Chain-declared native aliases (FLAGS.EXCLUDE_CONTRACTS) extend the historical
  // precompile list: they duplicate the native row and must not be priced as tokens.
  const excludedContracts = new Set<string>(SKIP_NATIVE_PRECOMPILES);
  const chainNativeAliases = chain.FLAGS?.EXCLUDE_CONTRACTS;
  if (Array.isArray(chainNativeAliases)) {
    for (const alias of chainNativeAliases) {
      const normalized = alias ? normalizeEvmAddress(String(alias)) : null;
      if (normalized) excludedContracts.add(normalized);
    }
  }

  // Usual log window, within what one reading may search on this chain (resolveLogPagination).
  // Called once per chain ÔÇö the block number is cached for 30s across wallets.
  const logBlockWindow = effectiveLogScanWindow(chain, opts.logBlockRange);
  const { chunkSize, maxBlocks } = resolveLogPagination(key);
  const logRangeErrors: string[] = [];
  const logRange = await getRecentLogRange(dispatcher, rpc, effectiveEndpoints, logBlockWindow, logRangeErrors, key, maxBlocks);
  const currentBlock = parseInt(logRange.toBlock, 16) || 0;
  const pricingErrors: string[] = [];
  const walletErrors: Map<string, string[]> = new Map();
  let compoundTokens: DiscoveredToken[] = [];
  let compoundErrors: string[] = [];
  if (!opts.tokenDiscovery) {
    try {
      const compound = await getCompoundV3Tokens(key, normalizedAddresses[0]!, rpc, effectiveEndpoints, { cache: opts.cache, signal: opts.signal });
      compoundTokens = compound.tokens;
      compoundErrors = compound.errors;
    } catch (error) {
      compoundErrors = [`Compound V3 discovery failed: ${error instanceof Error ? error.message : String(error)}`];
    }
  }

  // Step 1: Parallel discovery for all wallets.
  // Uses per-wallet discovery cache + incremental cursor + negative cache
  // to avoid re-scanning the full block history on every batch call.
  // Each wallet's discovery already issues up to LOG_CHUNK_CONCURRENCY log calls per
  // transfer topic, so running every wallet at once put ten times the wallet count of
  // concurrent eth_getLogs on one endpoint pool: a twenty-address batch meant two
  // hundred, which free-tier RPCs answer with rate limits rather than data. Walking the
  // wallets in small groups keeps the burst bounded whatever the batch size.
  const DISCOVERY_WALLET_CONCURRENCY = 3;
  let logEndpoints: Promise<string[]> | undefined;
  const discoverForAddress = (
    (async (addr: string) => {
      const wErrors: string[] = [];

      // Negative cache: skip RPC entirely for known-empty (wallet, chain) pairs
      const hasCustomTokens = (opts.customTokens?.length ?? 0) > 0;
      const emptyCacheKey = opts.cache && !hasCustomTokens && !opts.forceRefresh ? cacheKey("emptyWallet", { chainKey: key.toLowerCase(), address: addr }) : undefined;
      if (opts.cache && emptyCacheKey) {
        try {
          const cachedEmpty = await opts.cache.get<unknown>(emptyCacheKey);
          if (cachedEmpty && await canServeEmptyCache(dispatcher, rpc, effectiveEndpoints, addr, key, opts.cache, disableNative)) {
            cacheStats.hits++;
            walletErrors.set(addr, ["[CACHED_EMPTY] wallet/chain has no assets within TTL"]);
            return { address: addr, tokens: [] as DiscoveredToken[], nativeSymbol: chain.CHAIN?.NATIVE_SYMBOL ?? "NATIVE", nativeLogo: getNativeLogo(chain), isEmpty: true, _empty: true };
          }
        } catch { /* cache miss ÔÇö proceed with discovery */ }
      }

      // Read discovery cache (tokens + block cursor) for incremental scanning.
      // Skip when tokenDiscovery is provided (tests, custom providers) ÔÇö same guard as single-wallet path.
      const discoveryCacheKey = opts.cache && !opts.tokenDiscovery ? getDiscoveryCacheKey(addr, key) : undefined;
      let cachedTokens: DiscoveredToken[] | undefined;
      let cachedBlock: number | undefined;
      if (opts.cache && discoveryCacheKey) {
        try {
          const results = await opts.cache.mget([discoveryCacheKey, `${discoveryCacheKey}:block`]);
          cachedTokens = Array.isArray(results[0]) ? forgetWrongKnownContracts(key, results[0] as DiscoveredToken[]) : undefined;
          cachedBlock = (results[1] ?? undefined) as number | undefined;
        } catch { /* cache miss */ }
      }
      const hasCachedDiscovery = Array.isArray(cachedTokens);

      // Search the unseen delta, no more and no less, when a valid cursor exists
      const { fromBlock, skippedBlocks } = cachedBlock != null && hasCachedDiscovery && currentBlock > cachedBlock
        ? resumeFromCursor(cachedBlock, currentBlock, maxBlocks)
        : { fromBlock: logRange.fromBlock, skippedBlocks: 0 };
      let logCoverage: LogCoverage | undefined;

      // Fire-and-forget: write discovery cache + cursor in background.
      // Only when NOT using tokenDiscovery (aligned with single-wallet path guard).
      const writeDiscoveryCache = (finalTokens: DiscoveredToken[], discoveryFailed = false) => {
        if (opts.cache && discoveryCacheKey && !opts.tokenDiscovery) {
          opts.cache.set(discoveryCacheKey, finalTokens, DISCOVERY_CACHE_TTL_MS).catch(() => {});
          // Jamais au-delà du dernier bloc couvert sans trou, rien après un échec : la lecture suivante reprend
          // les blocs que personne n'a parcourus.
          const nextCursor = discoveryFailed
            ? undefined
            : nextDiscoveryCursor({ currentBlock, cachedLastBlock: cachedBlock, coverage: logCoverage });
          if (nextCursor !== undefined) {
            opts.cache.set(`${discoveryCacheKey}:block`, nextCursor, DISCOVERY_CACHE_TTL_MS).catch(() => {});
          }
        }
      };

      const readsWatchlist = !opts.tokenDiscovery && !(opts.strictTokens && opts.customTokens?.length);
      const heldWatchlist = readsWatchlist
        ? findHeldWatchlistTokens({ owner: addr, chainKey: key, rpc, dispatcher, endpoints: effectiveEndpoints, errors: wErrors })
        : Promise.resolve([]);
      // Added after the memory is written: a correction of the watchlist must apply at the next reading.
      const withHeldWatchlist = async (list: DiscoveredToken[]) => {
        const contracts = new Set(list.map((t) => t.contract.toLowerCase()));
        return [...list, ...(await heldWatchlist).filter((t) => !contracts.has(t.contract))];
      };

      try {
        const tokens = opts.tokenDiscovery
          ? await opts.tokenDiscovery.discoverTokensForWallet(addr, key)
          : await discoverTokensForWallet(addr, key, {
              cache: hasCachedDiscovery ? undefined : opts.cache,
              cacheKey: discoveryCacheKey,
              retry: opts.cache ? { cache: opts.cache, key: `${discoveryCacheKey}:retry` } : undefined,
              errors: wErrors,
              logDiscovery: async () => {
                const logs = await discoverTokensByTransferLogs({
                  address: addr,
                  endpoints: await (logEndpoints ??= getLogScanEndpoints(key, effectiveEndpoints, logRange.toBlock, { rpc, signal: opts.signal })),
                  dispatcher,
                  rpc,
                  fromBlock,
                  toBlock: logRange.toBlock,
                  maxBlockRange: chunkSize,
                  maxChunksPerDirection: Math.ceil(maxBlocks / chunkSize),
                  skipped: { chainKey: key, blocks: skippedBlocks },
                  signal: opts.signal,
                });
                logCoverage = logs.coverage;
                return logs;
              },
              explorerDiscovery: () => discoverTokensFromExplorer(addr, key, undefined, opts.cache, opts.signal),
              trustExplorerWhenClean: hasExplorerDiscovery(key),
              metadata: (contract) => getErc20Metadata({
                contract,
                endpoints,
                dispatcher,
                rpc,
                cache: opts.cache,
                chainKey: key,
                tokenDecimals: chain.RPC?.TOKEN_DECIMALS,
              }),
            });

        // Merge previously-cached tokens ÔÇö same pattern as single-wallet.
        // The union is re-persisted so cached tokens survive even if the
        // new fetch is empty or partial.
        const merged = [...tokens];
        if (cachedTokens && cachedTokens.length > 0) {
          const seen = new Set(merged.map((t) => t.contract.toLowerCase()));
          for (const cached of cachedTokens) {
            if (!seen.has(cached.contract.toLowerCase())) {
              if (cached.symbol === "UNKNOWN" || cached.name === "Unknown Token") continue;
              merged.push(cached);
              seen.add(cached.contract.toLowerCase());
            }
          }
        }

        const kept = boundTokenList(key, merged, wErrors);
        const staticTokens = opts.tokenDiscovery
          ? kept
          : kept.filter((token) => token.defi?.protocol !== "compound-v3" && !(key === "OPTIMISM" && token.symbol.startsWith("Comp ")));
        writeDiscoveryCache(staticTokens);
        const finalTokens = [...staticTokens];
        if (!opts.tokenDiscovery) {
          wErrors.push(...compoundErrors);
          const variants = new Set(finalTokens.map(tokenVariantKey));
          for (const token of compoundTokens) {
            const variant = tokenVariantKey(token);
            if (!variants.has(variant)) {
              finalTokens.push(token);
              variants.add(variant);
            }
          }
        }
        const allTokens = await withHeldWatchlist(finalTokens);
        walletErrors.set(addr, wErrors);
        return { address: addr, tokens: allTokens, nativeSymbol: chain.CHAIN?.NATIVE_SYMBOL ?? "NATIVE", nativeLogo: getNativeLogo(chain), isEmpty: false, _empty: false };
      } catch {
        // On discovery failure, preserve cached tokens and write them back.
        // This prevents data loss when RPCs are temporarily unhealthy.
        const fallback = cachedTokens ?? [];
        if (fallback.length > 0) writeDiscoveryCache(fallback, true);
        wErrors.push("discovery failed; using cached tokens");
        const allTokens = await withHeldWatchlist(fallback);
        walletErrors.set(addr, wErrors);
        return { address: addr, tokens: allTokens, nativeSymbol: chain.CHAIN?.NATIVE_SYMBOL ?? "NATIVE", nativeLogo: getNativeLogo(chain), isEmpty: false, _empty: false };
      }
    })
  );

  const discoveryResults: Array<Awaited<ReturnType<typeof discoverForAddress>>> = [];
  for (let i = 0; i < normalizedAddresses.length; i += DISCOVERY_WALLET_CONCURRENCY) {
    const group = normalizedAddresses.slice(i, i + DISCOVERY_WALLET_CONCURRENCY);
    discoveryResults.push(...(await Promise.all(group.map(discoverForAddress))));
  }

  // Step 2: Separate discovery results into cache-hit vs active wallets.
  // Cache-hit = negative cache OR bal_cache shortcut (no tokens, cached balances).
  // Active = wallets that need fresh Multicall3 reads.
  const BALANCE_CACHE_TTL_MS = 3600_000;
  const hasCustomTokens = (opts.customTokens?.length ?? 0) > 0;
  const completedResults = new Map<string, EvmWalletAssets>();
  const activeAddresses: string[] = [];
  const activeTokenMap = new Map<string, DiscoveredToken>();

  for (const res of discoveryResults) {
    const addr = res.address;
    if (res._empty) {
      // Negative cache hit ÔÇö wallet is empty on this chain
      completedResults.set(addr, {
        chain: key,
        chainName: chain.CHAIN?.NAME ?? key,
        native: { symbol: res.nativeSymbol, balance: 0, priceEur: null, valueEur: null, logoUrl: res.nativeLogo },
        tokens: [],
        errors: walletErrors.get(addr) ?? [],
        totalValueEur: 0,
        scanMs: Date.now() - t0,
        phases: { nativeMs: 0, discoveryMs: 0, balancesMs: 0, pricingMs: 0 },
        cacheStats: { hits: 1, misses: 0, stale: 0, skipped: 0 },
      });
      continue;
    }

      const tokenSet = opts.strictTokens && opts.customTokens?.length
        ? new Set(opts.customTokens.map((ct) => ct.trim().toLowerCase()).filter((ct) => /^0x[0-9a-f]{40}$/.test(ct)))
        : null;
      if (tokenSet) res.tokens = res.tokens.filter((t) => tokenSet.has(t.contract.toLowerCase()));
      const hasTokens = res.tokens.length > 0;
    if (!hasTokens && !hasCustomTokens && opts.cache && !opts.forceRefresh) {
      // No tokens discovered ÔÇö try balance cache shortcut
      const balCacheKey = `bal_cache:${key.toLowerCase()}:${addr}`;
      try {
        const cachedBal = await opts.cache.get<{
          nativeBalance: string;
          nativePriceEur: number | null;
          tokens: Array<{ contract: string; symbol: string; name: string; balance: string; decimals: number; priceEur: number | null }>;
          block: number;
          ts: number;
        }>(balCacheKey);
        if (cachedBal && (Date.now() - cachedBal.ts) < BALANCE_CACHE_TTL_MS) {
          cacheStats.hits++;
          const nd = Number(chain.CHAIN?.NATIVE_DECIMALS ?? 18);
          const nb = Number(formatUnits(BigInt(cachedBal.nativeBalance), nd));
          const tokenResults: EvmWalletToken[] = cachedBal.tokens.map(t => ({
            contract: t.contract, symbol: t.symbol, name: t.name,
            balance: Number(t.balance), decimals: t.decimals, priceEur: t.priceEur,
            valueEur: t.priceEur != null ? roundMoney(Number(t.balance) * t.priceEur) : null,
          }));
          const nve = cachedBal.nativePriceEur != null ? roundMoney(nb * cachedBal.nativePriceEur) : null;
          completedResults.set(addr, {
            chain: key, chainName: chain.CHAIN?.NAME ?? key,
            native: { symbol: res.nativeSymbol, balance: nb, priceEur: cachedBal.nativePriceEur, valueEur: nve, logoUrl: res.nativeLogo },
            tokens: tokenResults,
            // "No new token" comes from this reading's search: what it could not cover still stands.
            errors: [...logRangeErrors, ...(walletErrors.get(addr) ?? []), "[BAL_CACHE] No activity since last scan"],
            totalValueEur: roundMoney((nve ?? 0) + tokenResults.reduce((s, t) => s + (t.valueEur ?? 0), 0)),
            scanMs: Date.now() - t0,
            phases: { nativeMs: 0, discoveryMs: 0, balancesMs: 0, pricingMs: 0 },
            cacheStats: { hits: 1, misses: 0, stale: 0, skipped: 0 },
          });
          continue;
        }
      } catch { /* cache miss ÔÇö proceed with full scan */ }
      cacheStats.misses++;
    }

    // Active wallet ÔÇö needs fresh balances
    activeAddresses.push(addr);
    for (const t of res.tokens) {
      const c = t.contract.toLowerCase();
      if (excludedContracts.has(c)) continue;
      const tokenKey = tokenVariantKey(t);
      if (!activeTokenMap.has(tokenKey)) activeTokenMap.set(tokenKey, t);
    }
  }

  // Add registry tokens to active token pool (uses the local registry.ts so
  // non-ERC-20 contracts with custom balanceSelector are picked up).
  // Skipped when a custom tokenDiscovery is injected (test isolation).
  if (!opts.tokenDiscovery) {
    const tokenRegistry = await getKnownTokensForChain(key);
    for (const t of tokenRegistry) {
      const c = t.contract.toLowerCase();
      if (excludedContracts.has(c)) continue;
      const tokenKey = tokenVariantKey(t);
      if (!activeTokenMap.has(tokenKey)) {
        activeTokenMap.set(tokenKey, { ...t, contract: c });
      }
    }
  }
  if (opts.customTokens?.length) {
    // The map is keyed by contract AND balance function: a contract it holds must not be counted again.
    const known = new Set([...activeTokenMap.values()].filter((t) => t.balanceSelector || (t.symbol && t.name)).map((t) => t.contract.toLowerCase()));
    for (const c of opts.customTokens) {
      const contract = c.trim().toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(contract)) continue; // the same list serves every chain, Solana mints included
      if (excludedContracts.has(contract)) continue;
      if (known.has(contract)) continue; // already read
      const variant = tokenVariantKey({ contract });
      const existing = activeTokenMap.get(variant);
      if (!existing || !existing.symbol || !existing.name) {
        const meta = await getErc20Metadata({
          contract,
          endpoints,
          dispatcher,
          rpc,
          cache: opts.cache,
          chainKey: key,
          tokenDecimals: chain.RPC?.TOKEN_DECIMALS,
        });
        if (meta.token) {
          activeTokenMap.set(variant, meta.token);
        } else if (!existing) {
          activeTokenMap.set(variant, { contract, symbol: "", name: "", decimals: 18 });
        }
      }
    }
  }

  const allTokens = Array.from(activeTokenMap.values());
  const allActive = activeAddresses.length > 0;

  // If no active wallets, merge completed + empty results and return
  if (!allActive) {
    const allWallets: Array<{ address: string; assets: EvmWalletAssets }> = [];
    for (const addr of normalizedAddresses) {
      const done = completedResults.get(addr);
      if (done) { allWallets.push({ address: addr, assets: done }); continue; }
      const wErrs = walletErrors.get(addr) ?? [];
      allWallets.push({ address: addr, assets: {
        chain: key, chainName: chain.CHAIN?.NAME ?? key,
        native: { symbol: chain.CHAIN?.NATIVE_SYMBOL ?? "NATIVE", balance: 0, priceEur: null, valueEur: null },
        tokens: [], errors: wErrs, totalValueEur: 0, scanMs: Date.now() - t0,
        phases: { nativeMs: 0, discoveryMs: 0, balancesMs: 0, pricingMs: 0 },
        cacheStats: { hits: 0, misses: 0, stale: 0, skipped: 0 },
      }});
    }
    return { wallets: allWallets, cacheStats };
  }

  // Step 3: Batch balance reads for active wallets into ONE Multicall3 call
  // Calls: [wallet0-token0, wallet0-token1, ..., wallet1-token0, wallet1-token1, ...]
  const balanceCalls: MulticallCall[] = [];
  for (const addr of activeAddresses) {
    for (const t of allTokens) {
      const callData = t.balanceSelector
        ? encodeCustomBalanceCall(addr, t.balanceSelector, t.balanceSelectorExtraArgs)
        : encodeBalanceOf(addr);
      balanceCalls.push({ target: t.contract, callData });
    }
  }

  const balancesStart = Date.now();
  const balanceResults: MulticallResult[] = [];
  if (balanceCalls.length > 0) {
    const MULTICALL_CHUNK_SIZE = 500;
    for (let i = 0; i < balanceCalls.length; i += MULTICALL_CHUNK_SIZE) {
      const chunk = balanceCalls.slice(i, i + MULTICALL_CHUNK_SIZE);
      const res = await multicall(rpc, dispatcher, effectiveEndpoints, chunk);
      balanceResults.push(...res);
    }
  }

  if (balanceResults.some((r) => r?.success && isAbiWord(r.returnData))) opts.onChainAnswered?.();

  // Retry multicall misses once
  const missIndices: number[] = [];
  for (let i = 0; i < balanceResults.length; i++) {
    const r = balanceResults[i];
    if (!r || !r.success || !r.returnData || !isAbiWord(r.returnData)) missIndices.push(i);
  }
  if (missIndices.length > 0 && missIndices.length < balanceResults.length) {
    const retryCalls = missIndices.map((idx) => balanceCalls[idx]!);
    try {
      const retryResults: MulticallResult[] = [];
      const MULTICALL_CHUNK_SIZE = 500;
      for (let i = 0; i < retryCalls.length; i += MULTICALL_CHUNK_SIZE) {
        const chunk = retryCalls.slice(i, i + MULTICALL_CHUNK_SIZE);
        const res = await multicall(rpc, dispatcher, effectiveEndpoints, chunk);
        retryResults.push(...res);
      }
      for (let i = 0; i < missIndices.length; i++) {
        const r = retryResults[i];
        if (r?.success && r.returnData && isAbiWord(r.returnData)) {
          balanceResults[missIndices[i]!] = r;
        }
      }
    } catch { /* retry failed ÔÇö per-token fallback handles them */ }
  }
  const balancesMs = Date.now() - balancesStart;

  // Step 4: Decode results per active wallet + fire-and-forget per-token cache writes.
  // Uses per-token fallback (readErc20Balance) when Multicall3 returns empty/missed
  // data, matching the single-wallet path behavior. Grouped by BALANCE_FALLBACK_CONCURRENCY
  // to avoid serial RPC noise on per-token consensus reads (~3 RPCs each).
  const tokenCount = allTokens.length;
  const walletBalances: Map<string, Array<{ token: DiscoveredToken; balance: number; stale: ReturnType<typeof staleBalanceFields> }>> = new Map();
  const PER_TOKEN_FALLBACK_CONCURRENCY = 10;

  for (let wi = 0; wi < activeAddresses.length; wi++) {
    const addr = activeAddresses[wi]!;
    const balances: Array<{ token: DiscoveredToken; balance: number; stale: ReturnType<typeof staleBalanceFields> }> = [];
    const baseIdx = wi * tokenCount;

    for (let batchStart = 0; batchStart < allTokens.length; batchStart += PER_TOKEN_FALLBACK_CONCURRENCY) {
      const batch = allTokens.slice(batchStart, batchStart + PER_TOKEN_FALLBACK_CONCURRENCY);
      const resolved = await Promise.all(batch.map(async (token, offset) => {
        const idx = baseIdx + batchStart + offset;
        const result = balanceResults[idx];

        let raw: bigint | null = null;
        let stale: ReturnType<typeof staleBalanceFields> = {};
        // True only when Multicall3 returned this balance and it decoded: the only case cached as a fresh read.
        let readByMulticall = false;
        if (result?.success && result.returnData && isAbiWord(result.returnData)) {
          try {
            raw = decodeUint256(result.returnData);
            readByMulticall = true;
          } catch { /* decode failed ÔÇö fall through */ }
        }

        // Per-token fallback: Multicall3 missed (or returned "0x") ÔåÆ consensus eth_call.
        // This mirrors the single-wallet behavior where tokens whose Multicall3 result
        // is empty get a full per-token RPC consensus read.
        if (raw === null) {
          try {
            const ercDecision = await readErc20Balance(
              dispatcher,
              rpc,
              effectiveEndpoints,
              token.contract,
              addr,
              key,
              opts.cache,
              token.balanceSelector,
              token.balanceSelectorExtraArgs,
            );
            if (ercDecision.skipped) return null;
            raw = ercDecision.decision.raw;
            stale = staleBalanceFields(ercDecision.decision);
            // P1-7: Propagate [DEGRADED] balance errors into per-wallet errors,
            // matching the single-wallet path behavior.
            const wErrs = walletErrors.get(addr) ?? [];
            pushBalanceDecisionError(wErrs, token.symbol || token.contract.slice(0, 8), ercDecision.decision);
            walletErrors.set(addr, wErrs);
          } catch {
            // Skip this token, but say so: a silent miss would let the wallet pass for empty.
            walletErrors.set(addr, [...(walletErrors.get(addr) ?? []), `[DEGRADED] ${token.symbol || token.contract.slice(0, 8)} balance unavailable: read_failed`]);
            return null;
          }
        }

        // P1-6: Write zero to cache when Multicall confirms balance is zero,
        // preventing stale positive cache from resurrection on future RPC failures.
        if (raw === 0n && opts.cache && readByMulticall) {
          const zeroDecision: BalanceDecision = {
            raw: 0n, source: "multicall", confidence: 0.9, degraded: false, reason: "live_consensus",
            votes: [liveVote("multicall", 0n, true, 0.9)],
          };
          opts.cache.set(tokenBalanceCacheKey(key, token, addr), cacheEntry(zeroDecision), 3600_000).catch(() => {});
        }

        if (raw === 0n) return null;

        // Fire-and-forget per-token balance cache, only for a balance Multicall3 really read:
        // a fallback balance written back here would come out later as a fresh live read,
        // dated now (and lose its real balanceTs).
        if (opts.cache && readByMulticall && !stale.balanceStale) {
          const decision: BalanceDecision = {
            raw, source: "multicall", confidence: 0.9, degraded: false, reason: "live_consensus",
            votes: [liveVote("multicall", raw, true, 0.9)],
          };
          opts.cache.set(tokenBalanceCacheKey(key, token, addr), cacheEntry(decision), 3600_000).catch(() => {});
        }
        const explicitDecimals = chain.RPC?.TOKEN_DECIMALS?.[token.contract.toLowerCase()];
        const effectiveDecimals = explicitDecimals != null ? explicitDecimals : token.decimals;
        const balance = Number(formatUnits(raw, effectiveDecimals));
        return balance > 0 ? { token, balance, stale } : null;
      }));

      for (const item of resolved) {
        if (item) balances.push(item);
      }
    }

    walletBalances.set(addr, balances);
  }

  // Step 5: Native balance for active wallets (parallel)
  // readNativeBalance handles its own native:{chain}:{addr} cache read/write
  const nativeDecisions = await Promise.all(
    activeAddresses.map(async (addr) => {
      try {
        const decision = disableNative
          ? { raw: 0n, source: "none" as BalanceSource, confidence: 0, degraded: false, reason: "disabled", votes: [] }
          : await readNativeBalance(dispatcher, rpc, effectiveEndpoints, addr, key, opts.cache);
        if (disableNative ? await headAnswersLive(dispatcher, rpc, effectiveEndpoints) : answeredLive(decision)) opts.onChainAnswered?.();
        return { address: addr, decision };
      } catch {
        return { address: addr, decision: { raw: 0n, source: "none" as BalanceSource, confidence: 0, degraded: true, reason: "error", votes: [] } };
      }
    }),
  );

  // P1-7: Propagate native balance [DEGRADED] errors into per-wallet errors,
  // matching the single-wallet path behavior.
  for (const { address: addr, decision } of nativeDecisions) {
    const wErrs = walletErrors.get(addr) ?? [];
    pushBalanceDecisionError(wErrs, "native", decision);
    walletErrors.set(addr, wErrs);
  }

  // Step 6: Price all unique tokens (shared across wallets)
  const pricingStart = Date.now();
  if (!opts.fxRate) throw new Error("FX rate required in opts (use getEurUsdRate from ./fx.js)");
  const fxRate: number = opts.fxRate;
  const sources = sourcesUntil(opts.sources ?? buildSources(priceCache, chain, opts.cache), opts.signal);
  const priceMap = new Map<string, EvmWalletToken>();

  // Collect tokens that have a balance in at least one active wallet
  const tokensToPrice = new Map<string, DiscoveredToken>();
  for (const addr of activeAddresses) {
    const balances = walletBalances.get(addr) ?? [];
    for (const { token } of balances) {
      const tokenKey = tokenVariantKey(token);
      if (!tokensToPrice.has(tokenKey)) tokensToPrice.set(tokenKey, token);
    }
  }

  const tokensToPriceArray = Array.from(tokensToPrice.values());
  const directlyPricedTokens = tokensToPriceArray.filter((token) => !["mirror_native", "mirror_underlying"].includes(token.defi?.pricing?.mode ?? ""));

  const livePrefetchedPriceContracts = new Set<string>();
  let llamaBatchPrices: Map<string, number> | null = null;
  const skipBulkLlama = chain.CHAIN?.SKIP_LLAMA_BATCH === true || chain.key === "GNOSIS";
  if (!skipBulkLlama && directlyPricedTokens.length > 0 && typeof sources.defillama.batchTokenPrices === "function") {
    const llamaSlug = String(chain.CHAIN?.LLAMA_CHAIN_SLUG ?? chain.CHAIN?.DEX_SLUG ?? "");
    if (llamaSlug) {
      const contracts = directlyPricedTokens.map((token) => token.pricingContract ?? token.contract);
      try {
        const batchPrices = await sources.defillama.batchTokenPrices(llamaSlug, contracts);
        llamaBatchPrices = batchPrices;
        if (batchPrices.size > 0) {
          const nowMs = Date.now();
          await Promise.all(Array.from(batchPrices).map(async ([contract, priceUsd]) => {
            const priceEur = priceUsd * fxRate;
            if (priceEur > 0) {
              await priceCache.setPrice(priceCacheKey(chain, String(contract)), { priceEur, ts: nowMs, source: "llama-batch" });
              livePrefetchedPriceContracts.add(String(contract).toLowerCase());
            }
          }));
        }
      } catch {
        // degrade to per-token cascade on batch failure
      }
    }
  }

  const skipBulkGt = chain.key === "GNOSIS";
  if (!skipBulkGt && directlyPricedTokens.length > 0 && typeof sources.geckoterminal.batchTokenPrices === "function") {
    const gtNetwork = String(chain.CHAIN?.GT_NETWORK ?? chain.CHAIN?.DEX_SLUG ?? chain.key);
    const contracts = directlyPricedTokens.map((token) => token.pricingContract ?? token.contract);
    try {
      const batchPrices = await confirmGtBatchPrices(
        gtNetwork, await sources.geckoterminal.batchTokenPrices(gtNetwork, contracts), llamaBatchPrices, priceCache);
      if (batchPrices.size > 0) {
        const nowMs = Date.now();
        await Promise.all(Array.from(batchPrices).map(async ([contract, priceUsd]) => {
          const priceEur = priceUsd * fxRate;
          if (priceEur > 0) {
            await priceCache.setPrice(priceCacheKey(chain, String(contract)), { priceEur, ts: nowMs, source: "gt-batch" });
            livePrefetchedPriceContracts.add(String(contract).toLowerCase());
          }
        }));
      }
    } catch {
      // degrade to per-token GT on batch failure
    }
  }

  const requestedContracts = new Set((opts.customTokens ?? []).map((contract) => contract.trim().toLowerCase()));
  const PRICE_CONCURRENCY = 10;
  await mapWithConcurrencyLimit(tokensToPriceArray, PRICE_CONCURRENCY, async (token) => {
    const pricingContract = token.pricingContract ?? token.contract;
    priceMap.set(tokenVariantKey(token), await priceToken(
      chain,
      token,
      0, // each wallet below puts its own balance on this price
      fxRate,
      sources,
      priceCache,
      opts.cache,
      pricingErrors,
      opts.intraScanCache,
      (opts.forceRefresh && !livePrefetchedPriceContracts.has(pricingContract.toLowerCase())) || chain.key === "GNOSIS",
      requestedContracts.has(token.contract.toLowerCase()),
    ));
  });

  const pricingCut = opts.signal?.aborted === true;
  if (pricingCut) pricingErrors.push(`[DEGRADED] ${key.toLowerCase()} pricing stopped: the caller has left`);
  const pricingMs = Date.now() - pricingStart;

  // Step 7: Build wallet assets ÔÇö merge completed (cache-hit) + active results.
  // Per-wallet errors = walletErrors[addr] (discovery) + pricing errors.
  // Write negative cache for truly empty wallets + balance cache for active wallets.
  const wallets: Array<{ address: string; assets: EvmWalletAssets }> = [];
  // Buffer cache writes and flush in a single Redis pipeline at the end of the
  // batch (PERF-3). With 20 wallets this turns up to 40 individual round-trips
  // into one. Falls back to per-write set() when pipeline is unavailable.
  const cacheWrites: Array<{ key: string; value: unknown; ttlMs: number }> = [];

  for (const addr of normalizedAddresses) {
    // Return completed (cache-hit) results directly
    const done = completedResults.get(addr);
    if (done) { wallets.push({ address: addr, assets: done }); continue; }

    const balances = walletBalances.get(addr) ?? [];
    const nativeDecision = nativeDecisions.find(n => n.address === addr)?.decision;
    const nativeRaw = nativeDecision?.raw ?? 0n;

    // Price native token
    const nativePrice = { ...await priceNative(chain, nativeRaw, fxRate, sources, priceCache, [], opts.intraScanCache, opts.forceRefresh && !pricingCut), ...staleBalanceFields(nativeDecision) };

    const tokens: EvmWalletToken[] = [];
    let totalValueEur = nativePrice.valueEur ?? 0;

    for (const { token, balance, stale } of balances) {
      const priceInfo = priceMap.get(tokenVariantKey(token));
      if (!priceInfo) continue;

      const { priceEur, valueEur } = holdingValue(balance, priceInfo);
      if (valueEur != null) totalValueEur += valueEur;

      tokens.push({
        ...priceInfo,
        balance,
        priceEur,
        valueEur,
        ...(priceEur == null ? { priceSource: null } : {}),
        ...stale,
      });
    }

    // Merge per-wallet discovery errors + shared log range and pricing errors
    const wErrs = walletErrors.get(addr) ?? [];
    const allErrs = [...logRangeErrors, ...wErrs, ...pricingErrors];

    // Write negative cache for wallets that truly have nothing after scan.
    // Only when scan is completely clean (no errors at all). Any error means
    // the scan may be incomplete and the wallet might not actually be empty.
    const emptyCacheKey = opts.cache && !hasCustomTokens ? cacheKey("emptyWallet", { chainKey: key.toLowerCase(), address: addr }) : undefined;
    if (opts.cache && emptyCacheKey && nativePrice.balance === 0 && tokens.length === 0 && allErrs.length === 0) {
        const EMPTY_TTL_MS = 10 * 60 * 1000;
        cacheWrites.push({ key: emptyCacheKey, value: {
          chain: key.toLowerCase(),
          chainName: String(chain.CHAIN?.NAME ?? key),
          nativeSymbol: nativePrice.symbol,
          nativeLogo: nativePrice.logoUrl,
        }, ttlMs: EMPTY_TTL_MS });
      }

    // Buffer balances for no-TX shortcut on next scan (flushed via pipeline below)
    const hasUnavailableBalance = allErrs.some((error) => error.includes("balance unavailable"));
    // A stale balance must not come back as a fresh one through the no-activity shortcut.
    const hasStaleBalance = nativePrice.balanceStale === true || tokens.some((t) => t.balanceStale === true);
    if (opts.cache && !hasCustomTokens && !hasUnavailableBalance && !hasStaleBalance && !pricingCut) {
      const balCacheKey = `bal_cache:${key.toLowerCase()}:${addr}`;
      cacheWrites.push({ key: balCacheKey, value: {
        nativeBalance: String(nativeRaw),
        nativePriceEur: nativePrice.priceEur,
        tokens: tokens.map(t => ({ contract: t.contract, symbol: t.symbol, name: t.name, balance: String(t.balance), decimals: t.decimals, priceEur: t.priceEur })),
        block: currentBlock || 0,
        ts: Date.now(),
      }, ttlMs: BALANCE_CACHE_TTL_MS });
    }

    wallets.push({
      address: addr,
      assets: {
        chain: key,
        chainName: chain.CHAIN?.NAME ?? key,
        native: nativePrice,
        tokens,
        errors: allErrs,
        totalValueEur: roundMoney(totalValueEur),
        scanMs: Date.now() - t0,
        phases: { nativeMs: 0, discoveryMs: 0, balancesMs, pricingMs },
        cacheStats: { ...cacheStats },
      },
    });
  }

  // Flush all buffered cache writes in a single pipeline (fire-and-forget).
  // Fall back to individual set() calls when pipeline is unavailable (test mocks).
  if (opts.cache && cacheWrites.length > 0) {
    if (typeof opts.cache.pipeline === "function") {
      opts.cache.pipeline(cacheWrites).catch(() => {});
    } else {
      for (const w of cacheWrites) opts.cache.set(w.key, w.value, w.ttlMs).catch(() => {});
    }
  }

  return { wallets, cacheStats };
}
