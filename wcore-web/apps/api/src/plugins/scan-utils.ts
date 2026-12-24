// Shared scan utilities extracted from scan.ts for reuse across endpoints.
import type { CacheStore, ChainConfig, WalletAssets } from "@wcore/core";
import { linkAbortSignal } from "@wcore/core";
import { walletIdentity } from "../gamification/quest-award.js";
import { EvmAddress, SvmAddress, cacheKey, isAtlasChainKey, type ChainScan } from "@wcore/shared";
import { hasDegradingErrors } from "../server-helpers.js";

export interface TimeoutHandle<T> {
  promise: Promise<T>;
  cancel: () => void;
}

/** Which chains answered during one request, and which failures may be blamed on a chain. */
export function trackChainAnswers(chainOf: (key: string) => ChainConfig | undefined) {
  const answered = new Set<string>();
  return {
    onChainAnswered: (chain: string) => () => { answered.add(chain.toUpperCase()); },
    atFault: (chain: string, addresses: readonly string[]): boolean =>
      !answered.has(chain.toUpperCase()) && addresses.some((address) => addressFitsChain(address, chainOf(chain))),
  };
}

const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

function isBech32(address: string, prefix: string): boolean {
  if (!address.startsWith(`${prefix}1`)) return false;
  const data = [...address.slice(prefix.length + 1)].map((char) => BECH32_CHARSET.indexOf(char));
  if (data.includes(-1)) return false;
  const codes = [...prefix].map((char) => char.charCodeAt(0));
  let checksum = 1;
  for (const value of [...codes.map((code) => code >> 5), 0, ...codes.map((code) => code & 31), ...data]) {
    const top = checksum >>> 25;
    checksum = ((checksum & 0x1ffffff) << 5) ^ value;
    [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3].forEach((term, bit) => { if ((top >> bit) & 1) checksum ^= term; });
  }
  return checksum === 1;
}

function isTonAddress(address: string): boolean {
  const bytes = Buffer.from(address, "base64url");
  if (address.length !== 48 || bytes.length !== 36) return false;
  let crc = 0;
  for (const byte of bytes.subarray(0, 34)) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0)) & 0xffff;
  }
  return crc === bytes.readUInt16BE(34);
}

/** False when this address cannot exist on this chain: a node refusing it says nothing about the chain's health. */
export function addressFitsChain(address: string, chain: ChainConfig | undefined): boolean {
  switch (chain?.vm) {
    case "EVM": return EvmAddress.safeParse(address).success;
    case "SVM": return SvmAddress.safeParse(address).success;
    case "COSMOS": return isBech32(address, String(chain.CHAIN?.BECH32_PREFIX ?? ""));
    case "TON": return isTonAddress(address);
    default: return true;
  }
}

/** The search for new tokens fell short (explorer, or transfer logs refused by the nodes). */
const TOKEN_SEARCH_ERROR = /^(explorer |\[logs\] |https?:\/\/\S+: )/;

/**
 * What a finished chain scan means for that chain's circuit breaker.
 *
 * This lived inline in each handler, and the synchronous one both charged a failure in
 * its catch and charged it again when the placeholder result reached the aggregation
 * loop. Every timeout therefore counted twice and the breaker opened at half its
 * configured threshold. Keeping the decision in one place makes that impossible.
 *
 * A scan that reports errors yet still returned usable data is deliberately neither:
 * counting it as a failure would punish a partially degraded chain that is still
 * serving, and counting it as a success would hide a real problem. The same goes for an
 * empty wallet whose only errors come from the search for new tokens: the chain answered.
 */
export function chainCircuitOutcome(assets: {
  errors?: unknown[] | null;
  totalValueEur?: number | null;
  tokens?: unknown[] | null;
}): "success" | "failure" | "degraded" {
  const errors = assets.errors ?? [];
  if (!hasDegradingErrors(errors)) return "success";
  const hasValue = (assets.totalValueEur ?? 0) > 0 || (assets.tokens ?? []).length > 0;
  const chainAnswered = hasValue || !hasDegradingErrors(errors.filter((error) => !TOKEN_SEARCH_ERROR.test(errorMessage(error))));
  return chainAnswered ? "degraded" : "failure";
}

/**
 * Applies {@link chainCircuitOutcome} to a breaker. The breaker is shared by every visitor, so a failure only
 * counts when `chainAtFault`: the chain did not answer, about an address that can exist on it.
 */
export function applyChainCircuitOutcome(
  breaker: { onFailure: () => void; onSuccess: () => void },
  assets: Parameters<typeof chainCircuitOutcome>[0],
  chainAtFault = true,
): void {
  const outcome = chainCircuitOutcome(assets);
  if (outcome === "failure" && chainAtFault) breaker.onFailure();
  else if (outcome === "success") breaker.onSuccess();
}

