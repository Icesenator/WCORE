import { getKnownTokensForChain } from "@wcore/core";
import type { FastifyInstance } from "fastify";
import {
  checkPrepared,
  GUARD_MESSAGES,
  type BridgeProviderId,
  type BridgeProviderResult,
  type BridgeQuoteRequest,
  type BridgeStatusResponse,
  type BridgeToken,
} from "@wcore/shared";

import { createBudget, PROVIDER_LIMITS } from "../bridge/budget.js";
import { rankBridgeTokens } from "../bridge/tokens.js";
import { createCoverage, type RegistryChain } from "../bridge/coverage.js";
import type { BridgeFeeConfig } from "../bridge/fees.js";
import type { ProviderAdapter } from "../bridge/types.js";
import { BridgePrepareSchema, BridgeQuoteSchema, BridgeStatusQuerySchema, BridgeTokensQuerySchema } from "../schemas.js";

/**
 * Bridge. Lot 1: chain coverage, token lists and read-only quotes from third parties; no user address sent out.
 * Lot 2 (behind `executionEnabled`, OFF by default and the kill switch): executable quotes for one wallet
 * (`/prepare`) and transaction status (`/status`). The browser, not this server, decides whether anything is signed.
 * No key in any answer or log.
 */
export interface BridgePluginDeps {
  adapters: ProviderAdapter[];
  chains: () => RegistryChain[];
  lifiKeyed: boolean;
  now?: () => number;
  timeoutMs?: number;
  limits?: Partial<Record<BridgeProviderId, { limit: number; windowMs: number }>>;
  tokenLimit?: { limit: number; windowMs: number };
  /** Lot 2 switch. Anything but true: `/prepare` answers 404 before any provider is asked. */
  executionEnabled?: boolean;
  /** WCORE fees (all off by default, see bridge/fees.ts). */
  fees?: BridgeFeeConfig;
  /** Per-visitor ceilings of the lot 2 endpoints. */
  prepareLimit?: { limit: number; windowMs: number };
  statusLimit?: { limit: number; windowMs: number };
}

const QUOTE_TTL_MS = 30_000;
const TOKENS_TTL_MS = 3_600_000;
const TOKENS_RETRY_MS = 60_000;
const MAX_CACHED_QUOTES = 1_000;
const STATUS_TTL_MS = 5_000;
const MAX_CACHED_STATUS = 1_000;
const PREPARE_LIMIT = { limit: 10, windowMs: 60_000 };
const STATUS_LIMIT = { limit: 60, windowMs: 60_000 };

