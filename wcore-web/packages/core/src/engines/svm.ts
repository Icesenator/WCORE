import { MAX_TOKEN_DECIMALS } from "../tokens/abi.js";
import { getChain } from "../chains/index.js";
import { cacheKey } from "@wcore/shared";
import type { ChainConfig } from "../types.js";
import { RpcClient } from "../rpc/client.js";
import { reachConsensus } from "../rpc/consensus.js";
import { getRpcEndpoints } from "../rpc/endpoints.js";
import {
  CoinGeckoPriceSource,
  DefiLlamaPriceSource,
  DexScreenerPriceSource,
  GeckoTerminalPriceSource,
  JupiterPriceSource,
  MemoryPricingCache,
  OnchainV3PriceSource,
  priceTokenCascade,
  sourcesUntil,
  type IntraScanCache,
  type PricingCache,
  type PricingSourceSet,
  type PricingToken,
  holdingValue,
} from "../pricing/index.js";
import type { WalletAssetsCommon, WalletAssetProvenance, ScanPhases, RequestedTokenStatus } from "./types.js";
import type { WalletAssetPrice } from "./evm.js";
import type { CacheStore } from "../cache/index.js";
import { roundUnitPrice } from "../pricing/rounding.js";

const TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

type SvmMetaSource = "canonical" | "metaplex" | "market" | "rpc";

type SvmTokenMetadata = {
  symbol: string;
  name: string;
  decimals: number;
  logoUrl?: string;
  isStable?: boolean;
  peg?: string;
  source?: SvmMetaSource;
};

function normalizeSvmIdentityValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function isSvmPlaceholderSymbol(symbol: unknown, mint: string): boolean {
  const s = normalizeSvmIdentityValue(symbol);
  const m = normalizeSvmIdentityValue(mint);
  return !s || s === "SPL" || s.toUpperCase() === "SPLTOKEN" || s === "Unknown" || (!!m && s === m.slice(0, 8));
}

export function isSvmPlaceholderName(name: unknown, mint: string): boolean {
  const n = normalizeSvmIdentityValue(name);
  const m = normalizeSvmIdentityValue(mint);
  return !n || n === "SPL Token" || n === "Unknown Token" || (!!m && n === m.slice(0, 8));
}

/** Align Web display with Apps Script: blank unresolved mint-prefix placeholders. */
export function sanitizeSvmDisplayIdentity(mint: string, symbol: string, name: string): { symbol: string; name: string } {
  return {
    symbol: isSvmPlaceholderSymbol(symbol, mint) ? "" : symbol,
    name: isSvmPlaceholderName(name, mint) ? "" : name,
  };
}

export function resolveSvmTokenIdentity({
  mint,
  symbol,
  name,
  metadata,
  market,
}: {
  mint: string;
  symbol: unknown;
  name: unknown;
  metadata?: { symbol?: unknown; name?: unknown };
  market?: { symbol?: unknown; name?: unknown };
}): { symbol: string; name: string; improved: boolean } {
  const placeholder = mint.slice(0, 8);
  const currentSymbol = normalizeSvmIdentityValue(symbol) || placeholder;
  const currentName = normalizeSvmIdentityValue(name) || currentSymbol;
  const canonicalSymbol = normalizeSvmIdentityValue(metadata?.symbol);
  const canonicalName = normalizeSvmIdentityValue(metadata?.name);
  const marketSymbol = normalizeSvmIdentityValue(market?.symbol);
  const marketName = normalizeSvmIdentityValue(market?.name);
  const resolvedSymbol = canonicalSymbol
    || (currentSymbol === placeholder && marketSymbol ? marketSymbol : currentSymbol);
  const resolvedName = canonicalName
    || ((currentName === placeholder || currentName === currentSymbol) && marketName ? marketName : currentName);

  return {
    symbol: resolvedSymbol,
    name: resolvedName,
    improved: resolvedSymbol !== currentSymbol || resolvedName !== currentName,
  };
}

let _svmTokenMap: Map<string, SvmTokenMetadata> | null = null;
const _svmMetaCache = new Map<string, SvmTokenMetadata>();

/** Names come from the token's creator: cut, and in a bounded map. */
function rememberSvmMeta(mint: string, meta: SvmTokenMetadata): void {
  if (!_svmMetaCache.has(mint) && _svmMetaCache.size >= 50_000) _svmMetaCache.delete(_svmMetaCache.keys().next().value!);
  const logoUrl = meta.logoUrl && /^https:\/\//i.test(meta.logoUrl) && meta.logoUrl.length <= 500 ? meta.logoUrl : undefined;
  _svmMetaCache.set(mint, { ...meta, symbol: meta.symbol.slice(0, 32), name: meta.name.slice(0, 100), logoUrl });
}

export function resetSvmMetaCacheForTests(): void {
  _svmNoName.clear();
  _svmMetaCache.clear();
}

