// "Trade fait" button of the rebalancing notification (ntfy). The phone cannot write into the
// workbook, so the button only records an acknowledgement here; the workbook picks it up on its
// next watchdog pass (every 10 min) and runs the same refresh as ticking the manual cell.
//
// - The button URL carries an HMAC of (category, occurrence) keyed by the ntfy topic (server
//   secret), so it is valid for that one notification only and forges nothing else. Whoever can
//   read the topic can click it once: the only effect is one CEX refresh, never data or money.
// - One acknowledgement per occurrence (second click = "already taken into account"); it expires
//   after 12 h; the workbook takes it at most once (a lost take is a lost refresh, never two,
//   because a second refresh could lock the Kraken key).
// - Rows live in ops_events (type "trade_ack"), under a PostgreSQL advisory lock. No amount, no
//   symbol, no topic is stored or logged.
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { PrismaClient } from "@wcore/db";

const ACK_LOCK_KEY = 74_210_612;
export const ACK_MAX_AGE_MS = 12 * 60 * 60 * 1000;
/** An acknowledgement not taken within 2 h of the tap is dropped: the workbook polls every 10 min, an older refresh request is moot. */
export const ACK_TAKE_MAX_AGE_MS = 2 * 60 * 60 * 1000;
/** The notification table keeps rows for 2 days; an acknowledgement link lives 12 h, so a day is ample. */
const NOTIFY_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const RETENTION_MS = 2 * 24 * 60 * 60 * 1000;

export type AckCategory = "crypto" | "action";

export const ackQuerySchema = z.object({
  c: z.enum(["crypto", "action"]),
  o: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  e: z.string().regex(/^[0-9]{9,12}$/),
  t: z.string().regex(/^[0-9a-f]{32}$/),
}).strict();

/** Token of one notification: HMAC(topic, "ack|category|occurrence|expiry"), expiry in epoch seconds. */
export function ackToken(topic: string, category: AckCategory, occurrence: string, expiry: number): string {
  return createHmac("sha256", topic).update("ack|" + category + "|" + occurrence + "|" + String(expiry)).digest("hex").slice(0, 32);
}

/** Same key as notifyKey() of gsheet-notify.ts for a rebalancing event (kept equal by a test). */
export function rebalanceNotifyKey(topic: string, category: AckCategory, occurrence: string): string {
  return createHmac("sha256", topic).update("rebalance|" + category + "|" + occurrence).digest("hex").slice(0, 32);
}

/** Storage key of an acknowledgement (never the token itself). */
export function ackKey(topic: string, category: AckCategory, occurrence: string): string {
  return createHmac("sha256", topic).update("ackrow|" + category + "|" + occurrence).digest("hex").slice(0, 32);
}

/** Expiry (epoch seconds) of the link of a notification sent at `now`. */
export function ackExpiry(now: number): number {
  return Math.floor((now + ACK_MAX_AGE_MS) / 1000);
}

/** ntfy "Actions" header value: one HTTP button, notification cleared after the tap. */
export function buildAckActionHeader(
  baseUrl: string, topic: string, category: AckCategory, occurrence: string, now: number = Date.now(), expiryOverride?: number,
): string {
  const u = new URL("/api/trade-ack", baseUrl);
  const expiry = expiryOverride ?? ackExpiry(now);
  u.searchParams.set("c", category);
  u.searchParams.set("o", occurrence);
  u.searchParams.set("e", String(expiry));
  u.searchParams.set("t", ackToken(topic, category, occurrence, expiry));
  return "http, Trade fait, " + u.toString() + ", method=POST, clear=true";
}

/**
 * URL as it may appear in logs: the query of the tap URL (token, occurrence) is never logged.
 * Judged on everything before the first "?", whatever its form (absolute URL, backslashes, encoded
 * or double-encoded characters, dot segments): broad on purpose, a false positive only costs a log field.
 */
