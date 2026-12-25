import { handleNotify, type NotifyDeps } from "./gsheet-notify.js";
import { handleTradeAck, handleTradeAckTake, type AckDeps } from "./gsheet-trade-ack.js";
import type { FastifyInstance } from "fastify";
import { safeFetch } from "../lib/safe-http.js";
import { getDeFiPositionMetadata, mapWithConcurrencyLimit, readBoundedJson, withLiquiditySuffix, type CacheStore, type WalletAssets } from "@wcore/core";
import type { ScamEnrichment } from "@wcore/shared";
import { safeEq } from "../admin-auth.js";
import { apiConfig } from "../config.js";
import { summarizeScanErrors } from "../lib/scan-error-summary.js";
import { hasDegradingErrors } from "../server-helpers.js";
import { isChainbaseContract } from "./chainbase-staking.js";
import { goPlusWeight, type ScamEnrichmentLoader, type ScamScanLogEntry } from "./scam-enrichment.js";
import { runWithTimeout } from "./scan-utils.js";
import type { StockValuation } from "../stocks/stock-valuation.js";

export interface GsheetScamEnrichment {
  loader: ScamEnrichmentLoader;
  logDecision: (entry: ScamScanLogEntry) => void;
}

export interface GsheetFxTelemetry {
  rate: number;
  ts: number | null;
  sources: string[];
  runtime: "gsheet" | "web";
  fxMetadata?: unknown;
}

export interface GsheetCryptoPortfolioRow {
  canonicalSymbol: string;
  rank: number | null;
  name: string;
  priceEur: number | null;
  marketCapEur: number | null;
}

export interface GsheetCryptoPortfolioSnapshot {
  ok: true;
  generatedAt: string;
  rows: GsheetCryptoPortfolioRow[];
  stats: { ranked: number; unpriced: number };
}

/**
 * The sheet sees a failed scan as a degraded 200, not as an HTTP error: it logs the message and
 * keeps the cache it has.
 */
function failedScanReply(input: GsheetScanInput, message: string) {
  return {
    ok: true,
    chain: String(input.chain || "").toUpperCase(),
    chainName: String(input.chain || ""),
    vm: "",
    timestamp: new Date().toISOString(),
    native: { symbol: "N/A", balance: 0, priceEur: null, valueEur: null },
    tokens: [],
    blockedContracts: [],
    totalValueEur: 0,
    errors: [`[WEB_SCAN_ERROR] ${message} chain=${input.chain}`],
    degraded: true,
    fxRate: 0,
    scanMs: 0,
    cacheStats: { hits: 0, misses: 0, stale: 0, skipped: 0 },
    ...(input.customTokens.length > 0
      ? { requestedTokens: buildGsheetRequestedTokens(input.customTokens, [], [], "scan_failed") }
      : {}),
  };
}

/** The sheet scans one chain at a time, three at once at most (production logs, 19/12). */
export const GSHEET_MAX_CONCURRENT_SCANS = 6;

export interface GsheetPluginOptions {
  token: string;
  cache?: CacheStore;
  priceBatcher?: (input: GsheetPriceBatchInput) => Promise<GsheetPriceBatchResult>;
  /** The signal aborts at the scan deadline or when the caller has gone. */
  scanRunner?: (input: GsheetScanInput, signal: AbortSignal) => Promise<GsheetScanResult>;
  /** Scan deadline; defaults to the ordinary chain scan's (SCAN_CHAIN_TIMEOUT_MS). */
  scanTimeoutMs?: number;
  cacheWriter?: {
    set: (key: string, value: unknown, ttlMs: number) => Promise<unknown>;
    get: (key: string) => Promise<unknown>;
  };
  chainbaseStakingProvider?: (address: string) => Promise<unknown>;
  stockPortfolioProvider?: (opts: { fresh: boolean }) => Promise<GsheetStockPortfolioSnapshot>;
  cryptoPortfolioProvider?: (opts: { fresh: boolean }) => Promise<GsheetCryptoPortfolioSnapshot>;
  /** Soldes Kraken bruts (appelant unique de la cle) ; absent = 503 kraken_unavailable. */
  krakenBalancesProvider?: (opts: { nonceFloor: string | null }) => Promise<
    | { ok: true; balances: Record<string, string>; fetchedAt: string; reused: boolean; nonce: string }
    | { ok: false; status: number; error: string; resumeAt?: string }
  >;
  scamEnrichment?: GsheetScamEnrichment;
  /** Phone notification relay (ntfy); absent = POST /api/gsheet/notify answers 503. */
  notify?: NotifyDeps;
  /** "Trade fait" button: acknowledgement store; absent = both ack routes answer 503. */
  ack?: AckDeps;
}

export interface GsheetPriceBatchInput {
  chain: string;
  tokens: string[];
  /** forceRefresh propagates skipCache so a forced scan never resurrects stale Redis prices. */
  forceRefresh?: boolean;
}

export interface GsheetPriceRecord {
  priceEur: number | null;
  priceUsd: number | null;
  source: string | null;
  /** Epoch ms of the observation, set only for a stale-cache price. */
  priceTs?: number;
  /** See PricingResult.maxValueEur. */
  maxValueEur?: number;
}

export interface GsheetPriceBatchResult {
  fxRate: number;
  prices: Record<string, GsheetPriceRecord>;
}

export interface GsheetScanInput {
  address: string;
  chain: string;
  forceRefresh: boolean;
  strictTokens: boolean;
  customTokens: string[];
  /**
   * Jetons deja affiches dans l'onglet (cache du GSheet). Un jeton detenu dont le prix manque
   * reste affiche a valeur inconnue au lieu d'etre retire comme « sans marche » : une panne de
   * prix ne fait plus disparaitre une position. Aucune protection contre le detecteur
   * d'arnaques (decision du proprietaire du 11/11/2026, audit Codex point 8).
   */
  heldContracts: string[];
  /**
   * Contracts the owner filed as real holdings: they keep a price that comes from a small pool. The sheet
   * also puts the tokens it already shows in customTokens and heldContracts, and anyone can send one: they
   * give no such right. Absent when the sheet could not read them: then customTokens keep their price, and
   * the price repair takes none away. No other effect.
   */
  filedContracts?: string[];
}

export interface GsheetScanResult {
  ok: true;
  chain: string;
  chainName: string;
  vm: string;
  timestamp: string;
  native: unknown;
  tokens: unknown[];
  blockedContracts?: string[];
  /** Every token whose price was removed as absurd (the ABSURD_PRICE errors only give their symbol). Absent if one has no contract. */
  absurdPriceContracts?: string[];
  totalValueEur: number;
  errors: string[];
  degraded: boolean;
  fxRate: number;
  fxMetadata?: import("@wcore/core").FxMetadata | null;
  scanMs: number;
  phases?: unknown;
  cacheStats?: unknown;
  staking?: unknown;
  chainbaseStaking?: unknown;
  wallet?: string;
  /**
   * Un statut explicite par jeton demande (customTokens) : "held" (solde positif), "zero"
   * (zero confirme par une lecture fiable) ou "unknown" (lecture en echec, vote non fiable,
   * delai depasse). Le classeur ne retire un ancien jeton que sur "zero".
   */
  requestedTokens?: GsheetRequestedToken[];
  /** Absent when no node gave its latest block. A halted chain is not degraded: its balances are final. */
  chainHead?: import("@wcore/core").ChainHead;
}

export interface GsheetRequestedToken {
  contract: string;
  status: "held" | "zero" | "unknown";
  reason?: string;
  /** Unreadable, but this response would not list it even with a balance: the sheet can drop its line. */
  filteredBy?: "nft";
}

const REQUESTED_STATUSES = new Set(["held", "zero", "unknown"]);

/**
 * Contrat de reponse : une entree par jeton demande. Un jeton present dans la reponse finale
 * est "held" ; un statut du coeur absent ou invalide devient "unknown" (jamais "zero" par
 * defaut). Un moteur qui ne fournit aucun statut (Cosmos, TON…) n'a d'entree que pour les jetons
 * presents : le classeur garde alors son comportement anterieur pour les autres.
 */
export function buildGsheetRequestedTokens(
  customTokens: string[],
  coreStatuses: unknown,
  presentContracts: Iterable<string>,
  failureReason?: string,
): GsheetRequestedToken[] | undefined {
  if (customTokens.length === 0) return undefined;
  const present = new Set([...presentContracts].map((c) => String(c).trim().toLowerCase()));
  const core = new Map<string, GsheetRequestedToken>();
  const coreProvided = Array.isArray(coreStatuses);
  if (coreProvided) {
    for (const entry of coreStatuses as unknown[]) {
      const e = entry as { contract?: unknown; status?: unknown; reason?: unknown; nonFungible?: unknown } | null;
      const contract = typeof e?.contract === "string" ? e.contract.trim().toLowerCase() : "";
      if (!contract) continue;
      const status = typeof e?.status === "string" && REQUESTED_STATUSES.has(e.status) ? e.status as GsheetRequestedToken["status"] : "unknown";
      core.set(contract, {
        contract, status, ...(typeof e?.reason === "string" ? { reason: e.reason.slice(0, 64) } : {}),
        ...(status === "unknown" && e?.nonFungible === true ? { filteredBy: "nft" as const } : {}),
      });
    }
  }
  const out: GsheetRequestedToken[] = [];
  const seen = new Set<string>();
  for (const raw of customTokens) {
    const contract = raw.trim().toLowerCase();
    if (!contract || seen.has(contract)) continue;
    seen.add(contract);
    if (present.has(contract)) { out.push({ contract, status: "held" }); continue; }
    if (failureReason) { out.push({ contract, status: "unknown", reason: failureReason }); continue; }
    const fromCore = core.get(contract);
    if (fromCore) {
      // Lu par le coeur puis retire par le filtrage (arnaque, sans marche) : le statut du solde
      // reste vrai ; le classeur traite cette absence comme avant.
      out.push(fromCore);
    } else if (coreProvided) {
      out.push({ contract, status: "unknown", reason: "no_status" });
    }
  }
  return out;
}