async function loadSvmTokenMetadata(): Promise<Map<string, SvmTokenMetadata>> {
  if (_svmTokenMap) return _svmTokenMap;
  try {
    const res = await fetch("https://cdn.jsdelivr.net/gh/solana-labs/token-list@main/src/tokens/solana.tokenlist.json");
    const data = await res.json() as { tokens: Array<{ address: string; symbol: string; name: string; decimals: number }> };
    _svmTokenMap = new Map(data.tokens.map(t => [t.address, { symbol: t.symbol, name: t.name, decimals: t.decimals }]));
  } catch {
    _svmTokenMap = new Map();
  }
  return _svmTokenMap;
}

function getKnownSvmTokenMetadata(chain: ChainConfig): Map<string, SvmTokenMetadata> {
  const knownTokens = chain.KNOWN_TOKENS;
  if (!knownTokens || typeof knownTokens !== "object") return new Map();
  const entries = Object.entries(knownTokens as Record<string, unknown>);
  const result = new Map<string, SvmTokenMetadata>();
  for (const [mint, raw] of entries) {
    if (!raw || typeof raw !== "object") continue;
    const meta = raw as { symbol?: unknown; name?: unknown; decimals?: unknown; logoUrl?: unknown; isStable?: unknown; peg?: unknown };
    if (typeof meta.symbol !== "string" || typeof meta.name !== "string" || typeof meta.decimals !== "number") continue;
    result.set(mint, {
      symbol: meta.symbol,
      name: meta.name,
      decimals: meta.decimals,
      logoUrl: typeof meta.logoUrl === "string" ? meta.logoUrl : undefined,
      isStable: typeof meta.isStable === "boolean" ? meta.isStable : undefined,
      peg: typeof meta.peg === "string" ? meta.peg : undefined,
    });
  }
  return result;
}

export interface SvmWalletToken extends WalletAssetPrice, WalletAssetProvenance {
  [key: string]: unknown;
  mint: string;
  name: string;
  decimals: number;
}

export type SvmScanPhases = ScanPhases;

export type SvmWalletAssets = WalletAssetsCommon<SvmWalletToken>;

const sharedPriceCache = new MemoryPricingCache();
const defaultSources: PricingSourceSet = {
  defillama: new DefiLlamaPriceSource(),
  dexscreener: new DexScreenerPriceSource(),
  geckoterminal: new GeckoTerminalPriceSource(sharedPriceCache),
  coingecko: new CoinGeckoPriceSource(),
  jupiter: new JupiterPriceSource(),
  onchainV3: new OnchainV3PriceSource(sharedPriceCache),
};