export function maskAckUrl(url: unknown): string {
  const full = String(url ?? "");
  const decodeAll = (text: string): string | null => {
    let out = text;
    for (let i = 0; i < 4; i++) {
      try { out = decodeURIComponent(out); } catch { return null; }
    }
    return out;
  };
  const decodedFull = decodeAll(full);
  // Fail closed: a URL that decodes (up to 4 passes) to something naming the route, or cannot be decoded
  // at all, is never logged beyond its visible prefix, whatever the encoding of its separators.
  // Also suspicious: anything still encoded after the passes, or a control, format or non-ASCII
  // character (a null byte, tab or soft hyphen could split the route name).
  const routeHit = decodedFull === null || /trade-ack|bridge\/status|public\/scans/i.test(decodedFull)
    || decodedFull.includes("%") || /[^\x21-\x7e]/.test(decodedFull);
  // The query starts at the first "?" or at an encoded one (%3F, %253F): when in doubt the cut is earlier.
  // A URL naming the route (or /api/bridge/status, whose query holds a wallet address and transaction references) is never logged at all: nothing of it (prefix included) can carry the token.
  if (routeHit) return "[masked]";
  const q = full.search(/\?|%3f|%253f/i);
  if (q < 0) return full;
  const before = full.slice(0, q);
  const decodedBefore = decodeAll(before);
  if (decodedBefore === null || /%2f|%5c|%25|\/\.{1,2}(\/|$)|\\/i.test(before)) return before + "?[masked]";
  return full;
}

export interface AckEntry {
  category: AckCategory;
  /** Occurrence id of the notification (empty for an acknowledgement stored before it was kept). */
  occurrence: string;
}

export interface AckStore {
  /**
   * "recorded" = new, "duplicate" = already acknowledged, "unknown" = no sent notification matches
   * (notifyKey), "unavailable" = storage error. The occurrence is kept so the workbook can tell which
   * notification (and therefore which proposed lines) the acknowledgement answers.
   */
  record: (key: string, category: AckCategory, notifyKey: string, occurrence: string) => Promise<"recorded" | "duplicate" | "unknown" | "unavailable">;
  /** Atomically marks every fresh, not-yet-taken acknowledgement as taken; returns them. */
  take: () => Promise<AckEntry[] | null>;
}

export interface AckDeps {
  topic: string;
  store: AckStore;
}

export type AckResult =
  | { status: 200; body: { ok: true; duplicate?: boolean } }
  | { status: 400 | 403 | 503; body: { ok: false; error: string } };