/** For the log: how many tokens per status, with the reason only when it is one of our own plain codes. */
function countRequestedStatuses(tokens: GsheetRequestedToken[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { status, reason, filteredBy } of tokens) {
    const key = (reason === undefined ? status : `${status}:${/^[a-z_]{1,40}$/.test(reason) ? reason : "other"}`) + (filteredBy ? `:${filteredBy}` : "");
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

function presentScanContracts(result: { tokens?: unknown }): string[] {
  const tokens = Array.isArray(result.tokens) ? result.tokens : [];
  return tokens.map(gsheetTokenId).filter(Boolean);
}

export interface GsheetStockPortfolioRow {
  canonicalTicker: string;
  sourceTicker: string | null;
  yahooTicker: string | null;
  bitpandaSymbol: string | null;
  bitpandaAliases: string[];
  rank: number | null;
  company: string;
  country: string | null;
  priceNative: number | null;
  currency: string | null;
  priceEur: number | null;
  marketCapUsd: number | null;
  marketCapEur: number | null;
  supply: number | null;
  heldQuantity: number;
  heldValueEur: number | null;
  unitsPerReceipt: number;
  priceSource: string | null;
  fallbackSource: string | null;
  priceStale: boolean;
  holdingStale: boolean;
  updatedAt: string;
  errors: Array<{ code: string; message: string }>;
  /**
   * WC-10: explicit distinction between the reference/spot price (`priceEur`) and the
   * executable claim value. `priceEur` above stays the compatible reference; `valuation`
   * adds the executable side (UNKNOWN unless a verifiable venue source exists) and the
   * guarded premium/discount. Optional/additive — never required by existing callers.
   */
  valuation?: StockValuation;
}

export interface GsheetStockPortfolioSnapshot {
  ok: true;
  generatedAt: string;
  ownerAddress: string;
  dynamicLimit: number;
  holdingsStale: boolean;
  rows: GsheetStockPortfolioRow[];
  stats: {
    ranked: number;
    held: number;
    heldOutsideRankedUniverse: number;
    pricedFresh: number;
    pricedStale: number;
    unpriced: number;
  };
}

// Shared with the stock and CEX code; re-exported here for the existing imports.
export { mapWithConcurrencyLimit };

function tokenNumberField(obj: unknown, key: string): number | null {
  const value = (obj as Record<string, unknown> | undefined)?.[key];
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// v0.3.x: WCT Stake dynamic liquidity status — setWCTStakeLockStatusFetcher allows
// tests to inject a fake fetcher. The production fetcher is set by the API server
// startup via injectWCTStakeLockStatusFetcher() and uses the dynamic lockUntil query.
type LiquidityStatus = "flex" | "lock" | "unknown";
type RpcLike = { ethCall: (endpoint: string, contract: string, data: string) => Promise<string> };
type WCTStakeFetcher = (userAddress: string, rpc: RpcLike, endpoint: string) => Promise<LiquidityStatus> | LiquidityStatus;

let wctStakeFetcher: WCTStakeFetcher | null = null;
const WCT_STAKE_STATUS_TTL_MS = 60_000;
const wctStakeStatusCache = new Map<string, { status: LiquidityStatus; expiresAt: number }>();

export function injectWCTStakeLockStatusFetcher(fetcher: WCTStakeFetcher): void {
  wctStakeFetcher = fetcher;
}

// Test-only override: lets unit tests provide a fake RPC stub + fetcher without
// requiring the @wcore/core helpers to be loaded.
export function setWCTStakeLockStatusFetcher(fetcher: WCTStakeFetcher | null, _rpc?: RpcLike | null): void {
  wctStakeFetcher = fetcher;
  wctStakeStatusCache.clear();
}

// Production: query the WCT Stake contract for the user's lockUntil timestamp and
// return flex when the lock has expired. Caches the result per (chain, address) to
// avoid duplicate RPC calls within a scan.
export async function precomputeWCTStakeLockStatus(
  chain: string,
  userAddress: string | undefined,
): Promise<void> {
  if (chain !== "OPTIMISM") return;
  if (!userAddress) return;
  if (!wctStakeFetcher) return;
  const cacheKey = `${chain}:${userAddress.toLowerCase()}`;
  const cached = wctStakeStatusCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return;
  wctStakeStatusCache.delete(cacheKey);
  // Anyone may scan any address: the oldest answers leave first, they are worth a minute only.
  if (wctStakeStatusCache.size >= 5_000) wctStakeStatusCache.delete(wctStakeStatusCache.keys().next().value!);
  try {
    const endpoints = await getOptimismRpcEndpoints();
    if (endpoints.length === 0) {
      wctStakeStatusCache.set(cacheKey, { status: "flex", expiresAt: Date.now() + WCT_STAKE_STATUS_TTL_MS });
      return;
    }
    const rpc: RpcLike = {
      ethCall: async (endpoint, to, data) => {
        const r = await safeFetch(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to, data }, "latest"] }),
          signal: AbortSignal.timeout(3000),
        });
        if (!r.ok) throw new Error(`HTTP_${r.status}`);
        const j = (await readBoundedJson(r, 2 * 1024 * 1024)) as { error?: { message: string }; result?: string };
        if (j.error) throw new Error(j.error.message);
        return j.result || "0x";
      },
    };
    const result = await wctStakeFetcher(userAddress, rpc, endpoints[0]!);
    wctStakeStatusCache.set(cacheKey, { status: result || "flex", expiresAt: Date.now() + WCT_STAKE_STATUS_TTL_MS });
  } catch {
    wctStakeStatusCache.set(cacheKey, { status: "flex", expiresAt: Date.now() + WCT_STAKE_STATUS_TTL_MS });
  }
}

let cachedOptimismEndpoints: string[] | null = null;
async function getOptimismRpcEndpoints(): Promise<string[]> {
  if (cachedOptimismEndpoints) return cachedOptimismEndpoints;
  try {
    const core = await import("@wcore/core");
    cachedOptimismEndpoints = core.getRpcEndpoints("OPTIMISM");
  } catch {
    cachedOptimismEndpoints = [];
  }
  return cachedOptimismEndpoints;
}

function unwrapAddressLike(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "address" in value) {
    const inner = (value as Record<string, unknown>).address;
    if (typeof inner === "string") return inner;
  }
  return undefined;
}
// The underlying tokens (DAYS, SWEET, WCT) have no DefiLlama coverage, so their
// price comes from DexScreener/GT during the same scan. This post-scan step
// mirrors the underlying's priced value onto the staked variant so both rows
// display consistent totals without inventing a new price feed.
const STAKED_PRICE_MIRRORS: Record<string, Record<string, { underlying: string; symbol: string; negate?: boolean }>> = {
  BASE: {
    "0x8a337e3f2b63e869b085354ce28dd5902a5db038": { underlying: "0xb58372a5bb18e10229e680d8bcc4201ca3c98301", symbol: "DAYS" }, // SDAYS
    "0x9ebe195d685f90b9be3449fe0628af20e15f729b": { underlying: "0x8da2a47f76d928a97a8f44498db25aa787198087", symbol: "SWEET" }, // SSWEET
  },
  OPTIMISM: {
    "0xf368f535e329c6d08dff0d4b2da961c4e7f3fcaf": { underlying: "0xef4461891dfb3ac8572ccf7c794664a8dd927945", symbol: "WCT" }, // WCT Claimable
    "0x521b4c065bbdbe3e20b3727340730936912dfa46": { underlying: "0xef4461891dfb3ac8572ccf7c794664a8dd927945", symbol: "WCT" }, // WCT Stake
    "0xe36a30d249f7761327fd973001a32010b521b6fd": { underlying: "native", symbol: "ETH", negate: true },
    "0xe36a30d249f7761327fd973001a32010b521b6fd|comp wrseth": { underlying: "native", symbol: "wrsETH" },
  },
};