export async function getSvmWalletAssets(
  address: string,
  chainKey: string,
  opts: {
    rpc?: RpcClient;
    sources?: PricingSourceSet;
    sharedPriceCache?: PricingCache;
    fxRate?: number;
    cache?: CacheStore;
    deepScan?: boolean;
    intraScanCache?: IntraScanCache;
    forceRefresh?: boolean;
    /** Mints the caller wants an explicit outcome for (requestedTokens). */
    customTokens?: string[];
    /** See DispatchOptions.ownedContracts. */
    ownedContracts?: string[];
    /** Cancels the scan's outbound work; the caller's timeout stopped here before. */
    signal?: AbortSignal;
    /** See DispatchOptions.onChainAnswered. */
    onChainAnswered?: () => void;
  } = {},
): Promise<SvmWalletAssets> {
  const key = normalizeChainKey(chainKey);
  const chain = getChain(key);
  if (!chain || chain.vm !== "SVM") throw new Error(`unsupported SVM chain: ${chainKey}`);
  const svmChain = chain; // narrow for closures

  const endpoints = getRpcEndpoints(key);
  const priceCache = opts.sharedPriceCache ?? sharedPriceCache;
  if (!endpoints.length) throw new Error(`no RPC endpoints for ${key}`);

  const rpc = opts.rpc ?? new RpcClient(undefined, Number(chain.TIMEOUTS?.HTTP_MS ?? 2500));
  const sources = sourcesUntil(opts.sources ?? (opts.sharedPriceCache
    ? { ...defaultSources, geckoterminal: new GeckoTerminalPriceSource(priceCache), onchainV3: new OnchainV3PriceSource(priceCache) }
    : defaultSources), opts.signal);
  if (!opts.fxRate) throw new Error("FX rate required in opts (use getEurUsdRate from ./fx.js)");
  const fxRate: number = opts.fxRate;
  const errors: string[] = [];
  // Mint facts are read from the end of the list: on Solana the first hosts are the only ones that
  // serve token accounts, and one read per NFT would spend their quota.
  const mintEndpoints = [...endpoints].reverse().slice(0, 2);

  const cache = opts.cache;
  const startTime = Date.now();

  // Negative cache: empty wallet/chain results memoized for short TTL.
  // v2: Liveness check — a single fast getBalance call (~200ms) verifies the
  // wallet is still empty before serving the cached result. This prevents
  // stale cache from blocking real assets indefinitely (no more prefix bumps).
  // Callers send the same custom tokens to every chain: only a base58 mint (any case) is ours.
  const requestedMints = [...new Set((opts.customTokens ?? []).map((mint) => String(mint).trim()))]
    .filter((mint) => /^[1-9a-z]{32,44}$/i.test(mint));
  const ownedMints = new Set((opts.ownedContracts ?? requestedMints).map((mint) => mint.trim().toLowerCase()));
  const emptyCacheKey = cache && !opts.forceRefresh && requestedMints.length === 0
    ? cacheKey("emptyWalletV2", { chainKey: key.toLowerCase(), address })
    : undefined;
  if (cache && emptyCacheKey) {
    const cachedEmpty = await cache.get<{ chain: string; chainName: string; nativeSymbol: string; nativeLogo?: string }>(emptyCacheKey);
    if (cachedEmpty) {
      const alive = await quickSvmLivenessCheck(rpc, endpoints, address, opts.signal);
      if (!alive) {
        return {
          chain: cachedEmpty.chain,
          chainName: cachedEmpty.chainName,
          native: { symbol: cachedEmpty.nativeSymbol, balance: 0, priceEur: null, valueEur: null, logoUrl: cachedEmpty.nativeLogo },
          tokens: [],
          errors: ["[CACHED_EMPTY] wallet/chain has no assets (liveness verified)"],
          totalValueEur: 0,
          scanMs: Date.now() - startTime,
          phases: { nativeMs: 0, discoveryMs: 0, balancesMs: 0, pricingMs: 0 },
        };
      }
      // Wallet has activity — invalidate stale cache, do full scan
      cache.delete(emptyCacheKey).catch(() => {});
    }
  }

  const nativeStart = Date.now();
  const nativeRead = await readSvmNativeBalance(rpc, endpoints, address, errors);
  if (nativeRead.answered) opts.onChainAnswered?.();
  let nativeBalance = nativeRead.balance;

  // Fallback to cached native balance when RPC consensus fails
  if (nativeRead.consensusFailed && cache) {
    const nativeCacheKey = `native:${key.toLowerCase()}:${address}`;
    const cached = await cache.get<{ balance: string }>(nativeCacheKey);
    if (cached) {
      const cachedBalance = BigInt(cached.balance);
      if (cachedBalance > 0n) {
        nativeBalance = cachedBalance;
        errors.push("[DEGRADED] native balance: using cached fallback (RPC consensus failed)");
      }
    }
  } else if (!nativeRead.consensusFailed && nativeBalance > 0n && cache) {
    const nativeCacheKey = `native:${key.toLowerCase()}:${address}`;      await cache.set(nativeCacheKey, { balance: nativeBalance.toString() }, 86400_000);
  }

  const native = await priceSvmNative(chain, nativeBalance, fxRate, sources, priceCache, errors, opts.intraScanCache);
  const nativeMs = Date.now() - nativeStart;

  const discoveryStart = Date.now();
  // Preload token metadata registry + populate cache
  const tokenMeta = new Map(await loadSvmTokenMetadata());
  for (const [mint, meta] of getKnownSvmTokenMetadata(chain)) {
    tokenMeta.set(mint, meta);
  }
  // Populate persistent cache from token list
  for (const [addr, meta] of tokenMeta) {
    if (!_svmMetaCache.has(addr)) rememberSvmMeta(addr, meta);
  }

  const tokens: SvmWalletToken[] = [];
  const errorsBeforeAccounts = errors.length;
  const taResult = await readSvmTokenAccounts(rpc, endpoints, address, errors, opts.signal);
  let tokenAccounts = taResult.items;
  const taFailed = taResult.failed;

  // Cache token accounts for fallback on future RPC failures.
  // SVM reads all balances in one shot via getTokenAccountsByOwner — no per-token RPC.
  const taCacheKey = cache ? `ta:${key.toLowerCase()}:${address}` : undefined;
  if (cache && taCacheKey) {
    const cachedTa = await cache.get<SvmTokenAccount[]>(taCacheKey);
    const cachedPositive = cachedTa?.some((account) => rawAmountToBigInt(account.amount) > 0n) === true;
    const livePositive = tokenAccounts.some((account) => rawAmountToBigInt(account.amount) > 0n);
    if (!taFailed && (!cachedPositive || livePositive)) {
      cache.set(taCacheKey, tokenAccounts, 86400_000).catch(() => {});
    } else if (!taFailed && cachedPositive) {
      // Another host of the same operator is the same source: it cannot confirm an empty answer.
      const remaining = endpoints.filter((endpoint) => rpcOperator(endpoint) !== rpcOperator(taResult.endpoint!));
      const corroborationErrors: string[] = [];
      const corroboration = await readSvmTokenAccounts(rpc, remaining, address, corroborationErrors, opts.signal);
      const corroboratedEmpty = !corroboration.failed && !corroboration.items.some((account) => rawAmountToBigInt(account.amount) > 0n);
      if (corroboratedEmpty) {
        cache.set(taCacheKey, tokenAccounts, 86400_000).catch(() => {});
      } else {
        tokenAccounts = cachedTa;
        errors.push("[DEGRADED] token accounts: preserving positive cache (empty live response uncorroborated)");
      }
    } else if (cachedPositive) {
      tokenAccounts = cachedTa!;
      errors.push("[DEGRADED] token accounts: using cached fallback (RPC failed)");
    }
  }

  // One outcome per requested mint. "zero" needs both token programs read in full: any error since
  // the start of this read leaves an unseen mint "unknown". An unseen mint is also asked of a second
  // operator: one faulty answer could empty a wallet. A chain with a single operator has none to ask,
  // so a list that shows other tokens is taken as it is.
  const complete = errors.length === errorsBeforeAccounts;
  const heldMints = new Set(tokenAccounts.filter((ta) => rawAmountToBigInt(ta.amount) > 0n).map((ta) => ta.mint.toLowerCase()));
  const unseenMints = requestedMints.filter((mint) => !heldMints.has(mint.toLowerCase()));
  const others = complete ? [...endpoints].reverse().filter((e) => rpcOperator(e) !== rpcOperator(taResult.endpoint!)) : [];
  const emptyCheck = complete && unseenMints.length > 0 && (others.length > 0 || tokenAccounts.length === 0)
    ? await checkMintsElsewhere(rpc, others, address, unseenMints, opts.signal)
    : undefined;
  if (emptyCheck?.held.size) errors.push("[DEGRADED] token accounts: another operator still sees a requested token");
  const requestedTokens: RequestedTokenStatus[] = requestedMints.map((contract) => {
    if (heldMints.has(contract.toLowerCase())) return { contract, status: "held" };
    if (!complete) return { contract, status: "unknown", reason: "accounts_incomplete" };
    if (emptyCheck?.held.has(contract)) return { contract, status: "unknown", reason: "sources_disagree" };
    if (emptyCheck && !emptyCheck.absent.has(contract)) return { contract, status: "unknown", reason: tokenAccounts.length === 0 ? "empty_uncorroborated" : "absence_uncorroborated" };
    return { contract, status: "zero" };
  });

  // Enrich unknown tokens via Metaplex getAsset (try mainnet-beta RPC).
  // Market-only cache entries still retry Metaplex so a later canonical name can win.
  const unknownMints = tokenAccounts
    .filter((ta) => {
      if (tokenMeta.has(ta.mint)) return false;
      const cached = _svmMetaCache.get(ta.mint);
      if (!cached) return true;
      return cached.source === "market";
    })
    .filter((ta) => rawAmountToBigInt(ta.amount) > 0n)
    .map(ta => ta.mint);
  if (unknownMints.length > 0) {
    await enrichSvmMetadata(rpc, unknownMints, opts.signal);
  }
  const discoveryMs = Date.now() - discoveryStart;

  const pricingStart = Date.now();

  // Parallel pricing with bounded concurrency to avoid overwhelming price APIs
  // under SCAN_CONCURRENCY=50 (prevents GT throttle starvation across scans).
  const PRICING_CONCURRENCY = 10;
  const tokenQueue = tokenAccounts.filter(ta => rawAmountToBigInt(ta.amount) > 0n);
  const pricedTokens: SvmWalletToken[] = new Array(tokenQueue.length);
  let nextIndex = 0;

  async function priceWorker(): Promise<void> {
    while (true) {
      const idx = nextIndex++;
      if (idx >= tokenQueue.length || opts.signal?.aborted) return;
      const ta = tokenQueue[idx]!;
      const meta = tokenMeta.get(ta.mint) || _svmMetaCache.get(ta.mint);
      const metaDecimals = meta && meta.decimals > 0 ? meta.decimals : undefined;
      const decimals = ta.decimals ?? metaDecimals ?? (await tryGetSvmMintInfo(rpc, mintEndpoints, ta.mint, opts.signal))?.decimals ?? null;
      if (decimals === null) {
        errors.push(`${ta.mint.slice(0, 8)}: decimals unavailable`);
        continue;
      }
      // 0 decimals is a value that was read, not a failed read. A single unit of a mint whose whole
      // supply is 1 is an NFT and is left out; without that proof the holding is kept (unpriced).
      if (decimals === 0 && rawAmountToBigInt(ta.amount) === 1n
        && (await tryGetSvmMintInfo(rpc, mintEndpoints, ta.mint, opts.signal))?.supply === "1") continue;
      const rawSymbol = meta?.symbol || ta.symbol || ta.mint.slice(0, 8);
      const rawName = meta?.name || rawSymbol;
      const { symbol, name } = resolveSvmTokenIdentity({
        mint: ta.mint,
        symbol: rawSymbol,
        name: rawName,
        metadata: meta,
      });
      const logoUrl = meta?.logoUrl;
      const balance = rawAmountToNumber(ta.amount, decimals);
      if (!meta && symbol !== ta.mint.slice(0, 8)) {
        const learnedName = !name.trim() || name === ta.mint.slice(0, 8) || name === symbol ? "" : name;
        rememberSvmMeta(ta.mint, { symbol, name: learnedName, decimals, source: "rpc" });
      }
      pricedTokens[idx] = await priceSvmToken(svmChain, ta.mint, symbol, name, logoUrl, meta, balance, decimals, fxRate, sources, priceCache, errors, opts.intraScanCache, opts.forceRefresh === true, ownedMints.has(ta.mint.toLowerCase()));

      if (cache && rawAmountToBigInt(ta.amount) > 0n) {
        const tokenCacheKey = `token:${key.toLowerCase()}:${ta.mint}:${address}`;
        cache.set(tokenCacheKey, { balance: ta.amount, decimals, symbol }, 86400_000).catch(() => {});
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(PRICING_CONCURRENCY, tokenQueue.length) }, () => priceWorker()));
  if (opts.signal?.aborted) errors.push(`[DEGRADED] ${key.toLowerCase()} pricing stopped: the caller has left`);
  tokens.push(...pricedTokens.filter(Boolean));

  const pricingMs = Date.now() - pricingStart;

  const totalValueEur = roundMoney(
    (native.valueEur ?? 0) + tokens.reduce((sum, token) => sum + (token.valueEur ?? 0), 0),
  );
  const scanMs = Date.now() - startTime;

  // Persist negative cache only when the scan had no error at all (same rule as EVM): the API
  // reports a wallet served from this cache as a complete read.
  if (cache && emptyCacheKey && native.balance === 0 && tokens.length === 0 && errors.length === 0) {
    const EMPTY_TTL_MS = 2 * 60 * 1000;
    await cache.set(emptyCacheKey, {
      chain: chain.key.toLowerCase(),
      chainName: String(chain.CHAIN?.NAME ?? chain.key),
      nativeSymbol: native.symbol,
      nativeLogo: native.logoUrl,
    }, EMPTY_TTL_MS);
  }

  return {
    chain: chain.key.toLowerCase(),
    chainName: String(chain.CHAIN?.NAME ?? chain.key),
    native,
    tokens,
    errors,
    totalValueEur,
    scanMs,
    phases: { nativeMs, discoveryMs, balancesMs: 0, pricingMs },
    ...(requestedTokens.length > 0 ? { requestedTokens } : {}),
  };
}

