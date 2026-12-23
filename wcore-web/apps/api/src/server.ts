import Fastify from "fastify";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import cookie from "@fastify/cookie";
import compress from "@fastify/compress";
import { pathToFileURL } from "node:url";
import { PrismaClient } from "@wcore/db";
import { CORE_VERSION, readBoundedText, chainList, isChainDisabled, createCacheStore, isAtomicCacheStore, MemoryCacheStore, CircuitBreaker, loadChainlist, metrics, sendAlert, warmDynamicRpcEndpoints } from "@wcore/core";
import { BUILD_INFO_PATH, GM_FACTORIES, resolveBuildIdentity } from "@wcore/shared";
import { readFileSync } from "node:fs";

// Le cache d'endpoints dynamiques vit 6 h; on le renouvelle avant expiration.
const RPC_WARM_INTERVAL_MS = 5 * 60 * 60 * 1000;

import { authPlugin } from "./auth.js";
import { gamificationPlugin, seedGmContracts } from "./gamification/index.js";
import { supportPlugin } from "./support.js";
import { scanPlugin } from "./plugins/scan.js";
import { createEnrichmentScanStepIfConfigured } from "./integrations/portfolio-enrichment/scan-enrichment.js";
import { adminPlugin, DependencyTransitionTracker, dependencyHealthStatus } from "./plugins/admin.js";
import { healthPlugin } from "./plugins/health.js";
import { bridgePlugin } from "./plugins/bridge.js";
import { createLifiAdapter } from "./bridge/lifi.js";
import { createRelayAdapter } from "./bridge/relay.js";
import { registryChains } from "./bridge/coverage.js";
import { sentinelPlugin, startSentinelScheduler, type SentinelDeps } from "./plugins/sentinel.js";
import { MAX_CUSTOM_TOKENS } from "./schemas.js";
import { createSentinelStore, exposuresForUser, type WalletScanReader } from "./plugins/sentinel-store.js";
import { safeFetch } from "./lib/safe-http.js";
import { walletPlugin } from "./plugins/wallet.js";
import { cexPlugin, createDefaultKrakenReader, readGsheetKrakenBalances } from "./plugins/cex.js";
import { chainsPlugin } from "./plugins/chains.js";
import { metricsPlugin } from "./plugins/metrics-plugin.js";
import { analyticsPlugin, createPrismaAnalyticsStore } from "./plugins/analytics.js";
import { sharePlugin } from "./plugins/share.js";
import { gsheetPlugin } from "./plugins/gsheet.js";
import { createPrismaNotifyAdmission } from "./plugins/gsheet-notify.js";
import { createPrismaAckStore, createPrismaPageAckStore, maskAckUrl } from "./plugins/gsheet-trade-ack.js";
import { pageCountersFor, tradeAckPagePlugin } from "./plugins/trade-ack-page.js";
import { createRpcBytecodeFetcher, createScamEnrichmentLoader, createScamDecisionLogger } from "./plugins/scam-enrichment.js";
import { CanonicalStockService } from "./stocks/stock-service.js";
import { buildGsheetStockPortfolioSnapshot } from "./stocks/stock-portfolio.js";
import { CanonicalCryptoService } from "./crypto/crypto-listing-service.js";
import { toCryptoMarketCapRow, toStockMarketCapRow } from "./market-cap/presentation.js";
import { registerLogoRoutes } from "./market-cap/logo.js";
import { rowChanges, withHistoryChanges } from "./market-cap/price-history.js";
import { allowForcedRefresh } from "./market-cap/forced-refresh.js";
import { RealTPriceSource } from "@wcore/core";
import { buildChainScan, deleteOldScans, findUnreachableChains, isAllowedCsrfOrigin, registerPostAuthRateLimit, requiresCsrfOriginCheck, validateChains, validateCustomToken } from "./server-helpers.js";
import { isAdminAuthorized, safeEq } from "./admin-auth.js";
import { apiConfig } from "./config.js";
import { describePositionalTrust, positionalTrustProxy, trustProxyStartupWarning } from "./trust-proxy.js";

// `true` and numeric hop counts are rejected by configuration. They do not
// authenticate the connecting peer. Use trusted proxy IPs or CIDR ranges;
// absent/false keeps the loopback-only fallback.
const PORT = apiConfig.server.port;
const HOST = apiConfig.server.host;
// Trust is bound to the hop (see trust-proxy.ts): a non-public peer at hop 0 (internal proxy), a public
// edge at hop 1, nothing beyond. An Internet-routable address is never trusted as the connecting peer.
const trustProxyScope = positionalTrustProxy(apiConfig.server.trustProxy);
const trustProxy = trustProxyScope.trust;

// Same fields as Fastify's default request log, with the tap URL query (token) masked.
function serializeLoggedRequest(request: { method?: string; url?: string; host?: string; ip?: string; socket?: { remotePort?: number } }) {
  return {
    method: request.method,
    url: maskAckUrl(request.url),
    host: request.host,
    remoteAddress: request.ip,
    remotePort: request.socket?.remotePort,
  };
}