export function applyStakedPriceMirrors(result: GsheetScanResult): GsheetScanResult {
  const chain = String(result.chain || "").toUpperCase();
  const mirrors = STAKED_PRICE_MIRRORS[chain];
  const tokens = Array.isArray(result.tokens) ? result.tokens : [];
  if (!mirrors && tokens.every((token) => !(token as Record<string, unknown>).defi && !getDeFiPositionMetadata(chain, String((token as Record<string, unknown>).contract || ""), String((token as Record<string, unknown>).symbol || "")))) return result;
  const chainMirrors = mirrors ?? {};

  // v0.3.x: For Compound V3 collateral positions, the engine returns the Comet contract
  // (call target) but the cToken address as balanceSelectorExtraArgs[0]. The Sheet must
  // display the cToken contract for the user; the Comet stays in defi for the call.
  const userAddress = unwrapAddressLike((result as unknown as Record<string, unknown>).wallet) ?? unwrapAddressLike((result as unknown as Record<string, unknown>).address);
  const priceByContract = new Map<string, { priceEur: number; valueEur: number | null; source: string | null }>();
  for (const t of tokens) {
    const contract = String((t as Record<string, unknown>).contract || "").toLowerCase();
    if (!contract) continue;
    const priceEur = tokenNumberField(t, "priceEur");
    if (priceEur == null || priceEur <= 0) continue;
    const valueEur = tokenNumberField(t, "valueEur");
    const source = (t as Record<string, unknown>).source != null ? String((t as Record<string, unknown>).source) : null;
    priceByContract.set(contract, { priceEur, valueEur, source });
  }
  function metadataForToken(token: unknown) {
    const rec = token as Record<string, unknown>;
    return getDeFiPositionMetadata(chain, String(rec.contract || ""), String(rec.symbol || ""));
  }
  const updated = tokens.map((t) => {
    const contract = String((t as Record<string, unknown>).contract || "").toLowerCase();
    const sym = String((t as Record<string, unknown>).symbol || "").toLowerCase();
    const registryMeta = metadataForToken(t);
    // v0.3.x: on-chain discovered positions (e.g. Compound V3 cTokens) carry their
    // own liquidityStatus / type / underlying on the token.defi object. Use it after
    // registry metadata so suffix + pricing logic works without a registry entry.
    const tokenDefi = (t as Record<string, unknown>).defi as
      | { type?: "lending_collateral" | "lending_debt" | "staking_locked" | "claimable" | "liquid_staking" | "vault_share" | "real_world_asset" | "wallet_token" | "unknown_defi"; liquidityStatus?: "flex" | "lock" | "unknown"; underlying?: string; pricing?: { mode: "mirror_underlying" | "mirror_native" | "direct" | "none"; sign?: "asset" | "debt" } }
      | undefined;
    const meta = registryMeta ?? tokenDefi;
    let tokenLiqStatus = registryMeta?.liquidityStatus ?? ((t as Record<string, unknown>).liquidityStatus as string | undefined) ?? tokenDefi?.liquidityStatus;
    // v0.3.x: WCT Stake lockUntil query for dynamic [Lock] → [Flex] transition.
    if (sym === "wct stake" && contract === "0x521b4c065bbdbe3e20b3727340730936912dfa46" && userAddress) {
      const dynamic = wctStakeStatusCache.get(`OPTIMISM:${userAddress.toLowerCase()}`);
      if (dynamic && dynamic.expiresAt > Date.now()) tokenLiqStatus = dynamic.status;
    }
    const effectiveMeta = meta ?? (tokenLiqStatus ? { type: (tokenDefi?.type ?? "lending_collateral") as "lending_collateral", liquidityStatus: tokenLiqStatus as "flex" | "lock" | "unknown" } : undefined);
    const metadataPricing = meta?.pricing;
    const metadataUnderlying = meta?.underlying;
    const compatibilityMirror = chainMirrors[`${contract}|${sym}`] ?? chainMirrors[contract];
    const mirrorUnderlying = metadataPricing?.mode === "mirror_underlying"
      ? metadataUnderlying
      : metadataPricing?.mode === "mirror_native"
        ? "native"
        : undefined;
    let mirror;
    if (metadataPricing && mirrorUnderlying) {
      mirror = {
        underlying: mirrorUnderlying,
        symbol: compatibilityMirror?.underlying.toLowerCase() === mirrorUnderlying.toLowerCase()
          ? compatibilityMirror.symbol
          : mirrorUnderlying === "native"
            ? String((result.native as Record<string, unknown> | undefined)?.symbol || "native")
            : mirrorUnderlying,
        negate: metadataPricing.sign === "debt",
      };
    } else if (!metadataPricing) {
      // Compatibility mirrors are only a fallback when no explicit pricing mode exists.
      mirror = compatibilityMirror;
    }
    // v0.3.x: For Compound V3 collateral positions, the displayed contract must
    // be the cToken (in balanceSelectorExtraArgs[0]), not the Comet call target.
    const extraArgs = (t as Record<string, unknown>).balanceSelectorExtraArgs as string[] | undefined;
    let displayToken: Record<string, unknown> = t as Record<string, unknown>;
    if (
      chain === "OPTIMISM" &&
      sym.startsWith("comp ") &&
      !sym.includes("borrow") &&
      Array.isArray(extraArgs) &&
      extraArgs.length >= 1 &&
      typeof extraArgs[0] === "string" &&
      /^0x[0-9a-fA-F]{64}$/.test(extraArgs[0])
    ) {
      const cTokenAddress = "0x" + extraArgs[0]!.slice(-40);
      displayToken = { ...displayToken, contract: cTokenAddress.toLowerCase() };
    }
    if (!mirror && effectiveMeta) {
      const originalName = String((t as Record<string, unknown>).name || "");
      return { ...displayToken, name: withLiquiditySuffix(originalName, { ...effectiveMeta, liquidityStatus: (tokenLiqStatus as LiquidityStatus) ?? effectiveMeta.liquidityStatus }) };
    }
    if (!mirror) return displayToken;
    let underlyingPriced: { priceEur: number; valueEur: number | null; source: string | null } | undefined;
    if (mirror.underlying === "native") {
      const nativePrice = tokenNumberField(result.native, "priceEur");
      if (nativePrice != null && nativePrice > 0) {
        underlyingPriced = { priceEur: nativePrice, valueEur: null, source: "native" };
      }
    } else {
      underlyingPriced = priceByContract.get(mirror.underlying.toLowerCase());
    }
    if (!underlyingPriced) {
      if (effectiveMeta) {
        const originalName = String((t as Record<string, unknown>).name || "");
        return { ...displayToken, name: withLiquiditySuffix(originalName, { ...effectiveMeta, liquidityStatus: (tokenLiqStatus as LiquidityStatus) ?? effectiveMeta.liquidityStatus }) };
      }
      return displayToken;
    }
    const rawBalance = tokenNumberField(t, "balance") ?? 0;
    const negate = !!mirror.negate;
    const magnitude = Math.abs(rawBalance);
    const displayBalance = negate ? -magnitude : rawBalance;
    const newValue = (negate ? magnitude > 0 : rawBalance > 0) ? roundMoney(magnitude * underlyingPriced.priceEur) : null;
    const displayValue = negate && newValue != null ? -newValue : newValue;
    const originalName = String((t as Record<string, unknown>).name || "");
    const name = effectiveMeta ? withLiquiditySuffix(originalName, { ...effectiveMeta, liquidityStatus: (tokenLiqStatus as LiquidityStatus) ?? effectiveMeta.liquidityStatus }) : originalName;
    const sourceLabel = `staked-mirror:${mirror.symbol}` + (negate ? " (debt)" : "");
    return { ...displayToken, name, balance: displayBalance, priceEur: underlyingPriced.priceEur, valueEur: displayValue, source: sourceLabel };
  });
  const tokenValue = updated.reduce<number>((sum, t) => sum + (tokenNumberField(t, "valueEur") ?? 0), 0);
  const nativeValue = tokenNumberField(result.native, "valueEur") ?? 0;
  return { ...result, tokens: updated, totalValueEur: roundMoney(nativeValue + tokenValue) };
}

export function applyDeFiPositionMirrorsToWalletAssets(chain: string, wallet: string, assets: WalletAssets): WalletAssets {
  const result = applyStakedPriceMirrors({
    ok: true,
    chain,
    chainName: assets.chainName ?? chain,
    vm: "EVM",
    timestamp: new Date().toISOString(),
    native: assets.native,
    tokens: assets.tokens,
    totalValueEur: assets.totalValueEur ?? 0,
    errors: assets.errors ?? [],
    degraded: (assets.errors?.length ?? 0) > 0,
    fxRate: 0,
    scanMs: assets.scanMs ?? 0,
    cacheStats: assets.cacheStats,
    wallet,
  });
  return {
    ...assets,
    tokens: result.tokens as WalletAssets["tokens"],
    totalValueEur: result.totalValueEur,
  } as WalletAssets;
}