async function readSvmNativeBalance(
  rpc: RpcClient,
  endpoints: string[],
  address: string,
  errors: string[],
): Promise<{ balance: bigint; consensusFailed: boolean; answered: boolean }> {
  // v4.15.42: Multi-RPC consensus for SVM native balance
  // Prevents stale-RPC zero balances from overwriting correct cached values
  if (!endpoints || endpoints.length === 0) {
    errors.push("native balance: no RPC endpoints");
    return { balance: 0n, consensusFailed: true, answered: false };
  }

  const results = await Promise.allSettled(
    endpoints.map(async (ep) => {
      const res = await rpc.call<{ value: number }>(ep, "getBalance", [address]);
      return { value: BigInt(res.value), endpoint: ep };
    }),
  );

  const successes = results
    .filter((r): r is PromiseFulfilledResult<{ value: bigint; endpoint: string }> => r.status === "fulfilled")
    .map(r => r.value);

  if (successes.length === 0) {
    const failures = results
      .filter((r): r is PromiseRejectedResult => r.status === "rejected")
      .map(r => r.reason instanceof Error ? r.reason.message : String(r.reason));
    errors.push(`native balance failed on all ${endpoints.length} RPCs: ${failures.join("; ").slice(0, 200)}`);
    return { balance: 0n, consensusFailed: true, answered: false };
  }

  const consensus = reachConsensus(
    results.map((r) => r.status === "fulfilled" ? r.value.value : null),
    (v) => v.toString(),
    { total: endpoints.length },
  );
  // P1-5: A strict consensus zero should never be beaten by a single outlier
  // positive from a stale/faulty RPC. However, with only 2-3 RPCs, rate-limited
  // RPCs returning zero can out-vote a single healthy RPC reporting the real
  // balance. Only accept consensus zero when ALL successes agree on zero.
  if (consensus.consensus && consensus.value !== null) {
    if (consensus.value > 0n || successes.every(s => s.value === 0n)) {
      return { balance: consensus.value, consensusFailed: false, answered: true };
    }
    // Consensus is zero but some RPCs report non-zero: degraded, as below.
  }

  // No strict majority: the caller takes the last balance agreed on. Without one, the lowest positive answer,
  // since free nodes may answer zero under load and a single node may answer anything. Marked degraded.
  const lowest = successes.filter((s) => s.value > 0n).reduce<bigint | null>((low, s) => (low === null || s.value < low ? s.value : low), null);
  if (lowest !== null) {
    errors.push(`[DEGRADED] native balance: no strict consensus (${consensus.votes}/${consensus.total} agree) using the lowest reported balance`);
    return { balance: lowest, consensusFailed: true, answered: true };
  }
  errors.push(`native balance: no consensus (${consensus.votes}/${consensus.total} agree) and all RPCs report zero`);
  return { balance: 0n, consensusFailed: true, answered: true };
}