/** A Zod validation error, also when a schema comes from another copy of zod. */
function isValidationError(error: unknown): boolean {
  return error instanceof Error && error.name === "ZodError" && Array.isArray((error as { issues?: unknown }).issues);
}

const app = Fastify({
  trustProxy,
  logger: apiConfig.runtime.isTest
    ? false
    : (apiConfig.server.usePrettyLogger
      ? { level: apiConfig.server.logLevel, transport: { target: "pino-pretty" }, serializers: { req: serializeLoggedRequest } }
      : { level: apiConfig.server.logLevel, serializers: { req: serializeLoggedRequest } }),
});

// Audit of 11/11, A9: routes validate with Schema.parse(), which throws on bad input. Fastify
// answered those with a 500 that also echoed the schema's error details. A validation error is
// the caller's mistake: 400, with no detail. An error of ours (500 and above) goes to the logs, and
// only its status to the caller. Every other error goes on to Fastify's own handler, unchanged. Set before any route is registered, since a route keeps the handler it was built with.
app.setErrorHandler((error, req, reply) => {
  if (isValidationError(error)) return reply.code(400).send({ error: "invalid_request" });
  const status = (error as { statusCode?: number }).statusCode ?? 500;
  if (status < 500) throw error;
  req.log.error({ err: error }, "request failed");
  return reply.code(status).send({ error: "internal_error" });
});

const trustProxyWarning = trustProxyStartupWarning(apiConfig.server.trustProxy, apiConfig.runtime.isProduction);
if (trustProxyWarning) app.log.warn(trustProxyWarning);
// Address-free summary, so the effective scope is observable in the deploy logs without reading the variable.
app.log.info(describePositionalTrust(trustProxyScope));

const redisConfig = apiConfig.redis.config;
const sharedCache = redisConfig
  ? await createCacheStore({
    ...redisConfig,
    onFallback: (err) => {
      app.log.warn({ err: err instanceof Error ? err.message : String(err), redisUrlConfigured: apiConfig.redis.configuredViaUrl, redisHost: redisConfig.host, redisPort: redisConfig.port },
        "redis unreachable — falling back to in-memory cache");
    },
  })
  : Object.assign(new MemoryCacheStore(), { errorCount: 0 });

const cacheBackend = isAtomicCacheStore(sharedCache) ? sharedCache.backend : "memory";
// Diagnostic: log cache backend at startup so we know if discovery/pricing
// caches are shared (Redis) or per-process (MemoryCacheStore).
app.log.info(
  { redisConfigured: !!redisConfig, cacheType: cacheBackend, redisHost: redisConfig?.host, redisPort: redisConfig?.port },
  "cache backend initialized",
);

// --- Circuit Breakers ---

const circuitBreakers = new Map<string, CircuitBreaker>();
function getCircuitBreaker(chain: string): CircuitBreaker {
  const key = chain.toLowerCase();
  if (!circuitBreakers.has(key)) {
    // decayMs=5min: failureCount auto-resets on idle, so a chain isn't permanently
    // excluded after intermittent failures (cf. memory project_circuit_breaker_decay).
    const breaker = new CircuitBreaker(key, 20, 120_000, 300_000);
    breaker.setEventListener((evt) => {
      app.log.warn(evt, `circuit ${evt.event} for ${evt.chain}`);
      const severity = evt.event === "circuit_opened" ? "critical" : "info";
      sendAlert({ type: evt.event, severity, service: "wcore-api", ts: evt.ts, data: { chain: evt.chain, failureCount: evt.failureCount, openedAt: evt.openedAt } }).catch(() => {});
      recordOpsEvent(evt.event, severity, `Circuit ${evt.event} for ${evt.chain}`, { chain: evt.chain, failureCount: evt.failureCount });
    });
    circuitBreakers.set(key, breaker);
  }
  return circuitBreakers.get(key)!;
}

// --- Plan & Rate Limit ---

const MAX_CHAINS_PER_SCAN = apiConfig.limits.maxChainsPerScan;
const ANONYMOUS_MAX_CHAINS_PER_SCAN = apiConfig.limits.anonymousMaxChainsPerScan;
const PLAN_LIMITS: Record<string, { maxChains: number; maxScansPerDay: number; multiWalletPdf: boolean }> = {
  free: { maxChains: 120, maxScansPerDay: 9999, multiWalletPdf: true },
  pro: { maxChains: 120, maxScansPerDay: 9999, multiWalletPdf: true },
  admin: { maxChains: 120, maxScansPerDay: 9999, multiWalletPdf: true },
};

// Plan cache: avoids a Prisma roundtrip per /api/scan (20 concurrent scans
// for the same user previously fired 20 identical DB queries). 5-min TTL.
const USER_PLAN_CACHE_TTL_MS = 5 * 60_000;
const userPlanCacheKey = (userId: string) => `user_plan:${userId}`;