function tokenStringField(obj: unknown, key: string): string {
  const value = (obj as Record<string, unknown> | undefined)?.[key];
  return value == null ? "" : String(value);
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

function isNonPortfolioGsheetToken(token: unknown, protectedContracts?: Set<string>): boolean {
  const id = gsheetTokenId(token).toLowerCase();
  if (id && protectedContracts?.has(id)) return false;
  // Same mark, same outcome as an unreadable one: filteredBy promises that it would not be listed.
  if ((token as { nonFungible?: unknown } | null)?.nonFungible === true) return true;

  const standard = ["type", "tokenType", "standard", "interface", "assetType"]
    .map((key) => tokenStringField(token, key).toLowerCase())
    .join(" ");
  if (/erc\s*-?\s*(721|1155)|\bnft\b|non[-_\s]?fungible|\bsbt\b|soulbound/.test(standard)) return true;

  const balance = tokenNumberField(token, "balance") ?? 0;
  const decimals = tokenNumberField(token, "decimals");
  const priceEur = tokenNumberField(token, "priceEur") ?? 0;
  const valueEur = tokenNumberField(token, "valueEur") ?? 0;
  if (decimals === 0 && balance > 0 && Number.isInteger(balance) && priceEur <= 0 && valueEur <= 0) return true;

  const symbol = tokenStringField(token, "symbol");
  const name = tokenStringField(token, "name");
  const text = `${symbol} ${name}`.toLowerCase();
  if (!text.trim()) return false;

  return /\bnft\b|\bonft\b|\bsbt\b|badge|score|reputation|\bpin\b|\bcard\b|name service|\.scroll\b|scroll hunter|scroll pro hunter|originscroll|hypatlas|layer3\s*cube|nomis|score\b|galxe|rhino\.fi|alpha key|early bird|scrollien|monochrome wings|fantastical tiefling|glitch girl|myster|anubis|chimp|homocryptus|deesscroll|pinksale|stellaire|n2m|atlas|atari|gmcards|cosmic surprise|cosmic\b|volcra|lair cards|celestial spire|intergalactic|zodiac|space mission|stellaire|nomiss|gate\b|gatequest|homo cryptus|c28|cwn\b|cwn scroll|layer zero expedition|scroll name service|zns|stellaire|tiefling|hunter\b|dragonpark|defusion|soul drops|soul\b|test token|test\b|testnft|testtoken|lz\bnft|\blznft/.test(text);
}

// "No market" = token has zero on-chain price AND no DEX/CoinGecko/DefiLlama coverage.
// These tokens typically have $0 24h volume, no GeckoTerminal pools, and no CoinGecko listing,
// so any "price" would be a fabrication. Filtered (not priced) to avoid phantom totals.
// Always skipped for explicitly protected contracts (custom tokens, I2:I, admin approved)
// and for whitelisted known tokens (xGRAIL, aRUSDC, etc.) that the pricing cascade treats as such.
function isNoMarketToken(token: unknown, protectedContracts?: Set<string>, knownTokens?: Set<string>): boolean {
  const id = gsheetTokenId(token).toLowerCase();
  if (id && protectedContracts?.has(id)) return false;
  if (id && knownTokens?.has(id)) return false;
  const priceEur = tokenNumberField(token, "priceEur");
  if (priceEur == null) return true;
  if (!Number.isFinite(priceEur) || priceEur <= 0) return true;
  return false;
}

/** Wrapped ether where the registry does not list it: OP Stack chains, Linea, Scroll. */
const WRAPPED_ETHER = ["0x4200000000000000000000000000000000000006", "0xe5d7c2a44ffddf6b295a15c148167daaaf5cf34f", "0x5300000000000000000000000000000000000004"];

function isAbsurdGsheetPrice(token: unknown, listedContracts: ReadonlySet<string>): boolean {
  const priceEur = tokenNumberField(token, "priceEur");
  const valueEur = tokenNumberField(token, "valueEur");
  const symbol = tokenStringField(token, "symbol").toUpperCase();
  const trustedLargeValueSymbols = new Set(["ETH", "WETH", "USDC", "USDT", "DAI", "WBTC", "BTC", "SOL", "BNB", "LINK", "AAVE", "UNI", "OP", "ARB", "SOLVBTC", "CBBTC", "BTCB"]);
  if (priceEur != null && (!Number.isFinite(priceEur) || priceEur > 1_000_000_000)) return true;
  if (valueEur != null && (!Number.isFinite(valueEur) || valueEur > 1_000_000_000)) return true;
  // Anyone can name a token WETH: a big value needs the main token's own address.
  const trusted = trustedLargeValueSymbols.has(symbol) && listedContracts.has(gsheetTokenId(token).toLowerCase());
  if (valueEur != null && priceEur != null && !trusted && valueEur > (priceEur > 1 ? 100_000 : 1_000_000)) return true;
  return false;
}

function gsheetTokenId(token: unknown): string {
  return tokenStringField(token, "contract") || tokenStringField(token, "address") || tokenStringField(token, "mint") || tokenStringField(token, "denom");
}

/**
 * A scan whose price repair failed: same balances and prices, plus a degrading error with a stable
 * code. The raw exception text stays in the server log: relayed, it could end like a benign
 * « price: NO_PRICE » gap (API and sheet both forgive those) and could carry anything.
 */
export const GSHEET_PRICE_REPAIR_FAILED = "[PRICE_REPAIR_FAILED] price_batch_failed";
export function markGsheetPriceRepairFailed(result: GsheetScanResult): GsheetScanResult {
  const errors = [...(Array.isArray(result.errors) ? result.errors : []), GSHEET_PRICE_REPAIR_FAILED];
  return { ...result, errors, degraded: true };
}

/**
 * Tokens with a positive balance and neither a price nor a positive value: price and value become
 * null (unknown). A token with a positive value keeps it (the sheet derives its price from it).
 */
export function withUnknownValueForUnpricedTokens<T>(result: T): T {
  const tokens = (result as { tokens?: unknown }).tokens;
  if (!Array.isArray(tokens)) return result;
  return {
    ...(result as Record<string, unknown>),
    tokens: tokens.map((token) => {
      const unpriced = (tokenNumberField(token, "balance") ?? 0) > 0
        && (tokenNumberField(token, "priceEur") ?? 0) <= 0
        && (tokenNumberField(token, "valueEur") ?? 0) <= 0;
      return unpriced ? { ...(token as Record<string, unknown>), priceEur: null, valueEur: null } : token;
    }),
  } as T;
}

async function repairMissingGsheetScanPrices(
  result: GsheetScanResult,
  input: GsheetScanInput,
  batcher: (input: GsheetPriceBatchInput) => Promise<GsheetPriceBatchResult>,
): Promise<GsheetScanResult> {
  const tokens = Array.isArray(result.tokens) ? result.tokens : [];
  const missing = tokens
    .map((token) => ({ token, id: gsheetTokenId(token).toLowerCase() }))
    .filter(({ token, id }) => id && (tokenNumberField(token, "balance") ?? 0) > 0 && (tokenNumberField(token, "priceEur") ?? 0) <= 0);
  if (missing.length === 0) return result;

  const repairIds = [...new Set(missing.map((m) => m.id))].slice(0, apiConfig.integrations.gsheetScanPriceRepairLimit);
  if (repairIds.length === 0) return result;

  const { holdingValue } = await import("@wcore/core");
  const owned = input.filedContracts && new Set(input.filedContracts.map((contract) => contract.toLowerCase()));
  const priceResult = await batcher({ chain: input.chain, tokens: repairIds, forceRefresh: input.forceRefresh === true });
  const repairedSymbols = new Set<string>();
  const repairedTokens = tokens.map((token) => {
    const id = gsheetTokenId(token).toLowerCase();
    const rec = id ? priceResult.prices[id] : undefined;
    if (!rec || typeof rec.priceEur !== "number" || !Number.isFinite(rec.priceEur) || rec.priceEur <= 0) return token;
    const balance = tokenNumberField(token, "balance") ?? 0;
    // The scan may have left this token unpriced because its pool could never pay for it.
    if (owned && !owned.has(id) && holdingValue(balance, rec).priceEur == null) return token;
    repairedSymbols.add(tokenStringField(token, "symbol"));
    return {
      ...(token as Record<string, unknown>),
      priceEur: rec.priceEur,
      valueEur: roundMoney(balance * rec.priceEur),
      priceSource: rec.source,
      ...(rec.source === "cache-stale" ? { priceStale: true, ...(rec.priceTs != null ? { priceTs: rec.priceTs } : {}) } : {}),
    };
  });
  if (repairedSymbols.size === 0) return result;

  const errors = (Array.isArray(result.errors) ? result.errors : []).filter((err) => {
    const s = String(err || "");
    for (const symbol of repairedSymbols) {
      if (symbol && s === `${symbol} price: NO_PRICE`) return false;
    }
    return true;
  });
  const nativeValue = tokenNumberField(result.native, "valueEur") ?? 0;
  const tokenValue = repairedTokens.reduce<number>((sum, token) => sum + (tokenNumberField(token, "valueEur") ?? 0), 0);
  return { ...result, tokens: repairedTokens, totalValueEur: roundMoney(nativeValue + tokenValue), errors, degraded: hasDegradingErrors(errors) };
}

async function injectChainbaseStakingTokens(
  result: GsheetScanResult,
  address: string,
  cache?: CacheStore,
  provider?: (address: string) => Promise<unknown>,
  heldContracts: string[] = [],
): Promise<GsheetScanResult> {
  if (String(result.chain || "").toUpperCase() !== "BASE") return result;
  try {
    const cb = provider
      ? ((await provider(address)) as Awaited<ReturnType<typeof defaultChainbaseProvider>>)
      : (await defaultChainbaseProvider(address));
    if (cb.locked <= 0 && cb.claimable <= 0) return result;
    const core = await import("@wcore/core");
    const chain = core.getChain(String(result.chain || "BASE"));
    let priceEur: number | null = null;
    if (chain) {
      try {
        const fxRate = await core.getEurUsdRate();
        const priceCache = cache ? new core.RedisPricingCache(cache) : new core.MemoryPricingCache();
        const sources = core.buildSources(priceCache, chain, cache);
        const priced = await core.priceTokenCascade({
          token: {
            key: `${String(chain.key).toLowerCase()}:${cb.tokenAddress}`,
            contract: cb.tokenAddress,
            symbol: "C",
            chain,
          },
          fxRate,
          cache: priceCache,
          sources,
          allowCoinGeckoTokenFallback: true,
        });
        if (priced.priceEur && priced.priceEur > 0) {
          priceEur = priced.priceEur;
        }
      } catch {
        // C price unavailable, leave priceEur null
      }
    }
    const lockedValue = priceEur ? roundMoney(cb.locked * priceEur) : null;
    const claimableValue = priceEur ? roundMoney(cb.claimable * priceEur) : null;
    const stakingLiquidityStatus = cb.liquidityStatus === "flex" ? "flex" : "lock";
    // Chainbase delegations only become flexible after undelegate() creates a
    // mature undelegateRequests(tokenId). Otherwise they remain locked.
    const lockedName = withLiquiditySuffix("Chainbase Staking", { type: "staking_locked", liquidityStatus: stakingLiquidityStatus });
    const claimableName = withLiquiditySuffix("Chainbase Airdrop", { type: "claimable", liquidityStatus: "flex" });
    const injected = [
      {
        contract: cb.stakingContract,
        symbol: "C-Locked",
        name: lockedName,
        decimals: 18,
        balance: cb.locked,
        priceEur,
        valueEur: lockedValue,
        source: "chainbase_staking",
        chainbaseRole: "locked",
        defi: { protocol: "chainbase-staking", type: "staking_locked", liquidityStatus: stakingLiquidityStatus, confidence: "high" },
      },
      {
        contract: cb.airdropContract,
        symbol: "C-Airdrop",
        name: claimableName,
        decimals: 18,
        balance: cb.claimable,
        priceEur,
        valueEur: claimableValue,
        source: "chainbase_airdrop",
        chainbaseRole: "claimable",
        defi: { protocol: "chainbase-airdrop", type: "claimable", liquidityStatus: "flex", confidence: "high" },
        ...(cb.claimableTxHash ? { claimableTxHash: cb.claimableTxHash } : {}),
        ...(cb.claimableProjectId != null ? { claimableProjectId: cb.claimableProjectId } : {}),
      },
    ];
    const tokens = Array.isArray(result.tokens) ? [...result.tokens, ...injected] : injected;
    return { ...result, tokens, chainbaseStaking: cb };
  } catch {
    // The sheet drops a line missing from a complete scan.
    if (!heldContracts.some(isChainbaseContract)) return result;
    return { ...result, errors: [...result.errors, "[DEGRADED] Chainbase staking balance unavailable"], degraded: true };
  }
}

type DefaultChainbaseData = {
  stakingContract: string;
  airdropContract: string;
  locked: number;
  claimable: number;
  tokenSymbol?: string;
  tokenAddress?: string;
  claimableTxHash?: string;
  claimableProjectId?: number;
  liquidityStatus?: "lock" | "flex";
  fetchedAt?: string;
};

async function defaultChainbaseProvider(address: string): Promise<DefaultChainbaseData> {
  const { getChainbaseStaking } = await import("./chainbase-staking.js");
  return await getChainbaseStaking(address);
}

async function sanitizeGsheetScanResult(result: GsheetScanResult, fallbackChain: string, customTokens: string[] = [], scamEnrichment?: GsheetScamEnrichment, heldContracts: string[] = []): Promise<GsheetScanResult> {
  const core = await import("@wcore/core");
  let nonFungibleFiltered = 0;
  let pricedNonFungibleFiltered = 0;
  const pricedNonFungibleContracts: string[] = [];
  let noMarketFiltered = 0;
  const filteredSymbols = new Set<string>();
  const blockedContracts = new Set<string>();
  const noMarketSymbols: string[] = [];
  const protectedContracts = new Set(customTokens.map((token) => token.trim().toLowerCase()).filter(Boolean));
  const heldSet = new Set(heldContracts.map((token) => token.trim().toLowerCase()).filter(Boolean));
  // Whitelisted symbols (xGRAIL, aRUSDC, etc.) — pass the no-market filter when the scan
  // couldn't resolve a price. We mirror @wcore/shared _KNOWN_TOKENS here so the GSheet adapter
  // doesn't need to call detectScam just to know if a token is whitelisted.
  const knownTokenSymbols = new Set([
    "ETH", "WETH", "USDC", "USDT", "DAI", "WBTC", "SOL", "BNB", "WBNB",
    "AVAX", "WAVAX", "MATIC", "WMATIC", "POL", "ARB", "OP", "LINK",
    "UNI", "AAVE", "CRV", "SNX", "COMP", "MKR", "LDO", "STETH", "RETH",
    "ATOM", "OSMO", "INJ", "SEI", "TIA", "DOT", "NEAR", "FLOW", "SUI", "APT",
    "PEPE", "SHIB", "FLOKI", "DOGE", "BONK", "WIF",
    "SOLVBTC", "CBBTC", "BTCB", "XGRAIL", "ARUSDC", "RSTONE", "LSTONE",
    "WCT", "WCT CLAIMABLE", "WCT STAKE", "COMP WETH BORROW", "COMP WRSETH", "WRSETH",
    "USDC.E", "PATHUSD", "USDG",
  ]);
  const knownTokens = new Set<string>();
  const chain = core.getChain(String(result.chain || fallbackChain));
  const chainKnownTokens = chain?.KNOWN_TOKENS;
  const vm = String(result.vm || "").toUpperCase();
  if (vm !== "EVM" && chainKnownTokens && typeof chainKnownTokens === "object") {
    for (const id of Object.keys(chainKnownTokens as Record<string, unknown>)) {
      const normalized = id.trim().toLowerCase();
      if (normalized) knownTokens.add(normalized);
    }
  }
  for (const token of Array.isArray(result.tokens) ? result.tokens : []) {
    const symbol = String(tokenStringField(token, "symbol") || "").toUpperCase();
    if (knownTokenSymbols.has(symbol)) {
      const id = gsheetTokenId(token).toLowerCase();
      if (id) knownTokens.add(id);
    }
  }
  const extraErrors: string[] = [];
  const absurdPriceContracts: string[] = [];
  // Auto-blocking enrichment (spec: scam-detector auto-blocking §4): preload
  // cached/fetched GoPlus verdicts for unknown EVM contracts. Fail-graceful.
  let enrichments: Map<string, ScamEnrichment> | null = null;
  if (scamEnrichment && vm === "EVM") {
    try {
      const chainId = Number((chain as { CHAIN?: { CHAIN_ID?: number | string } } | undefined)?.CHAIN?.CHAIN_ID ?? 0);
      const evmContracts = (Array.isArray(result.tokens) ? result.tokens : [])
        .map((t) => tokenStringField(t, "contract") || tokenStringField(t, "address"))
        .filter((v): v is string => Boolean(v));
      enrichments = await scamEnrichment.loader(chainId, evmContracts);
    } catch {
      enrichments = null; // never degrade the scan
    }
  }
  const tokens = (Array.isArray(result.tokens) ? result.tokens : []).filter((token) => {
    const id = gsheetTokenId(token).toLowerCase();
    if (isNonPortfolioGsheetToken(token)) {
      nonFungibleFiltered++;
      const { nonFungible } = token as { nonFungible?: unknown };
      if (nonFungible === true && ((tokenNumberField(token, "priceEur") ?? 0) > 0 || (tokenNumberField(token, "valueEur") ?? 0) > 0)) {
        pricedNonFungibleFiltered++;
        if (id && pricedNonFungibleContracts.length < 20) pricedNonFungibleContracts.push(id);
      }
      const symbol = tokenStringField(token, "symbol");
      if (symbol) filteredSymbols.add(symbol);
      return false;
    }
    if (isNoMarketToken(token, protectedContracts, knownTokens) && !(id && heldSet.has(id))) {
      noMarketFiltered++;
      const symbol = tokenStringField(token, "symbol");
      if (symbol) noMarketSymbols.push(symbol);
      return false;
    }
    const rec = token as Record<string, unknown> | undefined;
    if (rec?.scam === true || rec?.isScam === true || rec?.isSuspicious === true) {
      const symbol = tokenStringField(token, "symbol");
      if (symbol) filteredSymbols.add(symbol);
      if (id) blockedContracts.add(id);
      return false;
    }
    // Scam detection (including hard-blocked contracts) must run BEFORE the
    // protected-contracts short-circuit: a user-approved custom token that is a
    // known scam (e.g. ZK "zkanalyst") must never surface just because it was
    // passed in customTokens.
    let scamCheck: { isSuspicious: boolean; level: string; score?: number; reasons?: string[] } | null;
    const evmContract = tokenStringField(token, "contract") || tokenStringField(token, "address");
    const enrichment = (enrichments && evmContract) ? enrichments.get(evmContract.toLowerCase()) : undefined;
    try {
      scamCheck = core.detectScam(
        tokenStringField(token, "symbol"),
        tokenStringField(token, "name"),
        tokenNumberField(token, "balance") ?? 0,
        tokenNumberField(token, "priceEur"),
        tokenStringField(token, "contract") || tokenStringField(token, "address") || tokenStringField(token, "mint") || tokenStringField(token, "denom"),
        enrichment,
      );
    } catch {
      scamCheck = null;
    }
    // Audit trail for flagged tokens (fire-and-forget, best-effort).
    if (scamEnrichment && scamCheck && (scamCheck.level === "suspicious" || scamCheck.level === "scam") && evmContract && /^0x[0-9a-fA-F]{40}$/.test(evmContract)) {
      try {
        scamEnrichment.logDecision({
          chainId: Number((chain as { CHAIN?: { CHAIN_ID?: number | string } } | undefined)?.CHAIN?.CHAIN_ID ?? 0),
          address: evmContract.toLowerCase(),
          symbol: tokenStringField(token, "symbol") || "?",
          heuristicScore: Math.max(0, (scamCheck.score ?? 0) - (enrichment?.goPlus ? goPlusWeight(enrichment.goPlus) : 0)),
          totalScore: scamCheck.score ?? 0,
          level: scamCheck.level,
          decision: scamCheck.level === "scam" ? "auto_blocked" : "flagged_for_review",
          reason: (scamCheck.reasons ?? []).join("; "),
          goPlus: enrichment?.goPlus,
        });
      } catch { /* audit must never break the scan */ }
    }
    // Any hard-scam verdict (score >= 4) overrides the protected-contracts
    // short-circuit: hard-blocked/admin-blocked contracts, strong GoPlus proof,
    // AND heuristic combinations (vanity factory address, dead screen pool…).
    // Restricting the override to blocklist/GoPlus made dynamic verdicts inert
    // for every contract the GSheet re-injects from its WalletCache into
    // customTokens (41_GSHEET_WEB_SCAN.gs), i.e. every token already displayed —
    // scams stayed visible forever (incident BSC batch 2026-08-26).
    // Heuristic "suspicious" (score 2-3) stays protected: it may be an
    // absurd-but-real price later neutralized by isAbsurdGsheetPrice (BONSAI).
    // False-positive escape hatch: admin-approved contracts short-circuit
    // detectScam to "clean" before this point.
    const isProtected = Boolean(id && protectedContracts.has(id));
    // Structural evidence = the token cannot be a legitimate holding whatever the
    // user declared: hard blocklist, or market/deployment facts (vanity factory
    // address, dead screen pool). Value-based heuristics (inflated price, generic
    // name) stay protected — they may be an absurd-but-real price neutralized by
    // isAbsurdGsheetPrice instead (BONSAI, long-tail tokens).
    const isStructuralScam = scamCheck?.reasons?.some((reason) =>
      reason === "blocked contract"
      || reason === "admin blocked contract"
      || reason.startsWith("vanity factory address")
      || reason.startsWith("dead screen pool")
      // Usurpation de stablecoin (regle 13b) : nom sans aucune marque officielle ET prix loin de
      // la parite. C'est l'identite du jeton qui est en cause, pas un prix : un vrai stablecoin
      // porte toujours sa marque. Sans cette ligne, le GSheet, qui renvoie ses jetons deja
      // affiches en customTokens, gardait le faux USDC valorise (audit Codex du 10/11/2026).
      || (reason.startsWith("stablecoin ") && reason.includes(" impersonation:"))) === true;
    const hasStrongGoPlusProof = enrichment?.goPlus?.available === true && (
      enrichment.goPlus.isHoneypot === true
      || (enrichment.goPlus.isBlacklisted === true && enrichment.goPlus.canTakeBackOwnership === true)
    );
    const gtScore = enrichment?.gt?.gtScore;
    const gtTop10 = enrichment?.gt?.holderDistribution?.top_10;
    // gtScore === 0 is "unrated" (GT lacks data), never structural proof.
    const hasStrongGtProof = enrichment?.gt?.available === true && (
      enrichment.gt.isHoneypot === true
      || (typeof gtScore === "number" && gtScore > 0 && (
        gtScore < 35
        || (gtScore < 40 && typeof gtTop10 === "number" && gtTop10 >= 80)
      ))
    );
    if (scamCheck?.level === "scam" && (!isProtected || isStructuralScam || hasStrongGoPlusProof || hasStrongGtProof)) {
      const symbol = tokenStringField(token, "symbol");
      if (symbol) filteredSymbols.add(symbol);
      if (id) blockedContracts.add(id);
      return false;
    }
    if (isProtected) return true;
    return true;
  });
  const listedContracts = new Set([
    ...WRAPPED_ETHER,
    ...Object.keys((chainKnownTokens as Record<string, unknown> | undefined) ?? {}),
    ...(await core.getKnownTokensForChain(String(result.chain || fallbackChain))).map((token) => token.contract),
  ].map((id) => id.toLowerCase()));
  const sanitizedTokens = tokens.map((token) => {
    if (!isAbsurdGsheetPrice(token, listedContracts)) return token;
    const symbol = tokenStringField(token, "symbol") || "TOKEN";
    extraErrors.push(`${symbol} price: ABSURD_PRICE`);
    absurdPriceContracts.push(gsheetTokenId(token).toLowerCase());
    return { ...(token as Record<string, unknown>), priceEur: null, valueEur: null };
  });
  const nativeValue = tokenNumberField(result.native, "valueEur") ?? 0;
  const tokenValue = sanitizedTokens.reduce<number>((sum, token) => sum + (tokenNumberField(token, "valueEur") ?? 0), 0);
  const errors = (Array.isArray(result.errors) ? result.errors : []).filter((err) => {
    const s = String(err || "");
    for (const symbol of filteredSymbols) {
      if (symbol && s === `${symbol} price: NO_PRICE`) return false;
    }
    for (const symbol of noMarketSymbols) {
      if (symbol && s === `${symbol} price: NO_PRICE`) return false;
    }
    return true;
  });
  for (const err of extraErrors) {
    if (!errors.includes(err)) errors.push(err);
  }
  const cacheStats = typeof result.cacheStats === "object" && result.cacheStats !== null
    ? { ...(result.cacheStats as Record<string, unknown>) }
    : {};
  if (nonFungibleFiltered > 0) cacheStats.nonFungibleFiltered = nonFungibleFiltered;
  if (pricedNonFungibleFiltered > 0) cacheStats.pricedNonFungibleFiltered = pricedNonFungibleFiltered;
  // Answer only, never logged: the sheet names the token whose value left the total.
  if (pricedNonFungibleContracts.length > 0) cacheStats.pricedNonFungibleContracts = pricedNonFungibleContracts;
  if (noMarketFiltered > 0) {
    cacheStats.noMarketFiltered = noMarketFiltered;
    cacheStats.noMarketSymbols = noMarketSymbols;
  }
  return {
    ...result,
    chain: String(result.chain || fallbackChain).toUpperCase(),
    tokens: sanitizedTokens,
    blockedContracts: Array.from(blockedContracts),
    ...(absurdPriceContracts.includes("") ? {} : { absurdPriceContracts }),
    errors,
    degraded: hasDegradingErrors(errors),
    cacheStats: Object.keys(cacheStats).length > 0 ? cacheStats : result.cacheStats,
    totalValueEur: roundMoney(nativeValue + tokenValue),
  };
}

const FX_TELEMETRY_KEY_WEB = "fx_telemetry:web";
const FX_TELEMETRY_KEY_GSHEET = "fx_telemetry:gsheet";
const FX_TELEMETRY_TTL_MS = 2 * 60 * 60 * 1000; // 2h
const FX_DRIFT_TOLERANCE = 0.02; // 2% between web and gsheet
const FX_DRIFT_ALERT = 0.05; // 5% = hard alert
const FX_MAX_SOURCES = 16;
const FX_MAX_SOURCE_NAME_LENGTH = 128;
function projectFxMetadata(value: unknown): import("@wcore/core").FxMetadata | null {
  if (!value || typeof value !== "object") return null;
  const m = value as Record<string, unknown>;
  if (m.version !== 1 || m.unit !== "EUR_PER_USD" || m.available !== true || m.applied !== "UNKNOWN"
    || typeof m.rate !== "number" || typeof m.cacheWrittenAt !== "number" || typeof m.ttlMs !== "number"
    || (m.sourceCollectedAt !== null && typeof m.sourceCollectedAt !== "number")
    || !["SINGLE", "MEAN", "MEDIAN", "UNKNOWN"].includes(m.selection as string)
    || !["FRESH", "STALE", "UNKNOWN"].includes(m.freshness as string)
    || !Array.isArray(m.sources) || m.sources.length > FX_MAX_SOURCES) return null;
  const sources: import("@wcore/core").FxMetadata["sources"] = [];
  for (const raw of m.sources) {
    if (!raw || typeof raw !== "object" || typeof raw.source !== "string"
      || raw.source.length > FX_MAX_SOURCE_NAME_LENGTH || typeof raw.rate !== "number" || typeof raw.ts !== "number") return null;
    sources.push({ source: raw.source, rate: raw.rate, ts: raw.ts });
  }
  return {
    version: 1, unit: "EUR_PER_USD", available: true, applied: "UNKNOWN", rate: m.rate,
    cacheWrittenAt: m.cacheWrittenAt, sourceCollectedAt: m.sourceCollectedAt, ttlMs: m.ttlMs,
    selection: m.selection as import("@wcore/core").FxMetadata["selection"],
    freshness: m.freshness as import("@wcore/core").FxMetadata["freshness"], sources,
  };
}
function projectFxReport(value: unknown): GsheetFxTelemetry | undefined {
  if (!value || typeof value !== "object") return undefined;
  const r = value as Record<string, unknown>;
  if (r.runtime !== "web" && r.runtime !== "gsheet") return undefined;
  return {
    rate: typeof r.rate === "number" ? r.rate : NaN,
    ts: typeof r.ts === "number" ? r.ts : null,
    runtime: r.runtime,
    sources: Array.isArray(r.sources) ? r.sources.slice(0, FX_MAX_SOURCES)
      .filter((source): source is string => typeof source === "string" && source.length <= FX_MAX_SOURCE_NAME_LENGTH) : [],
    fxMetadata: projectFxMetadata(r.fxMetadata),
  };
}

// Reports are attestations, not financial inputs. Legacy reports remain ingestible,
// but cannot establish units, source age or a comparable observation interval.
function isComparableFxReport(report: GsheetFxTelemetry | undefined, runtime: "web" | "gsheet", now: number): boolean {
  if (!report || report.runtime !== runtime || !Number.isFinite(report.rate) || report.rate <= 0) return false;
  const m = report.fxMetadata as Partial<import("@wcore/core").FxMetadata> | null | undefined;
  if (!m || m.version !== 1 || m.unit !== "EUR_PER_USD" || m.available !== true || m.rate !== report.rate || m.freshness !== "FRESH") return false;
  const validTime = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= now;
  if (!validTime(report.ts) || !validTime(m.cacheWrittenAt) || !validTime(m.sourceCollectedAt)) return false;
  if (typeof m.ttlMs !== "number" || !Number.isFinite(m.ttlMs) || m.ttlMs <= 0) return false;
  if (m.cacheWrittenAt > report.ts || now - m.cacheWrittenAt >= m.ttlMs || now - m.sourceCollectedAt >= m.ttlMs) return false;
  if (!Array.isArray(m.sources) || m.sources.length === 0) return false;
  if (!m.sources.every(source => source && typeof source.source === "string" && source.source.trim().length > 0
    && Number.isFinite(source.rate) && source.rate > 0 && validTime(source.ts)
    && source.ts <= m.cacheWrittenAt! && now - source.ts < m.ttlMs!)) return false;
  return m.sourceCollectedAt === Math.min(...m.sources.map(source => source.ts));
}

const EVM_CONTRACT_RE = /^0x[0-9a-f]{40}$/;

function normalizeGsheetPriceRequest(body: unknown): { ok: true; chain: string; tokens: string[] } | { ok: false; error: string } {
  const b = body as { chain?: unknown; tokens?: unknown } | undefined;
  const chain = String(b?.chain || "").trim().toUpperCase();
  if (!chain) return { ok: false, error: "missing_chain" };
  if (!Array.isArray(b?.tokens)) return { ok: false, error: "missing_tokens" };
  const seen = new Set<string>();
  for (const raw of b.tokens) {
    const token = String(raw || "").trim().toLowerCase();
    if (!EVM_CONTRACT_RE.test(token)) return { ok: false, error: "invalid_tokens" };
    seen.add(token);
    if (seen.size > 100) return { ok: false, error: "too_many_tokens" };
  }
  return { ok: true, chain, tokens: [...seen] };
}

function readContractList(value: unknown, name: string): { list: string[] } | { error: string } {
  if (value === undefined) return { list: [] };
  if (!Array.isArray(value)) return { error: `invalid_${name}` };
  const list = new Map<string, string>();
  for (const raw of value) {
    const contract = String(raw || "").trim();
    if (!contract) continue;
    if (contract.length > 256) return { error: `invalid_${name}` };
    if (!list.has(contract.toLowerCase())) list.set(contract.toLowerCase(), contract);
    if (list.size > 300) return { error: `too_many_${name}` };
  }
  return { list: [...list.values()] };
}

function normalizeGsheetScanRequest(body: unknown): { ok: true; input: GsheetScanInput } | { ok: false; error: string } {
  const b = body as { address?: unknown; chain?: unknown; forceRefresh?: unknown; strictTokens?: unknown; customTokens?: unknown; heldContracts?: unknown; filedContracts?: unknown } | undefined;
  const address = String(b?.address || "").trim();
  if (!address) return { ok: false, error: "missing_address" };
  const chain = String(b?.chain || "").trim().toUpperCase();
  if (!chain) return { ok: false, error: "missing_chain" };

  const customTokens: string[] = [];
  if (b?.customTokens !== undefined) {
    if (!Array.isArray(b.customTokens)) return { ok: false, error: "invalid_custom_tokens" };
    const seen = new Set<string>();
    for (const raw of b.customTokens) {
      const token = String(raw || "").trim();
      if (!token) continue;
      if (token.length > 256) return { ok: false, error: "invalid_custom_tokens" };
      const key = token.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        customTokens.push(token);
      }
      if (customTokens.length > 200) return { ok: false, error: "too_many_custom_tokens" };
    }
  }

  const held = readContractList(b?.heldContracts, "held_contracts");
  if ("error" in held) return { ok: false, error: held.error };
  const filed = readContractList(b?.filedContracts, "filed_contracts");
  if ("error" in filed) return { ok: false, error: filed.error };

  return {
    ok: true,
    input: {
      address,
      chain,
      forceRefresh: b?.forceRefresh === true,
      strictTokens: b?.strictTokens === true,
      customTokens,
      heldContracts: held.list,
      ...(b?.filedContracts === undefined ? {} : { filedContracts: filed.list }),
    },
  };
}

