import type { FastifyInstance } from "fastify";
import type { BridgeProviderId, BridgeProviderResult, BridgeQuoteRequest, BridgeToken } from "@wcore/shared";

import { createBudget, PROVIDER_LIMITS } from "../bridge/budget.js";
import { createCoverage, type RegistryChain } from "../bridge/coverage.js";
import type { ProviderAdapter } from "../bridge/types.js";
import { BridgeQuoteSchema, BridgeTokensQuerySchema } from "../schemas.js";

/**
 * Bridge, lot 1: chain coverage, token lists and read-only quotes from third parties.
 * No signature, no user address sent out, no WCORE fee, no key in any answer or log.
 */
export interface BridgePluginDeps {
  adapters: ProviderAdapter[];
  chains: () => RegistryChain[];
  lifiKeyed: boolean;
  now?: () => number;
  timeoutMs?: number;
  limits?: Partial<Record<BridgeProviderId, { limit: number; windowMs: number }>>;
  tokenLimit?: { limit: number; windowMs: number };
}

const QUOTE_TTL_MS = 30_000;
const TOKENS_TTL_MS = 3_600_000;
const TOKENS_RETRY_MS = 60_000;
const MAX_CACHED_QUOTES = 1_000;

export async function bridgePlugin(app: FastifyInstance, deps: BridgePluginDeps) {
  const now = deps.now ?? Date.now;
  const coverage = createCoverage({ chains: deps.chains, adapters: deps.adapters, now });
  const budgetOf = (limits: { limit: number; windowMs: number }) => createBudget(limits.limit, limits.windowMs, now);
  const visitors = budgetOf(deps.lifiKeyed ? PROVIDER_LIMITS.visitorQuotes : PROVIDER_LIMITS.visitorQuotesAnonymous);
  const providerBudgets = {
    lifi: budgetOf(deps.limits?.lifi ?? (deps.lifiKeyed ? PROVIDER_LIMITS.lifiKeyed : PROVIDER_LIMITS.lifiAnonymous)),
    relay: budgetOf(deps.limits?.relay ?? PROVIDER_LIMITS.relayKeyed),
  };
  const quotes = new Map<string, { until: number; result: BridgeProviderResult }>();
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
      tokens = await adapter.listTokens(chainId, AbortSignal.timeout(deps.timeoutMs ?? 10_000));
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
}
