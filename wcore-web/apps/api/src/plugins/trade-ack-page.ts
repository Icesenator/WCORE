// "Trade fait" button of the PRIVATE page (Apps Script, server side). Two narrow routes with a dedicated, limited token:
//   GET  /api/ops/trade-ack/pending : the notifications the page may acknowledge now (category, occurrence, times only);
//   POST /api/ops/trade-ack/mark    : records the acknowledgement exactly like the ntfy button, for one {category, occurrence}.
// What this token can NEVER do: orders, balances, addresses, /api/gsheet/*, notifications, sessions. The effect of an
// acknowledgement is one refresh of the accounts by the workbook's watchdog, never an order.
//
// Security rules (proposal v5, reviewed):
// - Off by default: TRADE_ACK_PAGE_ENABLED must be true AND the current token set; both are read on EVERY request, so a
//   Railway variable change is effective on every instance (the service restarts). Disabled = a plain 404 (callNotFound).
// - Token header `x-trade-ack-token`, compared in constant time with the current and the next token (rotation without a cut);
//   an empty current token disables the routes even if the next one is set. The token is accepted ONLY on these two routes.
// - Authentication comes FIRST. Refused attempts (no token, wrong token, the workbook token) only count in their own small
//   per-IP failure bucket: they can never consume the business budget, and a valid request never looks at that bucket (the
//   Apps Script egress IPs are shared). The business budget (per minute and per hour, SHARED by both routes and both tokens,
//   not per IP) is consumed only after a successful authentication.
// - Counter store failure = fail closed: 503, nothing recorded.
// - Nothing secret is logged or stored: no token, no header; the body and the response carry only category/occurrence/times.
import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { pageMarkBodySchema, type PageAckStore } from "./gsheet-trade-ack.js";

export const TRADE_ACK_PAGE_PENDING_PATH = "/api/ops/trade-ack/pending";
export const TRADE_ACK_PAGE_MARK_PATH = "/api/ops/trade-ack/mark";

/** Business budget, shared by both routes and both token slots. Each accepted acknowledgement can trigger an account refresh. */
export const PAGE_BUDGET_PER_MINUTE = 10;
export const PAGE_BUDGET_PER_HOUR = 30;
/** Refused attempts per IP and 10 minutes before they answer 429 instead of 401 (valid requests never consult it). */
export const PAGE_FAILURES_PER_WINDOW = 20;
const FAILURE_WINDOW_SECONDS = 600;
const MIN_TOKEN_LENGTH = 32;

export interface PageCounters {
  /** Atomic increment with a TTL in seconds (the shared store of the other rate limits); absent = fail closed. */
  incr?: (key: string, ttlSeconds: number) => Promise<number>;
}

export interface TradeAckPageOptions {
  store: PageAckStore;
  counters: PageCounters;
  /** Read on every request (default: process.env). */
  env?: () => Record<string, string | undefined>;
}

/**
 * Counters for the page, from the shared cache of the server. ONLY a Redis backend is shared by every instance: after the startup
 * fallback to the in-memory cache (Redis unreachable) a budget would be per process and renewed at every restart, so the page
 * gets no counters at all and its routes answer 503 (fail closed) instead of metering on its own.
 */
export function pageCountersFor(backend: string, cache: { incr?: (key: string, ttlSeconds: number) => Promise<number> }): PageCounters {
  if (backend !== "redis" || typeof cache.incr !== "function") return {};
  return { incr: (key, ttl) => cache.incr!(key, ttl) };
}

/** Constant time on fixed-size digests: neither the content nor the LENGTH of the expected token shows in the timing. */
function safeEq(a: string, b: string): boolean {
  return timingSafeEqual(createHash("sha256").update(a, "utf8").digest(), createHash("sha256").update(b, "utf8").digest());
}

/** Switch and tokens as of NOW. `null` = routes disabled (404). */
export function readPageConfig(env: Record<string, string | undefined>): { current: string; next: string } | null {
  if (!/^(1|true)$/i.test((env.TRADE_ACK_PAGE_ENABLED ?? "").trim())) return null;
  const current = (env.TRADE_ACK_PAGE_TOKEN ?? "").trim();
  if (current.length < MIN_TOKEN_LENGTH) return null; // empty (or too short to be a real token) current = disabled, whatever the next one is
  const next = (env.TRADE_ACK_PAGE_TOKEN_NEXT ?? "").trim();
  return { current, next: next.length >= MIN_TOKEN_LENGTH ? next : "" };
}

type Gate = "ok" | "off" | "denied" | "limited" | "unavailable";

export async function tradeAckPagePlugin(app: FastifyInstance, opts: TradeAckPageOptions): Promise<void> {
  const readEnv = opts.env ?? (() => process.env);

  async function incr(key: string, ttl: number): Promise<number | null> {
    if (typeof opts.counters.incr !== "function") return null;
    try { return await opts.counters.incr(key, ttl); } catch { return null; }
  }

  /** Switch, authentication, then business budget, in that order. */
  async function gate(req: FastifyRequest): Promise<Gate> {
    const config = readPageConfig(readEnv());
    if (!config) return "off"; // before anything is consumed
    const header = req.headers["x-trade-ack-token"];
    const valid = typeof header === "string" && header.length >= MIN_TOKEN_LENGTH
      && (safeEq(header, config.current) || (config.next !== "" && safeEq(header, config.next)));
    if (!valid) {
      const failures = await incr(`trade_ack_page:fail:${req.ip}`, FAILURE_WINDOW_SECONDS);
      if (failures === null) return "unavailable";
      return failures > PAGE_FAILURES_PER_WINDOW ? "limited" : "denied";
    }
    const perMinute = await incr("trade_ack_page:budget:min", 60);
    if (perMinute === null) return "unavailable";
    if (perMinute > PAGE_BUDGET_PER_MINUTE) return "limited";
    const perHour = await incr("trade_ack_page:budget:hour", 3600);
    if (perHour === null) return "unavailable";
    return perHour > PAGE_BUDGET_PER_HOUR ? "limited" : "ok";
  }

  /** Answers for a refused gate; `null` = go on. */
  function refuse(g: Gate, reply: FastifyReply): FastifyReply | null {
    if (g === "ok") return null;
    if (g === "off") { reply.callNotFound(); return reply; }
    if (g === "denied") return reply.code(401).send({ ok: false, error: "unauthorized" });
    if (g === "limited") return reply.code(429).send({ ok: false, error: "rate_limited" });
    return reply.code(503).send({ ok: false, error: "unavailable" });
  }

  app.get(TRADE_ACK_PAGE_PENDING_PATH, async (req, reply) => {
    const refused = refuse(await gate(req), reply);
    if (refused) return refused;
    const pending = await opts.store.pending();
    if (!pending) return reply.code(503).send({ ok: false, error: "unavailable" });
    return reply.code(200).send({ ok: true, pending });
  });

  app.post(TRADE_ACK_PAGE_MARK_PATH, async (req, reply) => {
    const refused = refuse(await gate(req), reply);
    if (refused) return refused;
    const parsed = pageMarkBodySchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ ok: false, error: "invalid_request" });
    const result = await opts.store.mark(parsed.data.category, parsed.data.occurrence);
    if (result === "recorded") return reply.code(200).send({ ok: true });
    if (result === "duplicate") return reply.code(200).send({ ok: true, duplicate: true });
    if (result === "refused") return reply.code(404).send({ ok: false, error: "not_pending" });
    return reply.code(503).send({ ok: false, error: "unavailable" });
  });
}