async function defaultPriceBatcher(input: GsheetPriceBatchInput, cache?: CacheStore): Promise<GsheetPriceBatchResult> {
  const core = await import("@wcore/core");
  const chain = core.getChain(input.chain);
  if (!chain) throw new Error("chain_not_found");
  const fxRate = await core.getEurUsdRate();
  const priceCache = cache ? new core.RedisPricingCache(cache) : new core.MemoryPricingCache();
  const sources = core.buildSources(priceCache, chain, cache);
  const prices: Record<string, GsheetPriceRecord> = {};
  await mapWithConcurrencyLimit(input.tokens, apiConfig.integrations.gsheetPriceBatchConcurrency, async (token) => {
    const priced = await core.priceTokenCascade({
      token: {
        key: `${String(chain.key).toLowerCase()}:${token}`,
        chain,
        contract: token,
        vouched: core.isListedToken(chain.key, token),
      },
      fxRate,
      cache: priceCache,
      sources,
      allowCoinGeckoTokenFallback: true,
      skipCache: input.forceRefresh === true,
      allowStaleCacheOnMiss: input.forceRefresh === true,
    });
    prices[token] = {
      priceEur: priced.priceEur,
      priceUsd: priced.priceUsd,
      source: priced.source,
      ...(priced.stale && priced.priceTs != null ? { priceTs: priced.priceTs } : {}),
      ...(priced.maxValueEur == null ? {} : { maxValueEur: priced.maxValueEur }),
    };
  });
  return { fxRate, prices };
}