async function getUserPlan(userId: string): Promise<string> {
  const cacheKey = userPlanCacheKey(userId);
  try {
    const cached = await sharedCache.get<string>(cacheKey);
    if (cached) return cached;
  } catch { /* cache miss tolerated */ }
  try {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { plan: true } });
    const plan = user?.plan ?? "free";
    sharedCache.set(cacheKey, plan, USER_PLAN_CACHE_TTL_MS).catch(() => { /* cache write failed */ });
    return plan;
  } catch (e) { console.error("getUserPlan DB error:", (e).message || String(e)); return "free"; }
}

async function getScanLimit(userId: string): Promise<number> {
  const plan = await getUserPlan(userId);
  return (PLAN_LIMITS[plan] ?? PLAN_LIMITS["free"]!).maxChains;
}

const RATE_LIMIT_SCAN = apiConfig.limits.rateLimitScan;
const RATE_LIMIT_SCAN_ANON = apiConfig.limits.rateLimitScanAnon;
const RATE_LIMIT_AUTH = apiConfig.limits.rateLimitAuth;
const RATE_LIMIT_LEADERBOARD = apiConfig.limits.rateLimitLeaderboard;
const RATE_LIMIT_CATCH_ALL = apiConfig.limits.rateLimitCatchAll;
// The /gm page renders ~30 chain cards; even after the per-card global-fetch
// fix, deployed-but-undone cards each do a targeted status-onchain reconcile.
// Keep this generous so a single page load can never 429 the header's GM reads.
// Lower for unauthenticated requests to prevent RPC amplification.
const RATE_LIMIT_GM_READ = apiConfig.limits.rateLimitGmRead;
const RATE_LIMIT_GM_READ_ANON = apiConfig.limits.rateLimitGmReadAnon;

function rateLimitIdentity(req: { ip: string; headers: Record<string, string | string[] | undefined> }): string {
  // Always use IP for rate-limit identity. Do NOT derive a bucket from an
  // unverified cookie — an attacker can rotate the cookie value at will to
  // create infinite rate-limit buckets and bypass DoS protection.
  return "ip:" + req.ip;
}

// For pre-auth nonce endpoints, IP-only keying is spoofable via X-Forwarded-For
// if the trusted proxy list is wrong. Binding to the queried address
// adds a second axis: an attacker must rotate addresses to scale a flood, and
// each address gets its own per-minute bucket.
function nonceTargetAddress(req: { query?: unknown }): string | null {
  const q = req.query as Record<string, unknown> | undefined;
  const raw = q?.address;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length < 4 || trimmed.length > 150) return null;
  return trimmed;
}

// Rate limiting itself lives in server-helpers.ts (registerPostAuthRateLimit).

// --- Prisma & Admin ---

const prisma = new PrismaClient();

// Admin auth centralized in ./admin-auth.ts (timing-safe, shared with support plugin).

// --- Ops Events ---

async function recordOpsEvent(type: string, severity: string, message: string, data: Record<string, unknown> = {}) {
  try {
    await prisma.opsEvent.create({ data: { type, severity, message, data: data as never } });
  } catch (e) { console.error("recordOpsEvent DB error:", (e).message || String(e)); }
}

async function checkRedis(): Promise<boolean> {
  if (!redisConfig) return true;
  if (!isAtomicCacheStore(sharedCache) || sharedCache.backend !== "redis") return false;
  const key = `health:ping:${Date.now()}:${Math.random().toString(16).slice(2)}`;
  const ok = await sharedCache.add(key, { ts: Date.now() }, 5000).catch(() => false);
  if (ok) sharedCache.delete(key).catch(() => {});
  return ok;
}

const dependencyTransitions = new DependencyTransitionTracker({
  recordOpsEvent,
  // The webhook accepts recovery event names; the shared AlertEvent union has
  // not yet been widened beyond the original down-only dependency events.
  sendAlert: (alert) => sendAlert(alert as Parameters<typeof sendAlert>[0]),
});

// Memoire des chaines deja signalees: l'alerte doit se lever une fois, pas
// toutes les 5 minutes. Repartie a zero au redemarrage, ce qui est voulu — une
// chaine toujours morte sera re-signalee apres un deploiement.
const unreachableChainsAlerted = new Set<string>();