/**
 * Race a factory against a deadline. The factory receives an AbortController's
 * signal: when the deadline fires, the signal is aborted BEFORE the wrapper
 * rejects, so the underlying promise (e.g. an engine scan calling RPC) can
 * observe `signal.aborted === true` and short-circuit its internal fetches.
 *
 * Use `cancel()` to abort early without waiting for the deadline (e.g. when
 * the caller has already given up for another reason).
 *
 * `parentSignal` lets a whole job cancel every chain it started. Without it a job
 * killed by a TTL guard only changed its own status: the chains it had launched kept
 * calling RPCs to completion for a result nobody would ever read.
 */
export function runWithTimeout<T>(factory: (signal: AbortSignal) => Promise<T>, ms: number, parentSignal?: AbortSignal): TimeoutHandle<T> {
  const controller = new AbortController();
  const timeoutError = new Error(`chain_timeout: exceeded ${ms}ms`);
  const unlinkParent = linkAbortSignal(parentSignal, controller);

  let resolveOuter!: (value: T) => void;
  let rejectOuter!: (err: unknown) => void;
  const outer = new Promise<T>((resolve, reject) => {
    resolveOuter = resolve;
    rejectOuter = reject;
  });

  let settled = false;
  const settle = (action: "resolve" | "reject", value: unknown) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    unlinkParent();
    if (action === "resolve") resolveOuter(value as T);
    else rejectOuter(value);
  };

  const timer = setTimeout(() => {
    controller.abort();
    settle("reject", timeoutError);
  }, ms);

  factory(controller.signal).then(
    (value) => settle("resolve", value),
    (err) => settle("reject", err),
  );

  return {
    promise: outer,
    cancel: () => {
      if (settled) return;
      controller.abort();
      settle("reject", timeoutError);
    },
  };
}

const MAJOR_PRICEABLE_SYMBOLS = new Set(["AAVE", "AIXBT", "B3", "BNKR", "BTC", "CBETH", "CLANKER", "DAI", "EIGEN", "ETH", "ETHFI", "EURC", "LINK", "MOG", "PENDLE", "RETH", "SOLVBTC", "STETH", "UNI", "USDC", "USDT", "WBTC", "WETH", "WSTETH", "ZORA"]);

export const BALANCE_CACHE_TTL_MS = 3600_000;

export interface BalanceCacheEntry {
  nativeBalance: string;
  nativePriceEur: number | null;
  tokens: Array<{ contract: string; symbol: string; name: string; balance: string; decimals: number; priceEur: number | null }>;
  block: number;
  ts: number;
}

export function getBalanceCacheKey(chain: string, address: string): string {
  return `bal_cache:${chain.toLowerCase()}:${address.toLowerCase()}`;
}

export async function readBalanceCache(cache: CacheStore, chain: string, address: string): Promise<BalanceCacheEntry | null> {
  try {
    const cached = await cache.get<BalanceCacheEntry>(getBalanceCacheKey(chain, address));
    if (cached && (Date.now() - cached.ts) < BALANCE_CACHE_TTL_MS) return cached;
  } catch { /* cache miss */ }
  return null;
}

export function getScanResultCacheKey(address: string, chain: string): string {
  return cacheKey("scanResult", { address: walletIdentity(address), chainKey: chain.toLowerCase() });
}

/** The two operations a scan performs on the shared scan result cache. */
export type ScanResultCache = Pick<CacheStore, "mget" | "set">;

const NO_SCAN_RESULT_CACHE: ScanResultCache = {
  async mget<T>(keys: string[]): Promise<(T | undefined)[]> { return keys.map(() => undefined); },
  async set(): Promise<void> { /* a partial result is never shared */ },
};

/** Bookkeeping field of a cached entry: the custom tokens the scan that wrote it looked up. */
const SCANNED_CUSTOM_TOKENS = "scannedCustomTokens";

/**
 * The scan result cache is keyed by (address, chain) and shared by every caller for hours.
 * What a scan returns also depends on the tokens the caller asked for, so the cache is
 * reached through this guard:
 *
 * - a strict token scan (strictTokens with a token list) returns only part of the wallet on
 *   purpose. Its result neither enters the cache, where every later scan of the address
 *   would read a truncated wallet, nor is answered from it;
 * - every other scan is answered only by an entry written by a scan with the same custom
 *   tokens: anyone may scan any address with a token of their own, whose name, balance and
 *   price they choose. Each entry records that list, which is removed again on the way out.
 */