interface SvmTokenAccount {
  mint: string;
  amount: string;
  symbol?: string;
  decimals?: number;
}

// v4.15.43: TOKEN program is required; TOKEN-2022 is best-effort.
// Previously, a TOKEN-2022 timeout would discard the successful TOKEN result
// for the same endpoint, causing all tokens to be lost even on a healthy RPC.
async function readSvmTokenAccounts(
  rpc: RpcClient,
  endpoints: string[],
  owner: string,
  errors: string[],
  signal?: AbortSignal,
): Promise<{ items: SvmTokenAccount[]; failed: boolean; endpoint?: string }> {
  const reasons: string[] = [];
  for (const endpoint of endpoints) {
    // Stop walking the endpoint list once the caller has given up; the error below still says so.
    if (signal?.aborted) break;
    const res = await tryReadTokenAccounts(rpc, endpoint, owner, { programId: TOKEN_PROGRAM_ID }, signal);
    if (res.failed) {
      reasons.push(res.reason ?? "error");
      continue;
    }

    // TOKEN-2022 is optional — most wallets have no Token-2022 accounts,
    // and some RPCs (e.g. publicnode) timeout on this call.
    const res2022 = await tryReadTokenAccounts(rpc, endpoint, owner, { programId: TOKEN_2022_PROGRAM_ID }, signal);
    const items2022 = res2022.failed ? [] : res2022.items;
    if (res2022.failed) {
      errors.push(`token accounts: TOKEN-2022 skipped on ${endpoint.slice(0, 40)} (RPC failed)`);
    }

    if (res.undecoded || res2022.undecoded) errors.push("token accounts: some accounts could not be decoded");

    return { items: [...res.items, ...items2022], failed: false, endpoint };
  }
  errors.push(`token accounts: no data from any RPC endpoint${reasons.length ? ` (${reasons.join(", ")})` : ""}`);
  return { items: [], failed: true };
}