async function snapshotMetrics() {
  try {
    const snap = metrics.snapshot();
    const now = Date.now();
    const dbOk = await prisma.$queryRaw`SELECT 1`.then(() => true).catch(() => false);
    const redisOk = await checkRedis();
    const circuits = Object.fromEntries(Array.from(circuitBreakers.entries()).map(([k, v]) => [k, v.getStatus()]));
    const openCircuits = Object.values(circuits).filter((c: { state: string }) => c.state === "OPEN").length;
    const gm24h = await prisma.onchainGm.count({ where: { createdAt: { gte: new Date(now - 24 * 60 * 60 * 1000) } } }).catch(() => 0);
    const gm7d = await prisma.onchainGm.count({ where: { createdAt: { gte: new Date(now - 7 * 24 * 60 * 60 * 1000) } } }).catch(() => 0);
    const gm30d = await prisma.onchainGm.count({ where: { createdAt: { gte: new Date(now - 30 * 24 * 60 * 60 * 1000) } } }).catch(() => 0);
    const rpcErrors = Object.values(snap.errors.byChain).reduce((s, c) => s + c.rpc, 0);
    const pricingErrors = Object.values(snap.errors.byChain).reduce((s, c) => s + c.pricing, 0);
    const status = dependencyHealthStatus(dbOk, redisOk, openCircuits);
    await dependencyTransitions.observe({ db: dbOk, redis: redisOk }, new Date(now));
    // Une chaine dont tous les RPC sont morts n'ouvre aucun circuit et ne fait
    // rien echouer: le scan est degrade, le cache preserve, et personne ne le
    // voit. "Ledger - Degen" est reste ainsi deux jours. On le signale une fois
    // par chaine, sinon l'alerte se repeterait toutes les 5 min et perdrait sa
    // valeur de signal.
    const openCircuitChains = Object.entries(circuits)
      .filter(([, c]) => (c as { state: string }).state === "OPEN")
      .map(([chain]) => chain);
    for (const chain of findUnreachableChains(snap.scans.byChain, openCircuitChains)) {
      if (unreachableChainsAlerted.has(chain)) continue;
      unreachableChainsAlerted.add(chain);
      const m = snap.scans.byChain[chain] ?? snap.scans.byChain[chain.toLowerCase()];
      const detail = `${m?.rpcErrors ?? 0} RPC errors over ${m?.scans ?? 0} scans, ${m?.tokensFound ?? 0} token found`;
      console.warn(`[chain_unreachable] ${chain}: ${detail}`);
      // recordOpsEvent est le seul canal reellement consultable aujourd'hui:
      // sendAlert est un no-op tant qu'ALERT_WEBHOOK_URL n'est pas configure
      // (verifie le 2026-08-06 — la variable est absente en production, donc
      // meme les alertes "circuit_opened" en severite critical ne partent
      // nulle part). L'evenement persiste est lisible via /api/admin/events.
      await recordOpsEvent("chain_unreachable", "warning", `All RPC endpoints failing for ${chain}`, {
        chain,
        scans: m?.scans ?? 0,
        rpcErrors: m?.rpcErrors ?? 0,
        circuitOpen: openCircuitChains.some((c) => c.toUpperCase() === chain),
      });
      sendAlert({
        type: "chain_unreachable",
        severity: "warning",
        service: "wcore-api",
        ts: new Date().toISOString(),
        data: { chain, scans: m?.scans ?? 0, rpcErrors: m?.rpcErrors ?? 0 },
      }).catch(() => { /* alerting is best-effort, never blocks the snapshot */ });
    }
    await prisma.systemMetricSnapshot.create({ data: { status, dbOk, redisOk, openCircuits, rpcErrors, pricingErrors, scanCount: snap.scans.total, gm24h, gm7d, gm30d } });
    await prisma.systemMetricSnapshot.deleteMany({ where: { createdAt: { lt: new Date(now - 7 * 24 * 60 * 60 * 1000) } } });
    await prisma.opsEvent.deleteMany({ where: { createdAt: { lt: new Date(now - 7 * 24 * 60 * 60 * 1000) } } });
    await prisma.funnelEventAggregate.deleteMany({ where: { bucketDate: { lt: new Date(now - 180 * 24 * 60 * 60 * 1000) } } });
    await deleteOldScans(prisma);
  } catch (e) { console.error("snapshotMetrics DB error:", (e).message || String(e)); }
}

// --- Middleware ---

await app.register(cors, {
  origin: apiConfig.cors.fastifyOrigin,
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "x-admin-token", "x-scan-poll-token"],
});

await app.register(compress, { global: true });

await app.register(helmet, {
  contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"], baseUri: ["'none'"], formAction: ["'none'"] } },
});

await app.register(cookie);

app.addHook("onRequest", async (req, reply) => {
  // CSRF protection: validate Origin/Referer on state-changing endpoints that use cookie auth.
  // Cookies with SameSite=None are vulnerable to cross-site form submissions.
  // This middleware ensures the request comes from the expected CORS_ORIGIN domain(s).
  // Rate-limiting intentionally lives in a separate hook registered after authPlugin below
  // so `req.user` is populated when the bucket is selected (audit 2026-06-05 P1-2).
  const method = req.method.toUpperCase();
  const path = req.url.split("?")[0] ?? "";
  if (requiresCsrfOriginCheck(method, path)) {
      // Fail fast in production if CORS_ORIGIN is not set — a missing origin
      // allowlist silently disables CSRF protection (fail-open).
      if (apiConfig.cors.origins.length === 0 && apiConfig.runtime.isProduction) {
        return reply.code(500).send({ error: "csrf_config_missing", message: "CORS_ORIGIN must be set in production." });
      }
      if (apiConfig.cors.origins.length > 0) {
        const allowed = isAllowedCsrfOrigin(
          req.headers.origin as string | undefined,
          req.headers.referer as string | undefined,
          apiConfig.cors.origins,
        );
        // Dev-bypass is explicit: only when running tests. NODE_ENV unset in prod must NOT
        // fail open.
        const allowDevBypass = apiConfig.runtime.isTest;
        if (!allowed && !allowDevBypass) {
          return reply.code(403).send({ error: "csrf_origin_mismatch", message: "Origin not in allowlist" });
        }
      }
  }
});

