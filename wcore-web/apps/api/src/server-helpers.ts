import pLimit from "p-limit";
import { CORE_VERSION, getChain, isListedToken, readsOnlyRecentTokens, metrics } from "@wcore/core";
import type { CacheStore, WalletAssets, WalletAssetsCommon } from "@wcore/core";
import type { PrismaClient } from "@wcore/db";
import { isRetiredChain, type ChainScan, type TokenAsset } from "@wcore/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

export function validateChains(input: unknown): { ok: true; chains: string[]; skipped?: string[] } | { ok: false; error: string } {
  if (input === undefined || input === null) return { ok: true, chains: ["BASE", "ETHEREUM"] };
  if (!Array.isArray(input)) return { ok: false, error: "chains must be an array" };
  if (input.length === 0) return { ok: false, error: "chains must not be empty" };
  const includeDisabled = process.env.WALLET_INCLUDE_DISABLED === "1";
  const chains: string[] = [];
  const skipped: string[] = [];
  for (const item of input) {
    if (typeof item !== "string" || !item.trim()) return { ok: false, error: `invalid chain: ${JSON.stringify(item)}` };
    if (isRetiredChain(item)) return { ok: false, error: `chain_removed: ${item.trim()}` };
    const key = item.trim().toUpperCase();
    try {
      const chain = getChain(key);
      if (!chain) { skipped.push(key); continue; }
      if (!includeDisabled && chain.FLAGS?.DISABLE_CHAIN === true) { skipped.push(key); continue; }
      if (!chains.includes(key)) chains.push(key);
    } catch { skipped.push(key); }
  }
  if (chains.length === 0) return { ok: false, error: `no valid chains found (tried: ${skipped.join(", ")})` };
  return { ok: true, chains, skipped: skipped.length > 0 ? skipped : undefined };
}

export function validateCustomToken(c: unknown): c is string {
  if (typeof c !== "string") return false;
  const trimmed = c.trim();
  if (!trimmed || trimmed.length > 128) return false;
  if (/^0x[0-9a-fA-F]{40}$/.test(trimmed)) return true;
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(trimmed)) return true;
  if (/^[a-z]{1,32}1[a-z0-9]{38,58}$/.test(trimmed)) return true;
  return false;
}

export type ApiRateLimitBucket = "scan" | "scan_poll" | "auth" | "leaderboard" | "gm_read" | "gm" | "logo" | "price" | "catch_all" | null;

export const SCAN_POLL_RATE_LIMIT = 600;
// Prix natif : la page GM le demande pour chacune de ses ~130 cartes au chargement, ce qui epuisait catch_all (120/min) et
// faisait echouer le pourboire (« Native price unavailable »). Compteur propre ; la route sert son cache frais avant l'amont.
export const PRICE_RATE_LIMIT = 600;
// Logos publics (une vue de 200 bulles en demande autant a froid) : compteur propre, pour ne pas epuiser le quota des autres routes.
export const LOGO_RATE_LIMIT = 1200;