export async function bridgePlugin(app: FastifyInstance, deps: BridgePluginDeps) {
  const now = deps.now ?? Date.now;
  const coverage = createCoverage({ chains: deps.chains, adapters: deps.adapters, now });
  const budgetOf = (limits: { limit: number; windowMs: number }) => createBudget(limits.limit, limits.windowMs, now);
  const visitors = budgetOf(deps.lifiKeyed ? PROVIDER_LIMITS.visitorQuotes : PROVIDER_LIMITS.visitorQuotesAnonymous);
  const limits = {
    lifi: deps.limits?.lifi ?? (deps.lifiKeyed ? PROVIDER_LIMITS.lifiKeyed : PROVIDER_LIMITS.lifiAnonymous),
    relay: deps.limits?.relay ?? PROVIDER_LIMITS.relayKeyed,
  };
  const providerBudgets = { lifi: budgetOf(limits.lifi), relay: budgetOf(limits.relay) };
  // Anyone can ask for a status: at most a third of the provider budget, the rest stays for quotes and transfers.
  const thirdOf = (limits: { limit: number; windowMs: number }) => budgetOf({ ...limits, limit: Math.floor(limits.limit / 3) });
  const statusBudgets = { lifi: thirdOf(limits.lifi), relay: thirdOf(limits.relay) };
  const quotes = new Map<string, { until: number; result: BridgeProviderResult }>();
  const prepareVisitors = budgetOf(deps.prepareLimit ?? PREPARE_LIMIT);
  const statusVisitors = budgetOf(deps.statusLimit ?? STATUS_LIMIT);
  const statuses = new Map<string, { until: number; result: BridgeStatusResponse }>();
  // One entry per chain: the list, or null while a failure is remembered.
  const tokenLists = new Map<number, { until: number; tokens: BridgeToken[] | null }>();
  const tokenCalls = new Map<number, Promise<BridgeToken[] | null>>();
  const tokenBudgets = {
    lifi: budgetOf(deps.tokenLimit ?? PROVIDER_LIMITS.tokenLists),
    relay: budgetOf(deps.tokenLimit ?? PROVIDER_LIMITS.tokenLists),
  };

  async function loadTokens(adapter: ProviderAdapter, chainId: number): Promise<BridgeToken[] | null> {
    // A spent budget is not remembered: nothing was asked.
    if (!tokenBudgets[adapter.id].tryTake()) return null;
    let tokens: BridgeToken[] | null = null;
    try {
      const listed = await adapter.listTokens(chainId, AbortSignal.timeout(deps.timeoutMs ?? 10_000));
      const key = deps.chains().find((c) => c.chainId === chainId)?.key;
      const known = key ? await getKnownTokensForChain(key) : [];
      tokens = rankBridgeTokens(listed, new Set(known.map((t) => t.contract.toLowerCase())));
    } catch {
      // The error is dropped on purpose: it may carry request headers.
    }
    tokenLists.set(chainId, { until: now() + (tokens ? TOKENS_TTL_MS : TOKENS_RETRY_MS), tokens });
    return tokens;
  }

  const lists = (chain: { lifi: boolean; relaySlug: string | null }, provider: BridgeProviderId) =>
    provider === "lifi" ? chain.lifi : chain.relaySlug !== null;

  async function ask(adapter: ProviderAdapter, req: BridgeQuoteRequest, supported: boolean): Promise<BridgeProviderResult> {
    const without = (status: BridgeProviderResult["status"]): BridgeProviderResult => ({ provider: adapter.id, status, routes: [] });
    if (!adapter.enabled) return without("disabled");
    if (!supported) return without("unsupported");
    const key = [adapter.id, req.fromChainId, req.toChainId, req.fromToken.toLowerCase(), req.toToken.toLowerCase(), req.amountRaw].join("|");
    const cached = quotes.get(key);
    if (cached && cached.until > now()) return cached.result;
    if (!providerBudgets[adapter.id].tryTake()) return without("quota");
    let result: BridgeProviderResult;
    try {
      result = await adapter.quote(req, AbortSignal.timeout(deps.timeoutMs ?? 10_000));
    } catch {
      return without("unavailable");
    }
    // Only answers are kept: a failure may be over on the next try.
    if (result.status === "ok" || result.status === "no_route") {
      if (quotes.size >= MAX_CACHED_QUOTES) for (const [k, v] of quotes) if (v.until <= now() || quotes.size >= MAX_CACHED_QUOTES) quotes.delete(k);
      quotes.set(key, { until: now() + QUOTE_TTL_MS, result });
    }
    return result;
  }

  app.get("/api/bridge/chains", async (_req, reply) => {
    const answer = await coverage.get();
    reply.header("Cache-Control", answer.stale.length ? "no-store" : "public, max-age=300");
    return answer;
  });

  app.get("/api/bridge/tokens", async (req, reply) => {
    const parsed = BridgeTokensQuerySchema.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request" });
    const { chainId } = parsed.data;
    const { chains, stale } = await coverage.get();
    const chain = chains.find((c) => c.chainId === chainId);
    if (!chain) return reply.code(400).send({ error: "unsupported_chain" });
    const failed = () => reply.code(502).send({ error: "tokens_unavailable" });
    const cached = tokenLists.get(chainId);
    if (cached && cached.until > now()) return cached.tokens ? { tokens: cached.tokens } : failed();
    const adapter = deps.adapters.find((a) => lists(chain, a.id));
    if (!adapter) return stale.length ? failed() : { tokens: [] };
    let call = tokenCalls.get(chainId);
    if (!call) {
      call = loadTokens(adapter, chainId).finally(() => tokenCalls.delete(chainId));
      tokenCalls.set(chainId, call);
    }
    const tokens = await call;
    return tokens ? { tokens } : failed();
  });

  app.post("/api/bridge/quotes", async (req, reply) => {
    const parsed = BridgeQuoteSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request" });
    const request = parsed.data;
    const { chains, stale } = await coverage.get();
    const from = chains.find((c) => c.chainId === request.fromChainId);
    const to = chains.find((c) => c.chainId === request.toChainId);
    if (!from || !to) return reply.code(400).send({ error: "unsupported_chain" });
    if (!visitors.tryTake(req.ip)) return reply.code(429).send({ error: "rate_limited" });
    const results = await Promise.all(
      // A stale list cannot prove a chain is missing: ask the provider.
      deps.adapters.map((a) => ask(a, request, stale.includes(a.id) || (lists(from, a.id) && lists(to, a.id)))),
    );
    return { results };
  });

  // ---- Lot 2 -----------------------------------------------------------------------------------------------

  /** The web reads the switch here (never from a build-time variable), so the kill switch needs no deployment of the site. */
  app.get("/api/bridge/config", async (_req, reply) => {
    reply.header("Cache-Control", "no-store");
    return { executionEnabled: deps.executionEnabled === true };
  });

  app.post("/api/bridge/prepare", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    // Before anything is read or sent: with the switch off this route does not exist for the public.
    if (deps.executionEnabled !== true) return reply.code(404).send({ error: "execution_disabled" });
    const parsed = BridgePrepareSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request" });
    const { provider, user, tool, ...request } = parsed.data;
    const adapter = deps.adapters.find((a) => a.id === provider);
    const { chains, stale } = await coverage.get();
    const from = chains.find((c) => c.chainId === request.fromChainId);
    const to = chains.find((c) => c.chainId === request.toChainId);
    if (!adapter || !from || !to) return reply.code(400).send({ error: "unsupported_chain" });
    if (!stale.includes(provider) && !(lists(from, provider) && lists(to, provider))) return { status: "unsupported" };
    if (!adapter.enabled) return { status: "disabled" };
    // LI.FI is served as outbound links only: its calls cannot be tied to what the user chose. Nothing is asked of it.
    if (provider === "lifi") return { status: "unsupported" };
    if (!prepareVisitors.tryTake(req.ip)) return reply.code(429).send({ error: "rate_limited" });
    if (!providerBudgets[provider].tryTake()) return { status: "quota" };
    const fee = deps.fees?.relay;
    const outcome = await adapter.prepare(
      { ...request, user, tool, fee: fee ?? null },
      AbortSignal.timeout(deps.timeoutMs ?? 10_000),
    );
    if (outcome.status !== "ok") return { status: outcome.status };
    // The same pure check the browser runs before signing, so a hostile or odd answer never leaves the server.
    const checked = checkPrepared(outcome.prepared, {
      walletAddress: user,
      walletChainId: null,
      executableChainIds: new Set([request.fromChainId]),
      request,
    });
    if (!checked.ok) return { status: "refused", reasons: checked.reasons.map((code) => ({ code, message: GUARD_MESSAGES[code] ?? code })) };
    return { status: "ok", prepared: outcome.prepared };
  });

  app.get("/api/bridge/status", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const parsed = BridgeStatusQuerySchema.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request" });
    const query = parsed.data;
    const adapter = deps.adapters.find((a) => a.id === query.provider);
    if (!adapter || !adapter.enabled) return { state: "unknown", destTxHash: null } satisfies BridgeStatusResponse;
    if (!statusVisitors.tryTake(req.ip)) return reply.code(429).send({ error: "rate_limited" });
    const key = [query.provider, query.fromChainId, query.toChainId, query.txHash?.toLowerCase() ?? "", query.requestId?.toLowerCase() ?? ""].join("|");
    const cached = statuses.get(key);
    if (cached && cached.until > now()) return cached.result;
    if (!statusBudgets[query.provider].tryTake() || !providerBudgets[query.provider].tryTake()) return { state: "unknown", destTxHash: null } satisfies BridgeStatusResponse;
    const result = await adapter.status(query, AbortSignal.timeout(deps.timeoutMs ?? 10_000));
    if (statuses.size >= MAX_CACHED_STATUS) for (const [k, v] of statuses) if (v.until <= now() || statuses.size >= MAX_CACHED_STATUS) statuses.delete(k);
    statuses.set(key, { until: now() + STATUS_TTL_MS, result });
    return result;
  });
}