// --- Core Plugins ---

await authPlugin(app, prisma, sharedCache);
// Register the rate-limit hook AFTER authPlugin so `req.user` is populated
// when the bucket is selected. Before this fix, the hook was registered
// before authPlugin (server.ts:233, pre-refactor) and every authenticated
// request was treated as anonymous, hitting the stricter 60/min gm_read
// limit instead of the authenticated 300/min bucket (audit 2026-06-05 P1-2).
registerPostAuthRateLimit(app, {
  sharedCache,
  metrics,
  rateLimits: {
    scan: RATE_LIMIT_SCAN,
    scanAnon: RATE_LIMIT_SCAN_ANON,
    auth: RATE_LIMIT_AUTH,
    leaderboard: RATE_LIMIT_LEADERBOARD,
    catchAll: RATE_LIMIT_CATCH_ALL,
    gmRead: RATE_LIMIT_GM_READ,
    gmReadAnon: RATE_LIMIT_GM_READ_ANON,
  },
  rateLimitIdentity,
  nonceTargetAddress,
  isSheetCaller: ({ headers }) => {
    const token = headers["x-gsheet-token"], expected = apiConfig.integrations.gsheetApiToken;
    return typeof token === "string" && !!expected && safeEq(token, expected);
  },
});
await gamificationPlugin(app, prisma, isAdminAuthorized);
await supportPlugin(app, prisma);

// --- Chain Sentinel (fermetures et migrations de reseaux) ---
// Collecte serveur des sources officielles (anti-SSRF via safeFetch), persistance
// dans le cache partage (Redis), propositions validees par un administrateur.
// Aucune operation wallet. Planification activee seulement si SENTINEL_ENABLED=true.
// Etat durable dans PostgreSQL ; verrou dans Redis. Sans Redis (repli memoire), le
// verrou n'est pas partage entre instances : la collecte ne s'execute pas (echec ferme),
// et la sante passe en STALE, ce qui leve une alerte visible.
const sentinelLock = isAtomicCacheStore(sharedCache)
  ? sharedCache
  : { add: async () => false, delete: async () => {} };
const sentinelDeps: SentinelDeps = {
  store: createSentinelStore(prisma, sentinelLock),
  intervalMs: 6 * 3600 * 1000,
  fetchText: async (url: string) => {
    const res = await safeFetch(url, { signal: AbortSignal.timeout(10_000), headers: { "user-agent": "wcore-chain-sentinel/1" } });
    const text = await readBoundedText(res, 2_000_000, { truncate: true });
    return { status: res.status, text };
  },
};
await app.register(sentinelPlugin, {
  ...sentinelDeps,
  isAdmin: (req) => isAdminAuthorized(req),
  userId: (req) => req.user?.id ?? null,
  // Dernier scan de chaque adresse de l'utilisateur ; sans scan, aucune exposition (=> NOT_COVERED).
  exposuresFor: (userId: string, chainKeys: string[]) => exposuresForUser(prisma as unknown as WalletScanReader, userId, chainKeys),
});
// --- Bridge (lot 1 : devis en lecture seule ; lot 2 : execution derriere BRIDGE_EXECUTION_ENABLED, eteint par defaut) ---
await app.register(bridgePlugin, {
  adapters: [
    createLifiAdapter({ fetch, apiKey: apiConfig.integrations.lifiApiKey }),
    createRelayAdapter({ fetch, apiKey: apiConfig.integrations.bridgeRelayApiKey }),
  ],
  chains: () => registryChains(chainList, isChainDisabled),
  lifiKeyed: Boolean(apiConfig.integrations.lifiApiKey),
  // Lot 2: OFF unless BRIDGE_EXECUTION_ENABLED=true (set by the owner on Railway); also the kill switch.
  executionEnabled: apiConfig.integrations.bridgeExecutionEnabled,
  fees: apiConfig.integrations.bridgeFees,
});

// --- Health ---

// Liveness et readiness vivent dans ./plugins/health.ts, ou leurs garanties
// sont verrouillees par des tests: /health ne sonde aucune dependance et
// n'expose pas l'etat des disjoncteurs (SEC-10), /ready repond 503 des que
// PostgreSQL ou Redis manque.
await app.register(healthPlugin, {
  checkDb: () => prisma.$queryRaw`SELECT 1`.then(() => true).catch(() => false),
  checkRedis,
  coreVersion: CORE_VERSION,
  chainCount: chainList.length,
  build: resolveBuildIdentity((() => {
    try { return readFileSync(BUILD_INFO_PATH, "utf8"); } catch { return null; }
  })(), process.env),
});