async function resolveGsheetScanChain(chainKey: string) {
  const core = await import("@wcore/core");
  const chain = core.getChain(chainKey);
  if (!chain) throw new Error("chain_not_found");
  if (chain.FLAGS?.DISABLE_CHAIN) throw new Error("chain_disabled");
  return { core, chain };
}

async function defaultScanRunner(
  input: GsheetScanInput,
  cache?: CacheStore,
  resolvedChain?: Awaited<ReturnType<typeof resolveGsheetScanChain>>,
  signal?: AbortSignal,
): Promise<GsheetScanResult> {
  const { core, chain } = resolvedChain ?? await resolveGsheetScanChain(input.chain);
  const chainHeadRead = core.readChainHead(chain.key, { signal });
  const fxRate = await core.getEurUsdRate();
  const pricingCache = cache ? new core.RedisPricingCache(cache) : undefined;
  const assets = await core.getWalletAssets(input.address, input.chain, {
    cache,
    sharedPriceCache: pricingCache,
    customTokens: input.customTokens,
    heldContracts: input.heldContracts.filter((contract) => !isChainbaseContract(contract)),
    ownedContracts: input.filedContracts,
    strictTokens: input.strictTokens,
    forceRefresh: input.forceRefresh,
    fxRate,
    signal,
  });
  const errors = Array.isArray(assets.errors) ? assets.errors.map(String) : [];
  const chainHead = await chainHeadRead;

  return {
    ok: true,
    ...(chainHead ? { chainHead } : {}),
    chain: String(assets.chain || input.chain).toUpperCase(),
    chainName: String(assets.chainName || chain.name || input.chain),
    vm: String(chain.vm || ""),
    timestamp: new Date().toISOString(),
    native: assets.native,
    tokens: Array.isArray(assets.tokens) ? assets.tokens : [],
    totalValueEur: Number(assets.totalValueEur || 0),
    errors,
    degraded: hasDegradingErrors(errors),
    fxRate,
    fxMetadata: core.getFxMetadata(fxRate),
    scanMs: Number(assets.scanMs || 0),
    phases: assets.phases,
    cacheStats: assets.cacheStats,
    staking: "staking" in assets ? assets.staking : undefined,
    ...(Array.isArray((assets as { requestedTokens?: unknown }).requestedTokens) ? { requestedTokens: (assets as { requestedTokens: GsheetRequestedToken[] }).requestedTokens } : {}),
  };
}