export function scanResultCacheFor(cache: CacheStore, strictTokens: boolean, customTokens: readonly string[]): ScanResultCache {
  const requested = [...new Set(customTokens.map((token) => token.trim().toLowerCase()).filter(Boolean))].sort();
  if (strictTokens && requested.length > 0) return NO_SCAN_RESULT_CACHE;
  return {
    async mget<T>(keys: string[]): Promise<(T | undefined)[]> {
      const entries = await cache.mget<T>(keys);
      return entries.map((entry) => {
        if (!entry || typeof entry !== "object") return entry;
        const { [SCANNED_CUSTOM_TOKENS]: covered, ...result } = entry as Record<string, unknown>;
        const scanned = Array.isArray(covered) ? covered.map(String) : [];
        return scanned.join() === requested.join() ? (result as T) : undefined;
      });
    },
    async set<T>(key: string, value: T, ttlMs?: number): Promise<void> {
      await cache.set(key, { ...(value as Record<string, unknown>), [SCANNED_CUSTOM_TOKENS]: requested }, ttlMs);
    },
  };
}

export function getEngineCacheForScan(forceRefresh: boolean, vm: string | undefined, cache: CacheStore): CacheStore | undefined {
  if (forceRefresh && (vm === "EVM" || vm === "SVM" || vm === "COSMOS" || vm === "TON")) {
    // Wrap the cache so the engines treat short-circuit keys (empty:*, bal_cache:*)
    // as misses during a force refresh. The wrapped cache still forwards all
    // writes/reads/deletes to the inner store so the next read on another VM
    // (e.g. a fallback retry) sees fresh data.
    return makeBypassingCache(cache);
  }
  return cache;
}

// Prefixes that engines consult to short-circuit a scan (return immediately
// without RPC calls). During a force refresh, the user has explicitly asked
// for fresh data, so we must hide these cached "shortcut" decisions and force
// the engine to re-evaluate against live RPCs.
const BYPASS_PREFIXES = ["empty:", "bal_cache:"];

function makeBypassingCache(inner: CacheStore): CacheStore {
  return {
    async get<T>(key: string): Promise<T | undefined> {
      if (BYPASS_PREFIXES.some((p) => key.startsWith(p))) return undefined;
      return inner.get<T>(key);
    },
    async set<T>(key: string, value: T, ttlMs?: number): Promise<void> {
      await inner.set(key, value, ttlMs);
    },
    async delete(key: string): Promise<void> {
      await inner.delete(key);
    },
    async clear(): Promise<void> {
      await inner.clear();
    },
    async mget<T>(keys: string[]): Promise<(T | undefined)[]> {
      // For each key, return undefined on bypassed prefixes, otherwise delegate.
      return Promise.all(keys.map(async (key) => {
        if (BYPASS_PREFIXES.some((p) => key.startsWith(p))) return undefined;
        return inner.get<T>(key);
      }));
    },
    async add<T>(key: string, value: T, ttlMs?: number): Promise<boolean> {
      return inner.add(key, value, ttlMs);
    },
  };
}

// Cache-read criterion: a cached result is worth serving when it has any value.
export function hasCachedValue(assets: WalletAssets): boolean {
  const tokenCount = assets.tokens?.length ?? 0;
  const totalValue = assets.totalValueEur ?? 0;
  const nativeBalance = Number(assets.native?.balance ?? 0);
  const hasNativePrice = assets.native?.priceEur != null;
  if (nativeBalance > 0 && !hasNativePrice) return false;
  if (hasMajorPriceableTokenWithoutPrice(assets)) return false;
  return tokenCount > 0 || totalValue > 0 || nativeBalance > 0;
}

// A non-EVM scan result is worth retrying when its RPCs failed AND it produced no value.
export function isRetriableNonEvmResult(assets: WalletAssets): boolean {
  if (hasCachedValue(assets)) return false;
  const errors = assets.errors ?? [];
  return errors.some((error) => {
    const message = error.toLowerCase();
    return message.includes("token accounts: no data") ||
      message.includes("balances fetch:") ||
      message.includes("balances http") ||
      message.includes("native balance failed on all") ||
      message.includes("no strict consensus") ||
      message.includes("chain_timeout") ||
      message.includes("rpc") ||
      message.includes("fetch") ||
      message.includes("429") ||
      message.includes("timeout");
  });
}

// Errors are either strings (legacy) or { message: string } objects (current engines).
function errorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && "message" in error) return String((error as { message: unknown }).message);
  return String(error ?? "");
}

// Cache-write criterion: a scan result is safe to cache when it has no errors.
const PARTIAL_RESULT_TTL_MS = 10 * 60_000;

/**
 * What the engines say when a value is missing, old or not priced, and a new reading may do better. The two lists cut
 * for their length are left out: the next reading would cut them again.
 */
const PARTIAL_READING = [
  /balance unavailable|aborted|discovery failed/i,
  /^\[DEGRADED\] (?!token list: |log discovery: )/,
  /^\[compound-v3\] (nodes disagree|discoverer failed)/,
  /^(delegations|unbonding|rewards) (HTTP|error|fetch)\b/,
];