async function tryReadTokenAccounts(
  rpc: RpcClient,
  endpoint: string,
  owner: string,
  filter: { programId: string } | { mint: string },
  signal?: AbortSignal,
): Promise<{ items: SvmTokenAccount[]; failed: boolean; reason?: string; undecoded?: boolean }> {
  try {
    const res = await rpc.call<{
      value: Array<{
        pubkey: string;
        account: {
          data: { parsed?: { info?: { mint?: string; tokenAmount?: { amount?: string; uiAmount?: number; decimals?: number }; symbol?: string } } };
        };
      }>;
    }>(
      endpoint,
      "getTokenAccountsByOwner",
      [owner, filter, { encoding: "jsonParsed" }],
      { timeoutMs: 5000, signal },
    );
    if (!Array.isArray(res?.value)) return { items: [], failed: true, reason: "error" };
    const accounts: SvmTokenAccount[] = [];
    let undecoded = false;
    for (const item of res.value) {
      const info = item.account?.data?.parsed?.info;
      if (!info?.mint || !/^\d+$/.test(String(info.tokenAmount?.amount))) { undecoded = true; continue; }
      const amount = String(info.tokenAmount!.amount);
      accounts.push({ mint: info.mint, amount, decimals: info.tokenAmount!.decimals ?? undefined, symbol: info.symbol || undefined });
    }
    return { items: accounts, failed: false, undecoded };
  } catch (err) { return { items: [], failed: true, reason: rpcFailureReason(err) }; }
}

const MAX_MINT_CHECKS = 20;
// Measured on 2026-12-22: about half the reads are refused at random; 16 mints took 3 to 5 rounds, about one second.
const MINT_CHECK_ROUNDS = 6;
const MINT_CHECK_CONCURRENCY = 4;

/**
 * Asks operators other than the list's for every account this owner has for each mint, associated or
 * not. They refuse the full list, and often this read too: a refused mint stays unproven. No answer
 * is kept for a later read, since the token may have been received in between.
 */
async function checkMintsElsewhere(
  rpc: RpcClient,
  endpoints: string[],
  owner: string,
  mints: string[],
  signal?: AbortSignal,
): Promise<{ absent: Set<string>; held: Set<string> }> {
  const absent = new Set<string>();
  const held = new Set<string>();
  const usable = new Set(endpoints);
  // Too many for one scan: start anywhere, so that later scans reach the others.
  const first = mints.length > MAX_MINT_CHECKS ? Math.floor(Math.random() * mints.length) : 0;
  let pending = [...mints.slice(first), ...mints.slice(0, first)].slice(0, MAX_MINT_CHECKS);
  for (let round = 0; round < MINT_CHECK_ROUNDS; round++) {
    for (const endpoint of endpoints) {
      const asked = pending;
      pending = [];
      for (let i = 0; i < asked.length; i += MINT_CHECK_CONCURRENCY) {
        const group = asked.slice(i, i + MINT_CHECK_CONCURRENCY);
        if (signal?.aborted || !usable.has(endpoint)) { pending.push(...group); continue; }
        await Promise.all(group.map(async (mint) => {
          const res = await tryReadTokenAccounts(rpc, endpoint, owner, { mint }, signal);
          if (res.failed || res.undecoded || res.items.some((account) => account.mint !== mint)) {
            // A limit, a refusal by HTTP status or a timeout: this operator is left alone for this read.
            if (res.reason && res.reason !== "error") usable.delete(endpoint);
            pending.push(mint);
          } else if (res.items.some((account) => rawAmountToBigInt(account.amount) > 0n)) {
            held.add(mint);
          } else {
            absent.add(mint);
          }
        }));
      }
    }
  }
  return { absent, held };
}