async function gsheetProtectedRoutes(app: FastifyInstance, opts: GsheetPluginOptions) {
  app.addHook("onRequest", async (req, reply) => {
    const header = req.headers["x-gsheet-token"];
    // Constant time: this hook is the only thing standing in front of /api/gsheet/*.
    if (typeof header !== "string" || !opts.token || !safeEq(header, opts.token)) {
      return reply.code(401).send({ error: "unauthorized" });
    }
  });

  app.post("/api/gsheet/notify", async (request, reply) => {
    if (!opts.notify) return reply.code(503).send({ ok: false, error: "notify_disabled" });
    const result = await handleNotify(request.body, opts.notify);
    return reply.code(result.status).send(result.body);
  });

  // Workbook side of the "Trade fait" button: takes (at most once) the acknowledgements waiting.
  app.post("/api/gsheet/trade-ack/take", async (_request, reply) => {
    if (!opts.ack) return reply.code(503).send({ ok: false, error: "ack_disabled" });
    const result = await handleTradeAckTake(opts.ack.store);
    return reply.code(result.status).send(result.body);
  });

  app.delete("/api/gsheet/cache/price", async (req, reply) => {
    if (!opts.cache) return reply.code(503).send({ error: "cache_unavailable" });
    const { chain, contract } = req.query as { chain?: string; contract?: string };
    const chainKey = String(chain || "").trim().toLowerCase();
    const contractKey = String(contract || "").trim().toLowerCase();
    if (!chainKey || !contractKey) return reply.code(400).send({ error: "chain_and_contract_required" });
    const key = `price:${chainKey}:${contractKey}`;
    await opts.cache.delete(key);
    return { ok: true, key };
  });

  app.get("/api/gsheet/stocks/portfolio", async (req, reply) => {
    const query = req.query as Record<string, unknown>;
    if (Object.keys(query).some((key) => key !== "fresh" && key !== "symbols")) return reply.code(400).send({ error: "unexpected_query" });
    const fresh = String(query.fresh || "") === "true";
    if (typeof query.symbols === "string" && query.symbols.length > 0) {
      app.log.warn({ symbols: query.symbols.slice(0, 200) }, "gsheet stock portfolio: symbols query param is ignored on this build (consolidation done client-side via _stockPortfolioRefreshDetails_)");
    }
    if (!opts.stockPortfolioProvider) return reply.code(503).send({ error: "stock_portfolio_unavailable" });
    try {
      return await opts.stockPortfolioProvider({ fresh });
    } catch (e) {
      app.log.warn({ err: e instanceof Error ? e.message : String(e) }, "gsheet stock portfolio failed");
      return reply.code(503).send({ error: "stock_portfolio_unavailable" });
    }
  });

  // P2-DATA-KRAKEN-VIA-API : le classeur ne signe plus rien, l'API est l'appelant unique.
  // POST et no-store : chaque appel peut consommer un nonce Kraken, rien ne doit le cacher.
  // Corps optionnel { nonceFloor } : dernier nonce du classeur (continuite a la bascule).
  app.post("/api/gsheet/kraken/balances", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    if (!opts.krakenBalancesProvider) return reply.code(503).send({ ok: false, error: "kraken_unavailable" });
    const body = req.body && typeof req.body === "object" ? req.body as Record<string, unknown> : {};
    const nonceFloor = typeof body.nonceFloor === "string" && /^\d{1,19}$/.test(body.nonceFloor) ? body.nonceFloor : null;
    try {
      const result = await opts.krakenBalancesProvider({ nonceFloor });
      if (result.ok) return result;
      return reply.code(result.status).send({ ok: false, error: result.error, ...(result.resumeAt ? { resumeAt: result.resumeAt } : {}) });
    } catch (e) {
      // Code fixe seulement : jamais le texte d'une exception (corps distant, contexte de compte).
      app.log.warn({ kind: e instanceof Error ? e.name : typeof e }, "gsheet kraken balances failed");
      return reply.code(503).send({ ok: false, error: "kraken_unavailable" });
    }
  });

  app.get("/api/gsheet/crypto/portfolio", async (req, reply) => {
    const query = req.query as Record<string, unknown>;
    if (Object.keys(query).some((key) => key !== "fresh")) return reply.code(400).send({ error: "unexpected_query" });
    const fresh = String(query.fresh || "") === "true";
    if (!opts.cryptoPortfolioProvider) return reply.code(503).send({ error: "crypto_portfolio_unavailable" });
    try {
      return await opts.cryptoPortfolioProvider({ fresh });
    } catch (e) {
      app.log.warn({ err: e instanceof Error ? e.message : String(e) }, "gsheet crypto portfolio failed");
      return reply.code(503).send({ error: "crypto_portfolio_unavailable" });
    }
  });

  app.post("/api/gsheet/prices", async (req, reply) => {
    const parsed = normalizeGsheetPriceRequest(req.body);
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    try {
      const batcher = opts.priceBatcher || ((input: GsheetPriceBatchInput) => defaultPriceBatcher(input, opts.cache));
      const result = await batcher({ chain: parsed.chain, tokens: parsed.tokens });
      const prices: Record<string, GsheetPriceRecord> = {};
      const missing: string[] = [];
      for (const token of parsed.tokens) {
        const rec = result.prices[token];
        if (rec && typeof rec.priceEur === "number" && Number.isFinite(rec.priceEur) && rec.priceEur > 0) {
          prices[token] = rec;
        } else {
          missing.push(token);
        }
      }
      return { ok: true, chain: parsed.chain, fxRate: result.fxRate, prices, missing };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (message === "chain_not_found") return reply.code(404).send({ error: "chain_not_found" });
      app.log.warn({ err: message, chain: parsed.chain, count: parsed.tokens.length }, "gsheet price batch failed");
      return reply.code(503).send({ error: "price_batch_failed" });
    }
  });

  let activeScans = 0;

  app.post("/api/gsheet/scan", async (req, reply) => {
    const parsed = normalizeGsheetScanRequest(req.body);
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    // Not a 429: the sheet counts it as a failed call and, after three, stops scanning every
    // chain for 30 minutes. The degraded 200 keeps its cache (shape agreed with Finances, 19/12).
    if (activeScans >= GSHEET_MAX_CONCURRENT_SCANS) {
      app.log.warn({ chain: parsed.input.chain, active: activeScans }, "gsheet scan refused: too many at once");
      return failedScanReply(parsed.input, "scan_busy: too many scans at once");
    }
    activeScans += 1;
    const startedAt = Date.now();
    try {
      const resolvedChain = await resolveGsheetScanChain(parsed.input.chain);
      const priceBatcher = opts.priceBatcher || ((input: GsheetPriceBatchInput) => defaultPriceBatcher(input, opts.cache));
      const scanStartedAt = Date.now();
      // Same deadline as an ordinary chain scan, and the scan is aborted when the caller has gone
      // (the sheet's custom function dies at 30 s): no engine call outlives the request for long
      // (audit of 11/11, point 10). A deadline answers the degraded fallback below (chain_timeout).
      const callerGone = new AbortController();
      const onClose = () => { if (!reply.raw.writableFinished) callerGone.abort(); };
      reply.raw.once("close", onClose);
      let result: GsheetScanResult;
      try {
        result = await runWithTimeout(
          (signal) => opts.scanRunner
            ? opts.scanRunner(parsed.input, signal)
            : defaultScanRunner(parsed.input, opts.cache, resolvedChain, signal),
          opts.scanTimeoutMs ?? apiConfig.scan.chainTimeoutMs,
          callerGone.signal,
        ).promise;
      } finally {
        reply.raw.off("close", onClose);
      }
      const scanMs = Date.now() - scanStartedAt;
      const repairStartedAt = Date.now();
      // The scan itself succeeded: a failed price repair must not throw it away for the empty
      // fallback below (audit of 2026-11-12). Its balances and found prices are kept, marked
      // degraded: a lone NO_PRICE is benign, so without this flag the sheet would take a partly
      // priced scan as fresh and replace its useful cache.
      let priceRepairFailed = false;
      const repaired = await repairMissingGsheetScanPrices(result, parsed.input, priceBatcher).catch((e: unknown) => {
        const message = e instanceof Error ? e.message : String(e);
        app.log.warn({ err: message, chain: parsed.input.chain }, "gsheet price repair failed");
        priceRepairFailed = true;
        return markGsheetPriceRepairFailed(result);
      });
      const repairMs = Date.now() - repairStartedAt;
      // v0.3.x: WCT Stake dynamic [Lock] → [Flex] determination via lockUntil query.
      await precomputeWCTStakeLockStatus(parsed.input.chain, parsed.input.address);
      const mirrored = applyStakedPriceMirrors(repaired);
      const sanitizeStartedAt = Date.now();
      const sanitized = await sanitizeGsheetScanResult(mirrored, parsed.input.chain, parsed.input.customTokens, opts.scamEnrichment, parsed.input.heldContracts);
      const sanitizeMs = Date.now() - sanitizeStartedAt;
      // Le nom de l'onglet (« Portefeuille - Chaine ») est applique par le script Google lui-meme
      // (12_WALLET_NAMES) : aucune table d'adresses privees cote API (audit du 11/11/2026).
      const labeled = sanitized;
      const injected = await injectChainbaseStakingTokens(labeled, parsed.input.address, opts.cache, opts.chainbaseStakingProvider, parsed.input.heldContracts);
      // After the scam screening (which sees the scanner's own values), a token the failed repair
      // left without price and value is sent as unknown (null), never as 0: the sheet merges a
      // degraded scan into its cache, and a 0 there would overwrite the value it already knows.
      const out = priceRepairFailed ? withUnknownValueForUnpricedTokens(injected) : injected;
      const requestedTokens = buildGsheetRequestedTokens(parsed.input.customTokens, result.requestedTokens, presentScanContracts(out as { tokens?: unknown }));
      // Phase timings: the GSheet custom function that consumes this route dies
      // at 30s, so a slow phase here freezes a whole chain tab (incident
      // 2026-09-03). Keep this observable in production.
      const phases = (result as { phases?: Record<string, number> }).phases;
      app.log.info({
        chain: parsed.input.chain,
        totalMs: Date.now() - startedAt,
        scanMs,
        repairMs,
        sanitizeMs,
        ...(phases ? { nativeMs: phases.nativeMs, nativeReadMs: phases.nativeReadMs, nativePriceMs: phases.nativePriceMs, discoveryMs: phases.discoveryMs, balancesMs: phases.balancesMs, pricingMs: phases.pricingMs } : {}),
        ...(requestedTokens ? { requested: countRequestedStatuses(requestedTokens) } : {}),
        ...(result.chainHead?.halted ? { chainHalted: true } : {}),
        pricedNonFungibleFiltered: (sanitized.cacheStats as Record<string, unknown> | undefined)?.pricedNonFungibleFiltered,
      }, "gsheet scan timing");
      // The sheet only shows the first error of a degraded scan; keep a closed-list summary here.
      const scanned = out as { degraded?: boolean; errors?: unknown[] };
      if (scanned.degraded && scanned.errors?.length) {
        app.log.info({ chain: parsed.input.chain, errorCount: scanned.errors.length, errors: summarizeScanErrors(scanned.errors) }, "gsheet scan degraded");
      }
      return requestedTokens ? { ...out, requestedTokens } : out;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (message === "chain_not_found") return reply.code(404).send({ error: "chain_not_found" });
      // v0.3.x: instead of 503 (which causes GSheet to display the generic
      // [WEB_SCAN_ERROR] fallback), return a degraded 200 response with the
      // error captured. The GSheet side will log the error and the user can
      // still see the chain name + error message in the cells (the discoverer
      // errors are written to the errors[] array, which the GSheet surface
      // surfaces in the scan diagnostics).
      app.log.warn({ err: message, chain: parsed.input.chain }, "gsheet scan failed");
      return failedScanReply(parsed.input, message);
    } finally {
      activeScans -= 1;
    }
  });

  // Gsheet (or any other runtime) posts its current FX rate here for drift
  // detection against the web runtime. Auth via x-gsheet-token.
  app.post("/api/gsheet/fx-telemetry", async (req, reply) => {
    const body = req.body as Partial<GsheetFxTelemetry> | undefined;
    const rate = Number(body?.rate);
    if (!Number.isFinite(rate) || rate <= 0 || rate > 100) {
      return reply.code(400).send({ error: "invalid_rate" });
    }
    const telemetry: GsheetFxTelemetry = {
      rate,
      ts: typeof body?.ts === "number" && Number.isFinite(body.ts) ? body.ts : null,
      sources: projectFxReport({ sources: body?.sources, runtime: "gsheet" })!.sources,
      runtime: body?.runtime === "web" ? "web" : "gsheet",
      fxMetadata: projectFxMetadata(body?.fxMetadata),
    };
    if (!opts.cacheWriter) {
      return reply.code(503).send({ error: "telemetry_disabled" });
    }
    const key = telemetry.runtime === "web" ? FX_TELEMETRY_KEY_WEB : FX_TELEMETRY_KEY_GSHEET;
    await opts.cacheWriter.set(key, telemetry, FX_TELEMETRY_TTL_MS);
    return { ok: true, key };
  });

}