function safeHexEq(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

export async function handleTradeAck(query: unknown, deps: AckDeps, now: number = Date.now()): Promise<AckResult> {
  const parsed = ackQuerySchema.safeParse(query);
  if (!parsed.success) return { status: 400, body: { ok: false, error: "invalid_request" } };
  const { c, o, t } = parsed.data;
  const expiry = Number(parsed.data.e);
  if (!safeHexEq(t, ackToken(deps.topic, c, o, expiry))) return { status: 403, body: { ok: false, error: "forbidden" } };
  // The expiry is signed, so it cannot be moved; it is checked before anything is recorded. A link
  // is therefore dead for good once expired, even after its stored acknowledgement was purged.
  const nowS = Math.floor(now / 1000);
  if (nowS > expiry || expiry > nowS + Math.ceil(ACK_MAX_AGE_MS / 1000) + 60) return { status: 403, body: { ok: false, error: "forbidden" } }; // same answer as a wrong token: no validity oracle
  const r = await deps.store.record(ackKey(deps.topic, c, o), c, rebalanceNotifyKey(deps.topic, c, o), o);
  // A token only proves knowledge of the topic; the acknowledgement must also match a notification
  // this API really sent (so a forged token cannot trigger exchange refreshes at will).
  if (r === "unknown") return { status: 403, body: { ok: false, error: "forbidden" } };
  if (r === "unavailable") return { status: 503, body: { ok: false, error: "unavailable" } };
  return { status: 200, body: r === "duplicate" ? { ok: true, duplicate: true } : { ok: true } };
}

export async function handleTradeAckTake(store: AckStore): Promise<
  { status: 200; body: { ok: true; categories: AckCategory[]; acks: AckEntry[] } } | { status: 503; body: { ok: false; error: string } }
> {
  const acks = await store.take();
  if (!acks) return { status: 503, body: { ok: false, error: "unavailable" } };
  // `categories` (one per category) stays for workbooks published before `acks` existed. Several acknowledgements
  // of one category are all listed in `acks`; the workbook refreshes each proposed line or batch only once.
  return { status: 200, body: { ok: true, categories: [...new Set(acks.map((a) => a.category))], acks } };
}

type AckRow = { h?: unknown; c?: unknown; taken?: unknown; o?: unknown; src?: unknown };

/** Origin of an acknowledgement made from the private page. A row without `src` (or written by the ntfy button) is "ntfy". */
const PAGE_SRC = "page";

// --- Private page ("Trade fait" button of the Apps Script page) -----------------------------------------------------
// Two narrow routes (GET pending, POST mark) share ONE decision function with the lock-protected store below.

/** State of one notification, from its original link expiry and its acknowledgement row (if any). */
export type TradeAckState =
  /** Unknown, incomplete (no expiry kept) or past its original 12 h expiry: never listed, mark refused. */
  | { kind: "refused" }
  /** Listed in `pending`; mark records it (`revive`: an expired, never taken acknowledgement is revived, like the ntfy button). */
  | { kind: "pending"; revive: boolean }
  /** Not listed; mark is a no-op `duplicate`. */
  | { kind: "duplicate"; why: "taken" | "fresh" };

export interface AckSnapshot {
  /** Creation time (ms) of the acknowledgement row, i.e. of its last creation or revival. */
  createdAtMs: number;
  taken: boolean;
}

/**
 * THE single truth table, used by `pending` AND `mark`, so both decide identically to the second.
 * Order: (1) no usable expiry, or the ORIGINAL link expiry (epoch seconds, `e`) is past: refused, even if already taken;
 * (2) acknowledgement taken: duplicate; (3) acknowledgement fresh (age <= 2 h, what `take` still considers takeable): duplicate;
 * (4) acknowledgement older than 2 h and never taken: pending, revive (unchanged ntfy behaviour); (5) none: pending.
 * The comparisons mirror the store: link expiry in whole seconds (`nowS > e` is expired), take window inclusive (`age <= 2 h`).
 */
export function tradeAckState(input: { expiry: unknown; now: number; ack?: AckSnapshot | undefined }): TradeAckState {
  const e = input.expiry;
  if (typeof e !== "number" || !Number.isFinite(e) || e <= 0) return { kind: "refused" };
  if (Math.floor(input.now / 1000) > e) return { kind: "refused" };
  if (!input.ack) return { kind: "pending", revive: false };
  if (input.ack.taken) return { kind: "duplicate", why: "taken" };
  if (input.now - input.ack.createdAtMs <= ACK_TAKE_MAX_AGE_MS) return { kind: "duplicate", why: "fresh" };
  return { kind: "pending", revive: true };
}

export interface PendingAck {
  category: AckCategory;
  occurrence: string;
  notifiedAt: string;
  expiresAt: string;
}

export type PageMarkResult = "recorded" | "duplicate" | "refused" | "unavailable";

/** Storage seen by the private page routes. Separate from AckStore (button and workbook) so existing fakes are untouched. */
export interface PageAckStore {
  /** Notifications the page may acknowledge now; null = storage error. */
  pending: () => Promise<PendingAck[] | null>;
  mark: (category: AckCategory, occurrence: string) => Promise<PageMarkResult>;
  /**
   * Rollback helper (step 3 of the rollback, no route): deletes the acknowledgements made from the page that were NOT taken,
   * under the common lock. Never touches a row taken, or revived by the ntfy button (its `src` is gone). Returns the count, null on error.
   */
  purgeUntakenPageAcks: () => Promise<number | null>;
}

export const pageMarkBodySchema = z.object({
  category: z.enum(["crypto", "action"]),
  occurrence: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
}).strict();

type NotifyRow = { h?: unknown; s?: unknown; c?: unknown; o?: unknown; e?: unknown };

/** A "sent" notification row that kept its category, occurrence and link expiry (older rows do not: they are ignored). */
function readSentNotification(data: unknown): { category: AckCategory; occurrence: string; expiry: number } | null {
  const d = data as NotifyRow | null;
  if (!d || d.s !== "sent") return null;
  if (d.c !== "crypto" && d.c !== "action") return null;
  if (typeof d.o !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(d.o)) return null;
  if (typeof d.e !== "number" || !Number.isFinite(d.e) || d.e <= 0) return null;
  return { category: d.c, occurrence: d.o, expiry: d.e };
}

export function createPrismaPageAckStore(prisma: PrismaClient, topic: string, now: () => number = Date.now): PageAckStore {
  return {
    pending: async () => {
      try {
        const t = now();
        const notifications = await prisma.opsEvent.findMany({
          where: { type: "ntfy_notify", createdAt: { gte: new Date(t - NOTIFY_LOOKBACK_MS) } },
          select: { data: true, createdAt: true },
          orderBy: { createdAt: "desc" },
          take: 200,
        });
        const acks = await prisma.opsEvent.findMany({
          where: { type: "trade_ack", createdAt: { gte: new Date(t - RETENTION_MS) } },
          select: { data: true, createdAt: true },
        });
        const byKey = new Map<string, AckSnapshot>();
        for (const a of acks) {
          const d = a.data as AckRow | null;
          if (d && typeof d.h === "string") byKey.set(d.h, { createdAtMs: a.createdAt.getTime(), taken: d.taken === true });
        }
        const out: PendingAck[] = [];
        const listed = new Set<string>(); // one entry per couple, whatever the number of stored notification rows
        for (const n of notifications) {
          const s = readSentNotification(n.data);
          if (!s) continue;
          const couple = ackKey(topic, s.category, s.occurrence);
          if (listed.has(couple)) continue;
          listed.add(couple);
          const state = tradeAckState({ expiry: s.expiry, now: t, ack: byKey.get(ackKey(topic, s.category, s.occurrence)) });
          if (state.kind !== "pending") continue;
          out.push({ category: s.category, occurrence: s.occurrence, notifiedAt: n.createdAt.toISOString(), expiresAt: new Date(s.expiry * 1000).toISOString() });
        }
        return out;
      } catch {
        return null;
      }
    },
    mark: async (category, occurrence) => {
      try {
        return await prisma.$transaction(async (tx) => {
          // The SAME advisory lock, rows and keys as the ntfy button and the workbook's take: one acknowledgement, one take.
          await tx.$queryRawUnsafe("SELECT true AS locked FROM pg_advisory_xact_lock($1)", ACK_LOCK_KEY);
          const t = now();
          await tx.opsEvent.deleteMany({ where: { type: "trade_ack", createdAt: { lt: new Date(t - RETENTION_MS) } } });
          const sent = await tx.opsEvent.findFirst({
            where: {
              type: "ntfy_notify",
              createdAt: { gte: new Date(t - NOTIFY_LOOKBACK_MS) },
              AND: [{ data: { path: ["h"], equals: rebalanceNotifyKey(topic, category, occurrence) } }, { data: { path: ["s"], equals: "sent" } }],
            },
            select: { data: true },
          });
          const notification = sent ? readSentNotification(sent.data) : null;
          // The couple {category, occurrence} is rechecked against what the notification kept: never a mix of two rows.
          if (!notification || notification.category !== category || notification.occurrence !== occurrence) return "refused" as const;
          const key = ackKey(topic, category, occurrence);
          const same = await tx.opsEvent.findFirst({
            where: { type: "trade_ack", createdAt: { gte: new Date(t - RETENTION_MS) }, data: { path: ["h"], equals: key } },
            select: { id: true, data: true, createdAt: true },
          });
          const state = tradeAckState({
            expiry: notification.expiry,
            now: t,
            ack: same ? { createdAtMs: same.createdAt.getTime(), taken: (same.data as AckRow | null)?.taken === true } : undefined,
          });
          if (state.kind === "refused") return "refused" as const;
          if (state.kind === "duplicate") return "duplicate" as const;
          const data = { h: key, c: category, taken: false, o: occurrence, src: PAGE_SRC };
          if (same) await tx.opsEvent.update({ where: { id: same.id }, data: { createdAt: new Date(t), data } });
          else await tx.opsEvent.create({ data: { type: "trade_ack", severity: "info", message: "", createdAt: new Date(t), data } });
          return "recorded" as const;
        });
      } catch {
        return "unavailable" as const;
      }
    },
    purgeUntakenPageAcks: async () => {
      try {
        return await prisma.$transaction(async (tx) => {
          await tx.$queryRawUnsafe("SELECT true AS locked FROM pg_advisory_xact_lock($1)", ACK_LOCK_KEY);
          const r = await tx.opsEvent.deleteMany({
            where: { type: "trade_ack", AND: [{ data: { path: ["src"], equals: PAGE_SRC } }, { data: { path: ["taken"], equals: false } }] },
          });
          return r.count;
        });
      } catch {
        return null;
      }
    },
  };
}

export function createPrismaAckStore(prisma: PrismaClient, now: () => number = Date.now): AckStore {
  return {
    record: async (key, category, notifyKey, occurrence) => {
      try {
        const sent = await prisma.opsEvent.findFirst({
          where: {
            type: "ntfy_notify",
            createdAt: { gte: new Date(now() - NOTIFY_LOOKBACK_MS) },
            AND: [{ data: { path: ["h"], equals: notifyKey } }, { data: { path: ["s"], equals: "sent" } }],
          },
          select: { id: true },
        });
        if (!sent) return "unknown" as const;
        // Cheap read first, without the lock: a replayed link (duplicate) never serialises behind take.
        const early = await prisma.opsEvent.findFirst({
          where: { type: "trade_ack", createdAt: { gte: new Date(now() - ACK_TAKE_MAX_AGE_MS) }, data: { path: ["h"], equals: key } },
          select: { id: true },
        });
        if (early) return "duplicate" as const;
        return await prisma.$transaction(async (tx) => {
          await tx.$queryRawUnsafe("SELECT true AS locked FROM pg_advisory_xact_lock($1)", ACK_LOCK_KEY);
          const t = now();
          await tx.opsEvent.deleteMany({ where: { type: "trade_ack", createdAt: { lt: new Date(t - RETENTION_MS) } } });
          const same = await tx.opsEvent.findFirst({
            where: { type: "trade_ack", createdAt: { gte: new Date(t - RETENTION_MS) }, data: { path: ["h"], equals: key } },
            select: { id: true, data: true, createdAt: true },
          });
          if (same) {
            const d = same.data as AckRow | null;
            // Taken, or still waiting inside the take window: a real duplicate. Waiting but already past
            // the window (the workbook was away): that acknowledgement can never be taken, so a new
            // valid tap revives it instead of being swallowed as a duplicate.
            if (d?.taken === true || t - same.createdAt.getTime() <= ACK_TAKE_MAX_AGE_MS) return "duplicate" as const;
            // The new tap also brings its occurrence (a row written before it was kept gets it now).
            await tx.opsEvent.update({ where: { id: same.id }, data: { createdAt: new Date(t), data: { h: key, c: category, taken: false, o: occurrence } } });
            return "recorded" as const;
          }
          await tx.opsEvent.create({
            data: { type: "trade_ack", severity: "info", message: "", data: { h: key, c: category, taken: false, o: occurrence } },
          });
          return "recorded" as const;
        });
      } catch {
        return "unavailable" as const;
      }
    },
    take: async () => {
      try {
        return await prisma.$transaction(async (tx) => {
          await tx.$queryRawUnsafe("SELECT true AS locked FROM pg_advisory_xact_lock($1)", ACK_LOCK_KEY);
          const t = now();
          await tx.opsEvent.deleteMany({ where: { type: "trade_ack", createdAt: { lt: new Date(t - RETENTION_MS) } } });
          const rows = await tx.opsEvent.findMany({
            where: { type: "trade_ack", createdAt: { gte: new Date(t - ACK_TAKE_MAX_AGE_MS) } },
            select: { id: true, data: true },
          });
          const taken: AckEntry[] = [];
          for (const r of rows) {
            const d = r.data as AckRow | null;
            if (!d || d.taken === true || (d.c !== "crypto" && d.c !== "action") || typeof d.h !== "string") continue;
            // Re-validated on the way out (the write path validates too): only a plain occurrence id leaves.
            const occurrence = typeof d.o === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(d.o) ? d.o : "";
            // The take MERGES instead of replacing: the provenance of an acknowledgement made from the private page survives it.
            await tx.opsEvent.update({ where: { id: r.id }, data: { data: { h: d.h, c: d.c, taken: true, ...(occurrence ? { o: occurrence } : {}), ...(d.src === PAGE_SRC ? { src: PAGE_SRC } : {}) } } });
            taken.push({ category: d.c, occurrence });
          }
          return taken;
        });
      } catch {
        return null;
      }
    },
  };
}