/**
 * Keeps a result for the next readers. A partial one, or one landed after its deadline (`late`), is kept ten minutes
 * only and never takes the place of a complete one.
 */
export async function saveScanResult(cache: Pick<CacheStore, "mget" | "set">, key: string, assets: WalletAssets, ttlMs: number, late = false): Promise<void> {
  if (!shouldCacheAssets(assets)) return;
  type Saved = WalletAssets & { ts: number; partial?: boolean };
  const partial = late || (assets.errors ?? []).some((error) => PARTIAL_READING.some((pattern) => pattern.test(errorMessage(error))));
  if (partial) {
    const [saved] = await cache.mget<Saved>([key]);
    if (saved && !saved.partial) return;
  }
  await cache.set(key, { ...assets, ts: Date.now(), ...(partial ? { partial } : {}) }, partial ? Math.min(ttlMs, PARTIAL_RESULT_TTL_MS) : ttlMs);
}

export function shouldCacheAssets(assets: WalletAssets): boolean {
  const errors = assets.errors ?? [];
  if (errors.some((error) => {
    const message = errorMessage(error).toLowerCase();
    return message.includes("token accounts: no data") ||
      message.includes("balances fetch:") ||
      message.includes("balances http") ||
      message.includes("native balance failed on all");
  })) return false;

  if (hasMajorPriceableTokenWithoutPrice(assets)) return false;

  const tokenCount = assets.tokens?.length ?? 0;
  const totalValue = assets.totalValueEur ?? 0;
  const nativeValue = assets.native?.valueEur ?? 0;
  const nativeBalance = Number(assets.native?.balance ?? 0);
  if (nativeBalance > 0 && assets.native?.priceEur == null) return false;
  if (tokenCount === 0 && totalValue === 0 && nativeValue === 0 && nativeBalance === 0) return false;

  // Don't cache results where >50% of tokens (with positive balance) have no price.
  // This forces re-scanning until prices fill in via the pricing cache.
  const tokensWithBalance = ((assets.tokens ?? []) as Array<Record<string, unknown>>).filter(
    (t) => Number(t.balance ?? 0) > 0,
  );
  if (tokensWithBalance.length > 0) {
    const unpricedCount = tokensWithBalance.filter((t) => t.priceEur == null || !(Number(t.priceEur) > 0)).length;
    if (unpricedCount / tokensWithBalance.length > 0.5) return false;
  }

  return true;
}

function hasMajorPriceableTokenWithoutPrice(assets: WalletAssets): boolean {
  const errors = (assets.errors ?? []).map((e) => errorMessage(e).toUpperCase());
  for (const token of (assets.tokens ?? []) as Array<Record<string, unknown>>) {
    const symbol = String(token.symbol ?? "").toUpperCase();
    if (!MAJOR_PRICEABLE_SYMBOLS.has(symbol)) continue;
    if (Number(token.balance ?? 0) <= 0) continue;
    if (token.priceEur != null) continue;
    if (errors.some((error) => error.includes(`${symbol} PRICE: NO_PRICE`))) return true;
  }
  return false;
}

// Calculate clean chain value by subtracting scam token values from the total.
export function calcCleanChainValue(c: ChainScan, detectScam: typeof import("@wcore/core").detectScam): number {
  const total = c.totals.valueEur;
  let hasLegitimateDebt = false;
  // Zone ATLAS : soldes lus par adresse sur l'API ATLAS (actifs ZRO, USDT, XAUT), aucun airdrop de jeton parasite ; l'anti-arnaque (jeton inconnu
  // au-delà de 100 000 unités) retirerait à tort le ZRO natif du total.
  if (isAtlasChainKey(c.chainKey)) return Math.max(Math.round(total * 100) / 100, 0);
  // The kept values are added up: taken away from a sum that holds it, an absurd value would leave nothing of the rest.
  let kept = 0;
  let removed = false;
  const suspicious = (t: NonNullable<ChainScan["native"]>): boolean => {
    try { return detectScam(t.symbol, t.name, t.balance, t.priceEur, t.contract).isSuspicious; } catch { return false; /* a row that cannot be judged is kept */ }
  };
  for (const t of c.tokens) {
    const value = t.valueEur ?? 0;
    if (t.flags.includes("DEFI")) {
      if (value < 0) hasLegitimateDebt = true;
      kept += value;
    } else if (suspicious(t)) removed = true;
    else kept += value;
  }
  if (c.native && suspicious(c.native)) removed = true;
  else kept += c.native?.valueEur ?? 0;
  let val = removed ? kept : total;
  if (val < 0 && !hasLegitimateDebt) val = 0;
  return Math.round(val * 100) / 100;
}