app.get("/api/me/plan", async (req, reply) => {
  if (!req.user) return reply.code(401).send({ error: "not_authenticated" });
  const plan = await getUserPlan(req.user.id);
  const limits = PLAN_LIMITS[plan] ?? PLAN_LIMITS["free"]!;
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const scansUsedToday = await prisma.walletScan.count({ where: { userId: req.user.id, createdAt: { gte: today } } }).catch(() => 0);
  const resetAt = new Date(today.getTime() + 24 * 60 * 60 * 1000).toISOString();
  const remaining = Math.max(0, limits.maxScansPerDay - scansUsedToday);
  return { plan, limits, scansUsedToday, scansRemainingToday: remaining, scanLimitResetAt: resetAt };
});

// --- Helpers for plugins ---

async function resolveCustomTokens(userId: string | undefined, requestTokens: unknown): Promise<string[]> {
  const tokens = new Set<string>();
  if (Array.isArray(requestTokens)) {
    for (const token of requestTokens) {
      if (validateCustomToken(token)) tokens.add(token.trim().toLowerCase());
      if (tokens.size >= MAX_CUSTOM_TOKENS) break;
    }
  }
  if (userId && tokens.size < MAX_CUSTOM_TOKENS) {
    try {
      const persisted = await prisma.customToken.findMany({ where: { userId }, select: { contract: true }, take: MAX_CUSTOM_TOKENS });
      for (const token of persisted) {
        if (validateCustomToken(token.contract)) tokens.add(token.contract.trim().toLowerCase());
        if (tokens.size >= MAX_CUSTOM_TOKENS) break;
      }
    } catch (e) { console.error("customToken findMany DB error:", (e).message || String(e)); }
  }
  return [...tokens];
}

// --- Feature Plugins ---

// WC-11: enrichment stays fully disabled (byte-identical scan) unless the existing
// config already authorizes it (enabled + non-blank Zerion credential).
const enrichmentStep = createEnrichmentScanStepIfConfigured({
  zerion: apiConfig.portfolioEnrichment.zerion,
  store: sharedCache,
});
await scanPlugin(app, { prisma, sharedCache, getCircuitBreaker, validateChains, resolveCustomTokens, buildChainScan, getScanLimit, MAX_CHAINS_PER_SCAN, ANONYMOUS_MAX_CHAINS_PER_SCAN, ...(enrichmentStep ? { enrichment: { enabled: true, step: enrichmentStep } } : {}) });
await adminPlugin(app, { prisma, checkRedis, circuitBreakers, isAdminAuthorized, recordOpsEvent, CORE_VERSION });
await walletPlugin(app, { prisma, validateCustomToken });
// Un seul lecteur Kraken (route du classeur) : un seul appelant de la cle.
const krakenReader = createDefaultKrakenReader(prisma);
await cexPlugin(app, { prisma, sharedCache });
await chainsPlugin(app, { circuitBreakers, cache: sharedCache });
await metricsPlugin(app, { getCircuitBreaker, isAdminAuthorized, cacheBackend });
await analyticsPlugin(app, { store: createPrismaAnalyticsStore(prisma), isAdminAuthorized });
await sharePlugin(app);