/** HTTP status, "timeout" or "error": never the upstream text, which can carry a key or a URL. */
function rpcFailureReason(err: unknown): string {
  const message = err instanceof Error ? err.message : "";
  return /^HTTP (\d{3})$/.exec(message)?.[1] ?? (/abort|timeout/i.test(message) ? "timeout" : "error");
}

function rpcOperator(endpoint: string): string {
  return new URL(endpoint).hostname.split(".").slice(-2).join(".");
}

async function tryGetSvmMintInfo(
  rpc: RpcClient,
  endpoints: string[],
  mint: string,
  signal?: AbortSignal,
): Promise<{ decimals?: number; supply?: string } | null> {
  for (const endpoint of endpoints) {
    if (signal?.aborted) return null;
    try {
      const res = await rpc.call<{
        value?: { data?: { parsed?: { info?: { decimals?: number; supply?: string } } } };
      }>(
        endpoint,
        "getAccountInfo",
        [mint, { encoding: "jsonParsed" }],
        { timeoutMs: 3000, signal },
      );
      const info = res.value?.data?.parsed?.info;
      if (info) return info;
    } catch { /* next host */ }
  }
  return null;
}

async function priceSvmNative(
  chain: ChainConfig,
  balance: bigint,
  fxRate: number,
  sources: PricingSourceSet,
  cache: PricingCache,
  errors: string[],
  intraScanCache?: IntraScanCache,
): Promise<WalletAssetPrice> {
  const decimals = Number(chain.CHAIN?.NATIVE_DECIMALS ?? 9);
  const numericBalance = rawAmountToNumber(balance.toString(), decimals);
  const token: PricingToken = {
    key: `native@${chain.key.toLowerCase()}`,
    contract: "native",
    symbol: String(chain.CHAIN?.NATIVE_SYMBOL ?? "SOL"),
    name: String(chain.CHAIN?.NATIVE_NAME ?? chain.CHAIN?.NATIVE_SYMBOL ?? "Solana"),
    chain,
    isNative: true,
  };
  const priced = await priceTokenCascade({ token, fxRate, cache, sources, intraScanCache });
  if (priced.reason) errors.push(`native price: ${priced.reason}`);
  const valueEur = priced.priceEur == null ? null : roundMoney(numericBalance * priced.priceEur);
  return {
    symbol: token.symbol ?? "SOL",
    balance: numericBalance,
    priceEur: priced.priceEur == null ? null : roundUnitPrice(priced.priceEur),
    valueEur,
  };
}

async function priceSvmToken(
  chain: ChainConfig,
  mint: string,
  symbol: string,
  name: string,
  logoUrl: string | undefined,
  metadata: SvmTokenMetadata | undefined,
  balance: number,
  decimals: number,
  fxRate: number,
  sources: PricingSourceSet,
  cache: PricingCache,
  errors: string[],
  intraScanCache?: IntraScanCache,
  skipPriceCache = false,
  requested = false,
): Promise<SvmWalletToken> {
  const token: PricingToken = {
    key: `${chain.key.toLowerCase()}:${mint}`,
    contract: mint,
    symbol,
    name,
    chain,
    isStable: metadata?.isStable,
    peg: metadata?.peg,
    vouched: requested,
  };
  const priced = await priceTokenCascade({
    token,
    fxRate,
    cache,
    sources,
    intraScanCache,
    skipCache: skipPriceCache,
    allowStaleCacheOnMiss: skipPriceCache,
  });
  const identity = resolveSvmTokenIdentity({
    mint,
    symbol,
    name,
    metadata,
    market: { symbol: priced.symbol, name: priced.name },
  });
  if (identity.improved) {
    const placeholder = mint.slice(0, 8);
    const hasCanonicalSymbol = normalizeSvmIdentityValue(metadata?.symbol).length > 0;
    const hasCanonicalName = normalizeSvmIdentityValue(metadata?.name).length > 0;
    const currentSymbolIsPlaceholder = symbol === placeholder;
    const currentNameIsPlaceholder = name === placeholder || name === symbol;
    const learnedSymbol = hasCanonicalSymbol || identity.symbol !== symbol || !currentSymbolIsPlaceholder
      ? identity.symbol
      : "";
    const learnedName = hasCanonicalName || identity.name !== name || !currentNameIsPlaceholder
      ? identity.name
      : "";
    const existing = _svmMetaCache.get(mint);
    const fromMarket = !hasCanonicalSymbol && !hasCanonicalName
      && (normalizeSvmIdentityValue(priced.symbol) === identity.symbol
        || normalizeSvmIdentityValue(priced.name) === identity.name);
    const nextSource: SvmMetaSource = hasCanonicalSymbol || hasCanonicalName
      ? (existing?.source === "metaplex" ? "metaplex" : "canonical")
      : fromMarket
        ? "market"
        : (existing?.source ?? "rpc");
    // Never downgrade Metaplex/canonical identity to market-only.
    if (existing?.source === "metaplex" || existing?.source === "canonical") {
      if (!hasCanonicalSymbol && !hasCanonicalName) {
        /* keep existing canonical/metaplex entry */
      } else {
        rememberSvmMeta(mint, {
          ...metadata,
          symbol: learnedSymbol,
          name: learnedName,
          decimals,
          logoUrl,
          source: nextSource,
        });
      }
    } else {
      rememberSvmMeta(mint, {
        ...metadata,
        symbol: learnedSymbol,
        name: learnedName,
        decimals,
        logoUrl,
        source: nextSource,
      });
    }
  }
  if (priced.reason) errors.push(`${identity.symbol} price: ${priced.reason}`);
  const display = sanitizeSvmDisplayIdentity(mint, identity.symbol, identity.name);
  return {
    mint,
    symbol: display.symbol,
    name: display.name,
    decimals,
    balance,
    ...holdingValue(balance, priced),
    logoUrl,
  };
}