export async function gsheetPlugin(app: FastifyInstance, opts: GsheetPluginOptions) {
  // Always encapsulate authentication, including when called directly by server.ts.
  // The router may decode a path that does not share the raw URL prefix.
  await app.register(gsheetProtectedRoutes, opts);

  // Tapped from the phone (ntfy action button): no workbook token, authorised by the per-notification
  // HMAC in the query string. Answers carry no detail beyond ok / error.
  app.post("/api/trade-ack", async (request, reply) => {
    // The ntfy web app (https://ntfy.sh) sends the tap from the browser: without this header the
    // browser hides the answer and shows a red cross although the tap was recorded. Only that
    // origin, no credentials; the answer carries nothing but ok / error.
    // The global CORS plugin (credentials: true) may already have added the credentials header: drop it.
    if (request.headers.origin === "https://ntfy.sh") {
      reply.header("access-control-allow-origin", "https://ntfy.sh");
      reply.removeHeader("access-control-allow-credentials");
    }
    if (!opts.ack) return reply.code(503).send({ ok: false, error: "ack_disabled" });
    const result = await handleTradeAck(request.query, opts.ack);
    return reply.code(result.status).send(result.body);
  });

  // Public drift comparison endpoint — no auth, useful for CI smoke tests.
  // Missing or unattested runtime observations yield drift:null, never zero.
  app.get("/api/diag/fx-parity", async (_req, reply) => {
    if (!opts.cacheWriter) return reply.code(503).send({ error: "telemetry_disabled" });
    const [rawWeb, rawGsheet] = await Promise.all([
      opts.cacheWriter.get(FX_TELEMETRY_KEY_WEB),
      opts.cacheWriter.get(FX_TELEMETRY_KEY_GSHEET),
    ]);
    const web = projectFxReport(rawWeb);
    const gsheet = projectFxReport(rawGsheet);
    const now = Date.now();
    const result: {
      ok: boolean;
      now: number;
      web: (GsheetFxTelemetry & { ageMs: number | null }) | null;
      gsheet: (GsheetFxTelemetry & { ageMs: number | null }) | null;
      drift: number | null;
      tolerance: number;
      alert: number;
    } = {
      ok: false,
      now,
      web: web ? { ...web, ageMs: typeof web.ts === "number" && Number.isFinite(web.ts) && web.ts > 0 && web.ts <= now ? now - web.ts : null } : null,
      gsheet: gsheet ? { ...gsheet, ageMs: typeof gsheet.ts === "number" && Number.isFinite(gsheet.ts) && gsheet.ts > 0 && gsheet.ts <= now ? now - gsheet.ts : null } : null,
      drift: null,
      tolerance: FX_DRIFT_TOLERANCE,
      alert: FX_DRIFT_ALERT,
    };
    if (web && gsheet && isComparableFxReport(web, "web", now) && isComparableFxReport(gsheet, "gsheet", now)) {
      const max = Math.max(web.rate, gsheet.rate);
      const min = Math.min(web.rate, gsheet.rate);
      result.drift = (max - min) / max;
      result.ok = result.drift <= FX_DRIFT_TOLERANCE;
    }
    return result;
  });
}