// Gsheet bridge (/api/gsheet/*), gated by GSHEET_API_TOKEN so envs without the
// token keep their existing route set untouched. 24/11/2026: the uncalled
// /api/gsheet/cache/get route (any key of the shared auth cache) is removed.
const gsheetApiToken = apiConfig.integrations.gsheetApiToken;
if (gsheetApiToken) {
  // v0.3.x: WCT Stake dynamic [Lock] → [Flex] determination via lockUntil query.
  // Inject the production fetcher (from @wcore/core) into the gsheet plugin.
  try {
    const core = await import("@wcore/core");
    if (typeof core.getWCTStakeLockStatus === "function") {
      const { injectWCTStakeLockStatusFetcher } = await import("./plugins/gsheet.js");
      injectWCTStakeLockStatusFetcher(async (userAddress, rpcLike, endpoint) => {
        try {
          return await core.getWCTStakeLockStatus(rpcLike, endpoint, userAddress);
        } catch {
          return "flex" as const;
        }
      });
    }
  } catch {
    // @wcore/core not importable in this context (tests, etc.) — fall back to
    // registry-based static [Lock] determination.
  }
  const ntfyTopic = apiConfig.integrations.ntfyTopic;
  await gsheetPlugin(app, {
    token: gsheetApiToken,
    notify: ntfyTopic
      ? { topic: ntfyTopic, admit: createPrismaNotifyAdmission(prisma, apiConfig.integrations.ntfyDailyCap), ackBaseUrl: apiConfig.integrations.ntfyAckBaseUrl }
      : undefined,
    ack: ntfyTopic ? { topic: ntfyTopic, store: createPrismaAckStore(prisma) } : undefined,
    cache: sharedCache,
    cacheWriter: {
      set: async (key: string, value: unknown, ttlMs: number) => {
        await sharedCache.set(key, value, ttlMs);
      },
      get: async (key: string) => {
        return await sharedCache.get<unknown>(key);
      },
    },
    krakenBalancesProvider: ({ nonceFloor }) => readGsheetKrakenBalances(prisma, krakenReader, apiConfig.integrations.gsheetOwnerAddress, nonceFloor),
    stockPortfolioProvider: async ({ fresh }) => {
      const ownerAddress = apiConfig.integrations.gsheetOwnerAddress;
      if (!ownerAddress) throw new Error("GSHEET_OWNER_ADDRESS is not configured");
      const user = await prisma.user.findFirst({
        where: { address: { equals: ownerAddress, mode: "insensitive" } },
        select: {
          id: true,
          address: true,
          cexAccounts: {
            where: { provider: "bitpanda" },
            orderBy: { createdAt: "asc" },
            include: { holdings: { where: { bucket: "stocks" }, orderBy: { symbol: "asc" } } },
          },
        },
      });
      const account = user?.cexAccounts[0];
      if (!user || !account) throw new Error("Configured GSheet owner has no Bitpanda account");
      const service = new CanonicalStockService({ cache: sharedCache });
      const holdings = account.holdings.map((holding) => ({
        symbol: holding.symbol,
        balance: holding.balance,
        updatedAt: holding.updatedAt,
      }));
      const top = await service.getTopMarketCapSnapshot(5_000, { fresh });
      const heldPrices = {} as Awaited<ReturnType<CanonicalStockService["getPricesForBitpandaSymbols"]>>;
      for (let index = 0; index < holdings.length; index += 50) {
        Object.assign(heldPrices, await service.getPricesForBitpandaSymbols(holdings.slice(index, index + 50).map((holding) => holding.symbol)));
      }
      return buildGsheetStockPortfolioSnapshot({
        generatedAt: new Date().toISOString(),
        ownerAddress: user.address.toLowerCase(),
        rankedRows: top.rows,
        holdings,
        holdingsStale: account.lastSyncStatus === "error",
        heldPrices,
      });
    },
    cryptoPortfolioProvider: async ({ fresh }) => {
      const service = new CanonicalCryptoService({ cache: sharedCache });
      const snapshot = await service.getListingSnapshot(5_000, { fresh });
      return {
        ok: true,
        generatedAt: snapshot.generatedAt,
        rows: snapshot.rows.map((row) => ({
          canonicalSymbol: row.symbol,
          rank: row.rank,
          name: row.name,
          priceEur: row.priceEur,
          marketCapEur: row.marketCapEur,
        })),
        stats: {
          ranked: snapshot.rows.length,
          unpriced: 0,
        },
      };
    },
    scamEnrichment: {
      loader: createScamEnrichmentLoader({
        prisma,
        warn: (msg) => app.log.warn(`[scam-enrichment] ${msg}`),
        bytecodeFetcher: createRpcBytecodeFetcher((chainId) => {
          const chain = chainList.find((c) => Number(c.CHAIN?.CHAIN_ID ?? 0) === chainId);
          return Array.isArray(chain?.RPC?.ENDPOINTS) ? chain.RPC.ENDPOINTS : [];
        }),
      }),
      logDecision: createScamDecisionLogger(prisma),
    },
  });

  // "Trade fait" button of the private page (Apps Script): two narrow routes with their own dedicated token. Always registered,
  // but OFF unless TRADE_ACK_PAGE_ENABLED is true and TRADE_ACK_PAGE_TOKEN is set (read on every request: disabled = plain 404).
  if (ntfyTopic) {
    await app.register(tradeAckPagePlugin, {
      store: createPrismaPageAckStore(prisma, ntfyTopic),
      counters: pageCountersFor(cacheBackend, sharedCache),
    });
  }

  // --- Public CMC pages (no auth) ---

  // Logos du classement servis depuis ce domaine (market-cap/logo.ts). La route ne reconstruit jamais le classement :
  // son index est alimente par les deux endpoints ci-dessous et par un prechauffage periodique.
  const logos = registerLogoRoutes(app, {
    loadRows: async (kind) => {
      if (kind === "crypto") {
        const snapshot = await new CanonicalCryptoService({ cache: sharedCache }).getListingSnapshot(5_000, { fresh: false });
        return snapshot.rows.map(toCryptoMarketCapRow);
      }
      const snapshot = await new CanonicalStockService({ cache: sharedCache }).getTopMarketCapSnapshot(5_000, { fresh: false });
      return snapshot.rows.map(toStockMarketCapRow);
    },
  });

  app.get("/api/cmc/crypto", async (req, reply) => {
    const fresh = await allowForcedRefresh(sharedCache, "crypto", String((req.query as Record<string, unknown>)?.fresh || "") === "true");
    try {
      const service = new CanonicalCryptoService({ cache: sharedCache });
      const snapshot = await service.getListingSnapshot(5_000, { fresh });
      const rows = snapshot.rows.map(toCryptoMarketCapRow);
      logos.feed("crypto", rows);
      return {
        ok: true,
        generatedAt: snapshot.generatedAt,
        stale: snapshot.stale,
        rows,
      };
    } catch (e) {
      app.log.warn({ err: e instanceof Error ? e.message : String(e) }, "cmc crypto failed");
      return reply.code(503).send({ error: "cmc_crypto_unavailable" });
    }
  });

  app.get("/api/cmc/stocks", async (req, reply) => {
    const fresh = await allowForcedRefresh(sharedCache, "stock", String((req.query as Record<string, unknown>)?.fresh || "") === "true");
    try {
      const service = new CanonicalStockService({ cache: sharedCache });
      const snapshot = await service.getTopMarketCapSnapshot(5_000, { fresh });
      // Variations : celles du cours Yahoo quand le relais les fournit, sinon notre historique quotidien.
      const changes = await withHistoryChanges(sharedCache, "stock", {
        generatedAt: snapshot.generatedAt,
        // Un prix perime (dernier cours connu) n'est ni une cloture ni une base de variation.
        rows: snapshot.rows.map((r) => ({ symbol: r.canonicalTicker, priceEur: r.stale ? null : r.priceEur })),
      });
      logos.feed("stock", snapshot.rows.map(toStockMarketCapRow));
      return {
        ok: true,
        generatedAt: snapshot.generatedAt,
        stale: snapshot.stale,
        rows: snapshot.rows.map((r) => ({ ...toStockMarketCapRow(r), changes: rowChanges(r.stale, r.changes, changes.get(r.canonicalTicker)) })),
      };
    } catch (e) {
      app.log.warn({ err: e instanceof Error ? e.message : String(e) }, "cmc stocks failed");
      return reply.code(503).send({ error: "cmc_stocks_unavailable" });
    }
  });

}