/** Mints that have no name to give, and when they were asked: not again for six hours. */
const _svmNoName = new Map<string, number>();
const NO_NAME_TTL_MS = 6 * 3600_000;
const METADATA_TIME_BUDGET_MS = 6_000;

/**
 * The creator of a mint chooses its picture, and the browser of whoever looks at the wallet loads it:
 * only hosts that serve everybody, and so tell the creator nothing about that person.
 */
const SHARED_IMAGE_HOSTS = new Set(["arweave.net", "www.arweave.net", "ipfs.io", "dweb.link", "nftstorage.link", "gateway.pinata.cloud", "raw.githubusercontent.com", "static.jup.ag"]);
function isSharedImageHost(image: unknown): image is string {
  if (typeof image !== "string") return false;
  try {
    const url = new URL(image);
    return url.protocol === "https:" && SHARED_IMAGE_HOSTS.has(url.hostname);
  } catch { return false; }
}

async function enrichSvmMetadata(rpc: RpcClient, mints: string[], signal?: AbortSignal): Promise<void> {
  const deadline = Date.now() + METADATA_TIME_BUDGET_MS;
  const toAsk = [...new Set(mints)].filter((mint) => Date.now() - (_svmNoName.get(mint) ?? 0) > NO_NAME_TTL_MS).slice(0, 20);
  for (const mint of toAsk) {
    if (signal?.aborted || Date.now() > deadline) return;
    try {
      const asset = await rpc.call<{ content?: { metadata?: { name?: unknown; symbol?: unknown }; links?: { image?: unknown } } } | null>(
        "https://api.mainnet-beta.solana.com", "getAsset", [mint], { timeoutMs: 1_500, signal },
      );
      const name = normalizeSvmIdentityValue(asset?.content?.metadata?.name);
      if (name) {
        const image = asset?.content?.links?.image;
        rememberSvmMeta(mint, {
          symbol: normalizeSvmIdentityValue(asset?.content?.metadata?.symbol) || name.slice(0, 8),
          name,
          decimals: -1,
          logoUrl: isSharedImageHost(image) ? image : undefined,
          source: "metaplex",
        });
        continue;
      }
    } catch { /* Metaplex unavailable, or it does not know this mint */ }
    if (signal?.aborted) return;
    if (_svmNoName.size >= 20_000) _svmNoName.delete(_svmNoName.keys().next().value!);
    _svmNoName.set(mint, Date.now());
  }
}

/** Quick liveness check: single getBalance call to verify wallet is still empty. */
async function quickSvmLivenessCheck(
  rpc: RpcClient,
  endpoints: string[],
  address: string,
  signal?: AbortSignal,
): Promise<boolean> {
  // Returns true if wallet has activity (should do full scan).
  // Returns false if wallet appears empty (negative cache can be served).
  if (!endpoints.length) return true; // No RPC available — assume alive (safe)
  try {
    const ep = endpoints[0]!;
    const res = await rpc.call<{ value: number }>(ep, "getBalance", [address], { timeoutMs: 2000, signal });
    return BigInt(res.value) > 0n;
  } catch {
    return true; // RPC failed — assume wallet might have assets (safe: do full scan)
  }
}

function normalizeChainKey(chainKey: string): string {
  const key = String(chainKey || "").trim().toUpperCase();
  if (key === "SOL") return "SOLANA";
  return key;
}

function rawAmountToBigInt(raw: string | number | bigint): bigint {
  try {
    if (typeof raw === "bigint") return raw;
    if (typeof raw === "number") return BigInt(Math.trunc(raw));
    return BigInt(raw || "0");
  } catch {
    return 0n;
  }
}

function rawAmountToNumber(raw: string | number | bigint, decimals: number): number {
  const value = rawAmountToBigInt(raw);
  const safeDecimals = Math.max(0, Math.trunc(decimals));
  if (safeDecimals === 0) return Number(value.toString());
  if (!(safeDecimals <= MAX_TOKEN_DECIMALS)) return 0;
  const divisor = 10n ** BigInt(safeDecimals);
  const whole = value / divisor;
  const fraction = value % divisor;
  if (fraction === 0n) return Number(whole.toString());
  const fractionText = fraction.toString().padStart(safeDecimals, "0").replace(/0+$/, "");
  return Number(`${whole.toString()}.${fractionText}`);
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}