function httpOrigin(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * Validate the complete browser origin (scheme + hostname + effective port).
 * Origin is authoritative when present; Referer is only a fallback for clients
 * that omit Origin. Accepting either header independently lets a hostile Origin
 * hide behind an allowed Referer.
 */
export function isAllowedCsrfOrigin(
  origin: string | undefined,
  referer: string | undefined,
  allowedOrigins: readonly string[],
): boolean {
  const allowed = new Set(allowedOrigins.map(httpOrigin).filter((value): value is string => value !== null));
  if (origin !== undefined) {
    const parsed = httpOrigin(origin);
    return parsed !== null && allowed.has(parsed);
  }
  const parsedReferer = httpOrigin(referer);
  return parsedReferer !== null && allowed.has(parsedReferer);
}

/**
 * Classify the router's percent-encoded pathname, never its query. decodeURI
 * decodes static letters like find-my-way, but preserves encoded separators
 * (%2F, %3F, %23): those must not create route boundaries or CSRF exemptions.
 * Do not resolve dot segments or decode twice; neither represents raw routing.
 * Like find-my-way, strip the origin of an absolute-form target
 * (`POST http://host/api/scan`) and end the path at the first `?` or `#`.
 * Invalid encodings and targets the router cannot route have no trusted
 * classification and guards fail closed.
 */
export function canonicalApiPathname(path: string): string | null {
  const target = path.startsWith("/") ? path : path.replace(/^https?:\/\/.*?\//, "/");
  if (!target.startsWith("/")) return null;
  const pathname = target.split(/[?#]/, 1)[0] ?? "";
  try {
    return decodeURI(pathname);
  } catch {
    return null;
  }
}

export function requiresCsrfOriginCheck(method: string, path: string): boolean {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(method.toUpperCase())) return false;
  const cleanPath = canonicalApiPathname(path);
  if (cleanPath === null) return true;
  if (!cleanPath.startsWith("/api/")) return false;
  if (cleanPath === "/api/auth/nonce" || cleanPath === "/api/auth/login") return false;
  // /api/gsheet/* is authenticated by x-gsheet-token, not cookies — CSRF irrelevant.
  if (cleanPath.startsWith("/api/gsheet/")) return false;
  // ntfy action button: a native HTTP POST without Origin or Referer, authorised by a signed,
  // expiring per-notification token in the query string (no cookie, so CSRF does not apply).
  if (cleanPath === "/api/trade-ack") return false;
  // Private "Trade fait" page (Apps Script, server to server: no Origin header, no cookie). EXACTLY this one POST route, which
  // checks its own dedicated token before doing anything (plugins/trade-ack-page.ts); the CSRF guard stays on for every other route.
  if (method.toUpperCase() === "POST" && cleanPath === "/api/ops/trade-ack/mark") return false;
  return true;
}

export function getApiRateLimitBucket(method: string, path: string): ApiRateLimitBucket {
  const cleanPath = canonicalApiPathname(path);
  if (cleanPath === null) return "catch_all";
  if (cleanPath.startsWith("/api/scan/async/") && method.toUpperCase() === "GET") return "scan_poll";
  if (cleanPath.startsWith("/api/scan")) return "scan";
  // Signing out must stay possible when the sign-in allowance of the address is used up.
  if (cleanPath === "/api/auth/logout") return "catch_all";
  if (cleanPath.startsWith("/api/auth") || cleanPath === "/api/wallets/nonce") return "auth";
  if (cleanPath.startsWith("/api/leaderboard")) return "leaderboard";
  if (cleanPath.startsWith("/api/gm")) {
    const isGmWrite = cleanPath.startsWith("/api/gm/onchain") || cleanPath === "/api/gm" || cleanPath.startsWith("/api/gm/contracts/deploy");
    return isGmWrite ? "gm" : "gm_read";
  }
  if (cleanPath.startsWith("/api/logo/")) return "logo";
  if (cleanPath === "/api/price/native" && method.toUpperCase() === "GET") return "price";
  // Private "Trade fait" page: these two routes meter themselves AFTER authenticating their dedicated token (shared business
  // budget, plus a separate small per-IP bucket for refused attempts). The shared catch_all counter, by IP, would answer 429
  // to the Apps Script servers' shared addresses whatever the token (and could be exhausted by anonymous calls). Any other
  // method on these paths stays under catch_all.
  const m = method.toUpperCase();
  if ((m === "GET" && cleanPath === "/api/ops/trade-ack/pending") || (m === "POST" && cleanPath === "/api/ops/trade-ack/mark")) return null;
  if (cleanPath.startsWith("/api/")) return "catch_all";
  return null;
}

export async function getScanChainLimit(
  userId: string | undefined,
  getAuthenticatedLimit: (userId: string) => Promise<number>,
  anonymousLimit: number,
): Promise<number> {
  if (!userId) return anonymousLimit;
  return getAuthenticatedLimit(userId);
}

function extractPhases(assets: WalletAssetsCommon) {
  const p = assets.phases;
  if (!p) return undefined;
  const n = (v: number | undefined) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0);
  return { nativeMs: n(p.nativeMs), discoveryMs: n(p.discoveryMs), balancesMs: n(p.balancesMs), pricingMs: n(p.pricingMs) };
}

function getNativeLogoUrl(symbol: string): string | undefined {
  const logos: Record<string, string> = {
    ETH: "https://raw.githubusercontent.com/spothq/cryptocurrency-icons/master/svg/color/eth.svg",
    SOL: "https://raw.githubusercontent.com/trustwallet/assets/master/blockchains/solana/info/logo.png",
    BNB: "https://raw.githubusercontent.com/spothq/cryptocurrency-icons/master/svg/color/bnb.svg",
    AVAX: "https://raw.githubusercontent.com/spothq/cryptocurrency-icons/master/svg/color/avax.svg",
    POL: "https://raw.githubusercontent.com/spothq/cryptocurrency-icons/master/svg/color/pol.svg",
    ATOM: "https://raw.githubusercontent.com/spothq/cryptocurrency-icons/master/svg/color/atom.svg",
    ARB: "https://raw.githubusercontent.com/spothq/cryptocurrency-icons/master/svg/color/arb.svg",
    OP: "https://raw.githubusercontent.com/spothq/cryptocurrency-icons/master/svg/color/op.svg",
    MATIC: "https://raw.githubusercontent.com/spothq/cryptocurrency-icons/master/svg/color/matic.svg",
    FTM: "https://raw.githubusercontent.com/spothq/cryptocurrency-icons/master/svg/color/ftm.svg",
    CELO: "https://raw.githubusercontent.com/spothq/cryptocurrency-icons/master/svg/color/celo.svg",
    SEI: "https://raw.githubusercontent.com/spothq/cryptocurrency-icons/master/svg/color/sei.svg",
    INJ: "https://s2.coinmarketcap.com/static/img/coins/64x64/7226.png",
    TIA: "https://raw.githubusercontent.com/spothq/cryptocurrency-icons/master/svg/color/tia.svg",
    SUI: "https://raw.githubusercontent.com/spothq/cryptocurrency-icons/master/svg/color/sui.svg",
    APT: "https://raw.githubusercontent.com/spothq/cryptocurrency-icons/master/svg/color/apt.svg",
    DOT: "https://raw.githubusercontent.com/spothq/cryptocurrency-icons/master/svg/color/dot.svg",
    NEAR: "https://raw.githubusercontent.com/spothq/cryptocurrency-icons/master/svg/color/near.svg",
    FLOW: "https://raw.githubusercontent.com/spothq/cryptocurrency-icons/master/svg/color/flow.svg",
    XTZ: "https://raw.githubusercontent.com/spothq/cryptocurrency-icons/master/svg/color/xtz.svg",
    XRP: "https://raw.githubusercontent.com/spothq/cryptocurrency-icons/master/svg/color/xrp.svg",
  };
  return logos[symbol.toUpperCase()];
}

/**
 * Messages d'erreur NON-degradants : ils décrivent un état attendu ou une
 * information de diagnostic, pas un échec de scan. Les compter comme
 * `degraded: true` faisait afficher WEB_SCAN_DEGRADED côté gsheet pour des
 * scans parfaitement sains (ex. cache-balance hit sans aucun appel RPC).
 * Aligné avec la liste non-destructive côté GAS (_webScanShouldPreserveExistingCache_).
 */
const BENIGN_ERROR_PATTERNS: ReadonlyArray<RegExp> = [
  /^\[BAL_CACHE\]/, // cache balance < 1h — raccourci sans RPC, scan sain
  /^\[CACHED_EMPTY\]/, // vide relu : la lecture complète d'avant n'avait aucune erreur (moteurs du core)
  /decimals_unknown/i, // denom IBC/factory sans décimales connues — info metadata
  /\bprice: NO_PRICE$/i, // gap pricing token isolé — non destructif
  /explorer API No tokens found/i, // réponse valide de l'explorer
  /^\[logs\] SKIPPED /, // blocs trop anciens pour être cherchés : dit, mais une relecture ne ferait pas mieux
];

/**
 * Erreurs TOUJOURS degradantes, verifiees avant la liste benigne : une reparation de prix echouee
 * sur un scan reussi ne doit jamais passer pour un simple trou de prix (revue de la PR 137).
 */
const DEGRADING_FIRST_PATTERNS: ReadonlyArray<RegExp> = [
  /^\[PRICE_REPAIR_FAILED\]/,
];

export function hasDegradingErrors(errors: ReadonlyArray<unknown> | null | undefined): boolean {
  if (!Array.isArray(errors)) return false;
  for (const err of errors) {
    const s = String(err ?? "");
    if (s.length === 0) continue;
    if (DEGRADING_FIRST_PATTERNS.some((re) => re.test(s))) return true;
    if (!BENIGN_ERROR_PATTERNS.some((re) => re.test(s))) return true;
  }
  return false;
}

export function buildChainScan(chainKey: string, assets: WalletAssets, fxRate?: number): ChainScan {
  const chainConfig = getChain(chainKey) ?? getChain(chainKey.toUpperCase());
  const vm = chainConfig?.vm ?? "EVM";
  const nativeDecimals = Number(chainConfig?.CHAIN?.NATIVE_DECIMALS ?? 18);
  const nativeLogo = assets.native?.logoUrl;
  const native: TokenAsset = {
    contract: "native", symbol: assets.native?.symbol ?? "NATIVE", name: assets.native?.symbol ?? "Native",
    decimals: nativeDecimals, balance: assets.native?.balance ?? 0, priceEur: assets.native?.priceEur ?? null,
    priceSource: assets.native?.priceEur == null ? null : (typeof assets.native?.priceSource === "string" ? assets.native.priceSource : "pricing-cascade"),
    valueEur: assets.native?.valueEur ?? null,
    flags: assets.native?.priceStale === true && assets.native?.priceEur != null ? ["STALE_PRICE"] : [], logoUrl: nativeLogo ?? getNativeLogoUrl(assets.native?.symbol ?? ""),
  };
  const rawTokens = (assets.tokens as Array<Record<string, unknown>>) ?? [];
  const tokens: TokenAsset[] = rawTokens.map((token) => ({
    contract: String(token["contract"] ?? token["mint"] ?? token["denom"] ?? ""),
    symbol: String(token["symbol"] ?? ""), name: String(token["name"] ?? token["symbol"] ?? ""),
    decimals: Number(token["decimals"] ?? 18), balance: Number(token["balance"] ?? 0),
    priceEur: (token["priceEur"] as number | null) ?? null,
    priceSource: (token["priceEur"] as number | null) == null ? null : (typeof token["priceSource"] === "string" ? token["priceSource"] : "pricing-cascade"),
    valueEur: (token["valueEur"] as number | null) ?? null,
    flags: [
      ...(token["defi"] && typeof token["defi"] === "object" ? ["DEFI"] : []),
      ...((token["priceEur"] as number | null) == null ? ["NO_PRICE"] : []),
      ...(token["priceStale"] === true && (token["priceEur"] as number | null) != null ? ["STALE_PRICE"] : []),
    ],
    logoUrl: typeof token["logoUrl"] === "string" ? token["logoUrl"] : undefined,
    ...(isListedToken(chainKey, String(token["contract"] ?? "")) ? { listed: true } : {}),
  }));
  const errors = (assets.errors ?? []).map((e: string) => e);
  const totalValueEur = assets.totalValueEur ?? tokens.reduce((s, t) => s + (t.valueEur ?? 0), 0) + (native.valueEur ?? 0);
  const allAssets = [native, ...tokens];
  return {
    chainKey, chainName: assets.chainName ?? chainKey, vm, native, tokens,
    totals: { valueEur: totalValueEur, tokenCount: allAssets.length, pricedCount: allAssets.filter((asset) => asset.priceEur != null).length },
    errors: errors.map(e => ({ chainKey, message: e, stage: "scan" as const })),
    degraded: hasDegradingErrors(errors), fxRate: fxRate ?? 0,
    ...(readsOnlyRecentTokens(chainKey) ? { tokenCoverage: "recent" as const } : {}),
    scanMs: assets.scanMs ?? 0,
    // Set only for a result served from the scan-result cache: its observation time.
    phases: extractPhases(assets), cachedAt: typeof assets.cachedAt === "string" ? assets.cachedAt : null, scriptVersion: CORE_VERSION,
  };
}

// --- Post-auth rate-limit hook (audit 2026-06-05 P1-2) ---
//
// The rate-limit hook must run AFTER the auth hook so `req.user` is populated
// when we classify the request. Registered before, every authenticated user
// was treated as anonymous and hit the stricter 60/min gm_read_anon limit
// instead of the authenticated 300/min bucket.
//
// CSRF origin checks still live in the pre-auth hook (server.ts) — they don't
// need req.user, only the origin header.

export interface PostAuthRateLimitDeps {
  sharedCache: CacheStore;
  metrics: typeof metrics;
  rateLimits: {
    scan: number;
    scanAnon: number;
    auth: number;
    leaderboard: number;
    catchAll: number;
    gmRead: number;
    gmReadAnon: number;
  };
  rateLimitIdentity: (req: { ip: string; headers: Record<string, string | string[] | undefined> }) => string;
  nonceTargetAddress: (req: { query?: unknown }) => string | null;
  /** True for a request that carries the token of the sheet. */
  isSheetCaller?: (req: { headers: Record<string, string | string[] | undefined> }) => boolean;
}

/**
 * The sheet calls from addresses that any Google account can use too: known by its token, it is
 * counted apart, so that anonymous calls cannot use up its allowance. Per minute, all addresses together.
 */
export const SHEET_RATE_LIMIT = 1_200;

/**
 * Atomically increment a rate-limit counter and return whether the request
 * is still under the cap. Mirrors the logic previously inlined in server.ts.
 * Atomic INCR + EXPIRE avoids get-then-set races under SCAN_CONCURRENCY=50.
 *
 * Fenêtre fixe de 60 s (voir CacheStore.incr) : autour d'une frontière de fenêtre, un client peut
 * passer jusqu'à deux fois le plafond en peu de temps ; le plafond n'est pas garanti sur toute
 * minute glissante. C'est le compromis retenu contre l'ancien comportement, qui bloquait
 * indéfiniment un client régulier resté sous le débit autorisé.
 *
 * Si le magasin sait incrémenter mais échoue, la requête est refusée (fail-closed, comme
 * consumeScanBudget) et l'échec est journalisé. On ne retombe pas sur get/set : sur la même clé,
 * ce repli mélangeait un nombre et un objet {count}, repoussait l'échéance et n'était pas atomique.
 */
async function incrRateLimit(
  sharedCache: CacheStore,
  key: string,
  limit: number,
): Promise<boolean> {
  if (typeof sharedCache.incr === "function") {
    try {
      const newCount = await sharedCache.incr(key, 60);
      return newCount <= limit;
    } catch (err) {
      console.error("rate limit counter failed, request rejected:", err instanceof Error ? err.message : String(err));
      return false;
    }
  }
  // Magasin sans incr (aucun en production) : repli historique get/set.
  const entry = await sharedCache.get<{ count: number }>(key);
  if (!entry) { await sharedCache.set(key, { count: 1 }, 60_000); return true; }
  const newCount = entry.count + 1;
  if (newCount <= limit) { await sharedCache.set(key, { count: newCount }, 60_000); return true; }
  return false;
}

/**
 * Cost of a scan request, expressed in chain-checks rather than in requests.
 *
 * The request-count limit alone cannot bound this workload: one request may cover
 * up to MAX_CHAINS_PER_SCAN chains across a batch of wallets, and each pair triggers
 * RPC, discovery and pricing. Counting every request as 1 let a single authenticated
 * account issue orders of magnitude more outbound work than the limit suggests.
 */
/**
 * A deep scan reads 200 000 blocks of logs per EVM chain instead of 5 000. It used to cost the
 * same as a normal scan, anonymous callers included (audit of 11/11, A4).
 */
export const DEEP_SCAN_COST_FACTOR = 10;

/** Custom tokens read for one more unit of cost, per chain: each one needs its own metadata calls. */
const CUSTOM_TOKENS_PER_UNIT = 10;

export function scanRequestCost(chainCount: number, walletCount = 1, deep = false, customTokenCount = 0): number {
  const chains = Number.isFinite(chainCount) ? Math.max(0, Math.floor(chainCount)) : 0;
  const wallets = Number.isFinite(walletCount) ? Math.max(1, Math.floor(walletCount)) : 1;
  return Math.max(1, chains * wallets) * (deep ? DEEP_SCAN_COST_FACTOR : 1) + chains * Math.floor(customTokenCount / CUSTOM_TOKENS_PER_UNIT);
}

/**
 * Consume `cost` units from a per-minute budget. Returns false once the budget is
 * exhausted, without consuming further, so a single oversized request cannot be
 * rejected repeatedly while still burning the budget.
 */
export async function consumeScanBudget(
  sharedCache: CacheStore,
  key: string,
  cost: number,
  limit: number,
): Promise<boolean> {
  if (typeof sharedCache.consume !== "function") return false;
  try {
    return await sharedCache.consume(key, cost, limit, 60);
  } catch {
    return false;
  }
}

/** Several people share one address (home, office): it gets a few times one account's budget. */
export const SCAN_IP_LIMIT_FACTOR = 3;

/**
 * One limiter for the chain scans of every synchronous request: a limiter per request bounds
 * nothing once requests arrive in parallel.
 */
export function createScanGate(concurrency: number, maxPending: number) {
  const pool = pLimit(concurrency);
  return {
    isFull: (): boolean => pool.pendingCount >= maxPending,
    run: <T>(scan: () => Promise<T>): Promise<T> => pool(scan),
  };
}

/** Charges a scan's work to the account, then to its address: refused scans of one account take nothing from its neighbours. */
export async function chargeScanWork(
  sharedCache: CacheStore,
  caller: { userId?: string; ip: string },
  cost: number,
  limits: { signedIn: number; anonymous: number },
): Promise<boolean> {
  const key = (identity: string) => `rate_limit:scan_chain_checks:${identity}`;
  if (!caller.userId) return consumeScanBudget(sharedCache, key(caller.ip), cost, limits.anonymous);
  if (!await consumeScanBudget(sharedCache, key(caller.userId), cost, limits.signedIn)) return false;
  return consumeScanBudget(sharedCache, key(`accounts:${caller.ip}`), cost, limits.signedIn * SCAN_IP_LIMIT_FACTOR);
}

/** Chains and tokens one account may add to its scan history per day: about a hundred full scans. */
export const SCAN_HISTORY_DAILY_ITEMS = 50_000;

/** Whether this scan still fits in the day's history, for the account and for the address. The scan itself is always served. */
export async function scanHistoryHasRoom(sharedCache: CacheStore, caller: { userId: string; ip: string }, items: number): Promise<boolean> {
  if (typeof sharedCache.consume !== "function") return false;
  const take = (identity: string, limit: number) => sharedCache.consume!(`scan_history:${identity}`, items, limit, 86_400);
  try {
    return await take(`user:${caller.userId}`, SCAN_HISTORY_DAILY_ITEMS) && await take(`ip:${caller.ip}`, SCAN_HISTORY_DAILY_ITEMS * SCAN_IP_LIMIT_FACTOR);
  } catch {
    return false;
  }
}

/** How long a scan stays in the history (decision of Florian, 23/12/2026). The history page says the same. */
const SCAN_HISTORY_MS = 365 * 24 * 60 * 60 * 1000;

/** Deletes the scans older than that, except those whose share link still works. */
export async function deleteOldScans(prisma: PrismaClient, now = new Date()): Promise<void> {
  await prisma.walletScan.deleteMany({
    where: { createdAt: { lt: new Date(now.getTime() - SCAN_HISTORY_MS) }, OR: [{ shareToken: null }, { expiresAt: { lt: now } }] },
  });
}

/**
 * Plafond global par IP des demandes de nonce, toutes cibles confondues, en multiple du plafond
 * par cible. Sans lui, changer d'adresse cible a chaque appel contournait la limite (audit du
 * 10/11/2026). Un multiple (et non le meme plafond) garde de la marge pour une IP partagee.
 */
export const NONCE_IP_LIMIT_FACTOR = 3;

export async function applyPostAuthRateLimit(
  req: FastifyRequest,
  reply: FastifyReply,
  deps: PostAuthRateLimitDeps,
): Promise<void> {
  const method = req.method.toUpperCase();
  const path = canonicalApiPathname(req.url);
  const bucket = getApiRateLimitBucket(method, req.url);
  if (bucket === null) return;
  const isNoncePath = path === "/api/auth/nonce" || path === "/api/wallets/nonce";
  const nonceAddr = isNoncePath ? deps.nonceTargetAddress(req) : null;
  const isAnonymous = !req.user;
  const isSheet = path?.startsWith("/api/gsheet/") === true && deps.isSheetCaller?.(req) === true;
  const limit = isSheet ? SHEET_RATE_LIMIT
    : bucket === "scan_poll" ? SCAN_POLL_RATE_LIMIT
    : bucket === "logo" ? LOGO_RATE_LIMIT
    : bucket === "price" ? PRICE_RATE_LIMIT
    : bucket === "scan" ? (isAnonymous ? deps.rateLimits.scanAnon : deps.rateLimits.scan)
    : bucket === "leaderboard" ? deps.rateLimits.leaderboard
      : bucket === "catch_all" ? deps.rateLimits.catchAll
        : bucket === "gm_read" ? (isAnonymous ? deps.rateLimits.gmReadAnon : deps.rateLimits.gmRead)
          : deps.rateLimits.auth;
  const id = deps.rateLimitIdentity(req);
  const suffix = nonceAddr ? `${id}|${nonceAddr}` : id;
  const key = isSheet ? "rate_limit:gsheet" : `rate_limit:${bucket}:${suffix}`;
  // Nonces : un second compteur par IP seule, independant de la cible demandee.
  const ipCapExceeded = nonceAddr !== null
    && !await incrRateLimit(deps.sharedCache, `rate_limit:${bucket}_ip:${id}`, limit * NONCE_IP_LIMIT_FACTOR);
  if (ipCapExceeded || !await incrRateLimit(deps.sharedCache, key, limit)) {
    deps.metrics.recordRateLimit(bucket === "gm_read" ? "gm" : bucket === "scan_poll" ? "scan" : bucket === "logo" || bucket === "price" ? "catch_all" : bucket);
    const message = bucket === "scan" ? "Too many scans. Wait 1 minute." : "Too many requests.";
    return reply.code(429).send({ error: "rate_limited", message });
  }
}

/**
 * Register the rate-limit `onRequest` hook on a Fastify instance. MUST be
 * called AFTER `authPlugin(app, prisma, sharedCache)` so the auth hook
 * populates `req.user` first.
 */
export function registerPostAuthRateLimit(app: FastifyInstance, deps: PostAuthRateLimitDeps): void {
  app.addHook("onRequest", async (req, reply) => {
    await applyPostAuthRateLimit(req, reply, deps);
  });
}

/**
 * Chaines dont plus aucun endpoint RPC ne repond.
 *
 * Une chaine morte ne declenche rien aujourd'hui: le scan echoue, le cache est
 * preserve, et personne ne le voit. "Ledger - Degen" est reste ainsi du
 * 2026-08-04 au 2026-08-06 � trois RPC hors service � jusqu'a ce qu'un humain
 * remarque une cellule figee.
 *
 * Critere volontairement strict, pour que l'alerte garde sa valeur de signal:
 *  - au moins `minScans` scans observes, sinon un demarrage suffirait a alerter;
 *  - au moins une erreur RPC par scan, donc un echec systematique et non un
 *    endpoint lent de temps en temps;
 *  - aucun token trouve, ce qui distingue une chaine injoignable d'une chaine
 *    saine dont le wallet est simplement vide (celle-ci ne produit aucune
 *    erreur RPC).
 */
export interface ChainScanMetrics {
  scans: number;
  tokensFound: number;
  rpcErrors: number;
  unreachableScans?: number;
}

export function isUnreachableScan(messages: string[]): boolean {
  return messages.some((message) => {
    const text = String(message ?? "").toLowerCase();
    return text.includes("unavailable on every endpoint")
      || text.includes("all rpc endpoints failed")
      || text.includes("failed on all rpc");
  });
}

export function findUnreachableChains(
  byChain: Record<string, ChainScanMetrics>,
  openCircuitChains: string[] = [],
  minScans = 3,
): string[] {
  const out = new Set<string>();
  for (const [chain, m] of Object.entries(byChain ?? {})) {
    if (!m || m.scans < minScans) continue;
    // Les donnees en cache peuvent contenir des tokens alors que plus aucun RPC
    // ne repond. On se fonde donc sur le marqueur strict observe par scan, pas
    // sur le contenu preserve. Le fallback garde la compatibilite des snapshots
    // produits avant l'ajout de ce compteur.
    if (m.unreachableScans !== undefined) {
      if (m.unreachableScans < minScans || m.unreachableScans !== m.scans) continue;
    } else {
      if (m.tokensFound > 0 || m.rpcErrors < m.scans) continue;
    }
    out.add(chain.toUpperCase());
  }
  // Un circuit ouvert est le signal le plus fort et le plus fiable: il s'ouvre
  // apres des echecs repetes, puis court-circuite les appels suivants. Ces
  // scans-la deviennent instantanes et ne produisent plus d'erreur RPC, si bien
  // que le critere ci-dessus cesse justement de voir la chaine au moment ou
  // elle est le plus surement morte. Mesure du 2026-08-06 sur DEGEN: scans a
  // 1064 ms puis 200 ms et 194 ms, plus aucune erreur comptee.
  for (const chain of openCircuitChains ?? []) {
    if (chain) out.add(String(chain).toUpperCase());
  }
  return [...out].sort();
}
/**
 * Classe une erreur de scan dans UNE seule categorie.
 *
 * La classification vivait en double dans scan.ts, avec des regles differentes
 * entre le comptage et l'enregistrement: `chain_timeout` etait reconnu a
 * l'enregistrement mais pas au comptage, et une erreur contenant a la fois
 * "price" et "fetch" etait comptee dans deux categories, rendant
 * `otherErrs = total - rpc - price - balCache` negatif.
 *
 * Le test `includes("RPC")` etait par ailleurs sensible a la casse: un echec
 * d'endpoint comme "https://rpc.degen.tips: HTTP 429" ne contient pas "RPC" en
 * majuscules et etait donc compte en "other". Les erreurs d'endpoint, qui sont
 * les plus frequentes, echappaient ainsi entierement au compteur RPC � et donc
 * aux tableaux de bord censes les surveiller.
 */
export type ScanErrorKind = "balCache" | "timeout" | "pricing" | "rpc" | "other";

export function classifyScanError(message: string): ScanErrorKind {
  const raw = String(message ?? "");
  const text = raw.toLowerCase();
  if (text.includes("bal_cache")) return "balCache";
  if (text.includes("chain_timeout")) return "timeout";
  // Le pricing passe avant le RPC: "price: NO_PRICE" est un defaut de
  // valorisation, meme quand le message mentionne un appel reseau.
  if (text.includes("no_price") || text.includes("absurd_price") || text.includes("price")) return "pricing";
  if (
    text.includes("rpc")
    || text.includes("consensus")
    || text.includes("fetch")
    || text.includes("endpoint")
    || text.includes("http://")
    || text.includes("https://")
    || /\bhttp\s+\d{3}\b/.test(text)
  ) return "rpc";
  return "other";
}