// --- Re-exports for tests ---
export { app, prisma, sharedCache, validateChains, buildChainScan };

// --- Startup ---

// Warn at startup for EVM/SVM chains with <2 RPC endpoints. The consensus rule
// `votes*2 > total` cannot reach majority on a single endpoint, so a faulty RPC
// silently dictates results. CITREA is acknowledged in AGENTS.md; the others
// should grow a second public endpoint.
function warnSingleRpcChains(): void {
  const offenders: string[] = [];
  for (const chain of chainList) {
    if (chain.vm !== "EVM" && chain.vm !== "SVM" && chain.vm !== "TON") continue;
    const endpoints = chain.RPC?.ENDPOINTS ?? [];
    if (endpoints.length < 2) offenders.push(`${chain.key}(${endpoints.length})`);
  }
  if (offenders.length > 0) {
    app.log.warn(
      { count: offenders.length, chains: offenders },
      `[startup] ${offenders.length} EVM/SVM/TON chains have <2 RPC endpoints — consensus rule votes*2>total cannot reach majority`,
    );
  }
}

const isMainModule = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (!apiConfig.runtime.isTest && isMainModule) {
  try {
    warnSingleRpcChains();
    seedGmContracts(prisma).catch((e) => { console.error("seedGmContracts error:", (e).message || String(e)); });
    // Pre-load RealT registry into Redis at startup so scans can price RealT tokens
    // even if the RealT API blocks Railway IPs later.
    const realTSource = new RealTPriceSource(sharedCache);
    realTSource.getTokenPriceUsd({ key: "realt-dummy", chain: { key: "GNOSIS", vm: "EVM" } as any, contract: "0x0000000000000000000000000000000000000000", symbol: "" }).catch(() => { /* registry load failed, will retry on first RealT scan */ });
    await app.listen({ port: PORT, host: HOST });
    loadChainlist().catch((e) => { console.error("loadChainlist error:", (e).message || String(e)); });
    snapshotMetrics().catch((e) => { console.error("initial snapshotMetrics error:", (e).message || String(e)); });
    setInterval(() => snapshotMetrics().catch((e) => { console.error("snapshotMetrics interval error:", (e).message || String(e)); }), 300_000).unref();
    if (process.env.SENTINEL_ENABLED === "true") startSentinelScheduler(sentinelDeps, app.log);
    // Le cache d'endpoints dynamiques expire au bout de 6 h (DYNAMIC_TTL_MS,
    // rpc/endpoints.ts), mais warmDynamicRpcEndpoints n'etait appele qu'une
    // fois, au chargement du module gamification. Un process Railway vit
    // plusieurs jours: passe la 6e heure, getRpcEndpoints ne renvoyait donc
    // plus que les endpoints statiques, sans que rien ne le signale — les
    // endpoints decouverts par chainlist etaient perdus jusqu'au redeploiement.
    // On renouvelle avant expiration.
    setInterval(() => {
      try {
        warmDynamicRpcEndpoints(Object.keys(GM_FACTORIES));
      } catch (e) {
        console.error("warmDynamicRpcEndpoints interval error:", (e as Error).message || String(e));
      }
    }, RPC_WARM_INTERVAL_MS).unref();
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}
