// "Trade fait" of the private page: truth table at the exact boundaries (injected clock), switch and tokens, authentication before
// metering, shared business budget vs per-IP failure bucket, fail-closed counters, CSRF exemption and rate bucket of the two routes.
import test from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import {
  ACK_MAX_AGE_MS, ACK_TAKE_MAX_AGE_MS, ackExpiry, tradeAckState,
  type AckCategory, type PageAckStore, type PageMarkResult, type PendingAck,
} from "./gsheet-trade-ack.js";
import { handleNotify, type NotifyReservation } from "./gsheet-notify.js";
import { gsheetPlugin, type GsheetPluginOptions } from "./gsheet.js";
import {
  PAGE_BUDGET_PER_HOUR, PAGE_BUDGET_PER_MINUTE, PAGE_FAILURES_PER_WINDOW, pageCountersFor, readPageConfig, tradeAckPagePlugin, type PageCounters,
} from "./trade-ack-page.js";
import { getApiRateLimitBucket, requiresCsrfOriginCheck } from "../server-helpers.js";
import { MemoryCacheStore } from "@wcore/core";

const S = 1000;
const H = 60 * 60 * S;
const T0 = 1_800_000_000_000; // injected "now" base (ms)
const CURRENT = "c".repeat(40);
const NEXT = "n".repeat(40);
const GSHEET = "g".repeat(40);

// --- 1. Truth table, boundaries to the second ------------------------------------------------------------------------

test("expiry (12 h): eligible up to the exact second of the original link expiry, refused after, even if already taken", () => {
  const e = ackExpiry(T0); // sent at T0, link valid 12 h
  const at = (now: number, ack?: { createdAtMs: number; taken: boolean }) => tradeAckState({ expiry: e, now, ack }).kind;
  assert.equal(at(T0 + ACK_MAX_AGE_MS - 1 * S), "pending", "12 h - 1 s");
  assert.equal(at(e * S), "pending", "exactly at the expiry second");
  assert.equal(at(e * S + 999), "pending", "still inside the expiry second");
  assert.equal(at(e * S + 1 * S), "refused", "12 h + 1 s");
  assert.equal(at(e * S + 1 * S, { createdAtMs: e * S - 10 * S, taken: true }), "refused", "refused after the expiry even when the acknowledgement was taken");
  assert.equal(at(T0 + ACK_MAX_AGE_MS + 61 * S), "refused");
});

test("acknowledgement window (2 h): fresh up to the exact 2 h, revivable after, taken is always a no-op", () => {
  const e = ackExpiry(T0);
  const created = T0 + 10 * S;
  const state = (now: number, taken: boolean) => tradeAckState({ expiry: e, now, ack: { createdAtMs: created, taken } });
  assert.deepEqual(state(created + ACK_TAKE_MAX_AGE_MS - 1 * S, false), { kind: "duplicate", why: "fresh" }, "2 h - 1 s");
  assert.deepEqual(state(created + ACK_TAKE_MAX_AGE_MS, false), { kind: "duplicate", why: "fresh" }, "exactly 2 h (take still considers it takeable)");
  assert.deepEqual(state(created + ACK_TAKE_MAX_AGE_MS + 1 * S, false), { kind: "pending", revive: true }, "2 h + 1 s");
  for (const now of [created + 1 * S, created + ACK_TAKE_MAX_AGE_MS, created + ACK_TAKE_MAX_AGE_MS + 1 * S, created + 5 * H]) {
    if (now > e * S) continue;
    assert.deepEqual(state(now, true), { kind: "duplicate", why: "taken" }, `taken, now=${now - created}`);
  }
});

test("no acknowledgement: pending; unusable expiry (missing, zero, NaN, string): refused", () => {
  const e = ackExpiry(T0);
  assert.deepEqual(tradeAckState({ expiry: e, now: T0 + 1 * S }), { kind: "pending", revive: false });
  for (const bad of [undefined, null, 0, -5, NaN, Infinity, "1800000000", {}]) {
    assert.equal(tradeAckState({ expiry: bad, now: T0 }).kind, "refused", String(bad));
  }
});

// --- 2. The expiry stored with the notification is the one in the link, captured once -------------------------------------

test("notify keeps {category, occurrence, expiry} = exactly what the link carries", async () => {
  let sentExtra: { c: AckCategory; o: string; e: number } | undefined;
  let actions = "";
  const reservation: NotifyReservation = { admission: "ok", markSent: async (extra) => { sentExtra = extra; } };
  const result = await handleNotify(
    { event: "strat_rebalance", category: "action", occurrence: "AY1-1794470000000", sell: { symbol: "AAA" }, buy: { symbol: "BBB" } },
    {
      topic: "wcore-test-topic-abcdef",
      ackBaseUrl: "https://api.example.test",
      admit: async () => reservation,
      fetchImpl: (async (_url: unknown, init: { headers: Record<string, string> }) => { actions = init.headers.Actions ?? ""; return new Response("ok", { status: 200 }); }) as unknown as typeof fetch,
    },
  );
  assert.equal(result.status, 200);
  assert.ok(sentExtra, "the row keeps c/o/e for a rebalancing event");
  assert.equal(sentExtra.c, "action");
  assert.equal(sentExtra.o, "AY1-1794470000000");
  const linkExpiry = Number(new URL(actions.split(", ")[2]!).searchParams.get("e"));
  assert.equal(sentExtra.e, linkExpiry, "same expiry in the link and in the stored row");
});

test("a test notification keeps nothing extra", async () => {
  let sentExtra: unknown = "unset";
  await handleNotify({ event: "test" }, {
    topic: "wcore-test-topic-abcdef",
    admit: async () => ({ admission: "ok", markSent: async (extra) => { sentExtra = extra; } }),
    fetchImpl: (async () => new Response("ok", { status: 200 })) as unknown as typeof fetch,
  });
  assert.equal(sentExtra, undefined);
});

// --- 3. Routes: switch, authentication, metering, fail closed ---------------------------------------------------------

interface Harness {
  call: (method: "GET" | "POST", url: string, headers?: Record<string, string>, body?: unknown, ip?: string) => Promise<{ statusCode: number; json: () => Record<string, unknown> }>;
  counts: Map<string, number>;
  storeCalls: { pending: number; mark: number };
  env: Record<string, string | undefined>;
  failCounters: { value: boolean };
  close: () => Promise<void>;
}

async function harness(opts: { mark?: PageMarkResult; pending?: PendingAck[] | null; noIncr?: boolean } = {}): Promise<Harness> {
  const app = Fastify({ trustProxy: true });
  const counts = new Map<string, number>();
  const storeCalls = { pending: 0, mark: 0 };
  const failCounters = { value: false };
  const env: Record<string, string | undefined> = { TRADE_ACK_PAGE_ENABLED: "true", TRADE_ACK_PAGE_TOKEN: CURRENT };
  const counters: PageCounters = opts.noIncr ? {} : {
    incr: async (key) => {
      if (failCounters.value) throw new Error("counter store down");
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return counts.get(key)!;
    },
  };
  const store: PageAckStore = {
    pending: async () => { storeCalls.pending++; return opts.pending === undefined ? [] : opts.pending; },
    mark: async () => { storeCalls.mark++; return opts.mark ?? "recorded"; },
    purgeUntakenPageAcks: async () => 0,
  };
  await app.register(tradeAckPagePlugin, { store, counters, env: () => env });
  // The workbook plugin, to prove the dedicated token opens nothing there.
  const gsheetOptions: GsheetPluginOptions = { token: GSHEET };
  await app.register(gsheetPlugin, gsheetOptions);
  await app.ready();
  return {
    call: async (method, url, headers = {}, body, ip = "203.0.113.7") => {
      const r = await app.inject({ method, url, headers: { ...headers, "x-forwarded-for": ip }, ...(body !== undefined ? { payload: body as object } : {}) });
      return { statusCode: r.statusCode, json: () => r.json() as Record<string, unknown> };
    },
    counts, storeCalls, env, failCounters,
    close: () => app.close(),
  };
}

const PENDING = "/api/ops/trade-ack/pending";
const MARK = "/api/ops/trade-ack/mark";
const BODY = { category: "crypto", occurrence: "AY1-1794470000000" };
const tok = (v: string) => ({ "x-trade-ack-token": v });

test("disabled by default and by every incomplete setting: a plain 404 on both routes, nothing consumed", async () => {
  const h = await harness();
  const cases: Array<Record<string, string | undefined>> = [
    {},                                                                                             // nothing set
    { TRADE_ACK_PAGE_ENABLED: "false", TRADE_ACK_PAGE_TOKEN: CURRENT },                             // switch false
    { TRADE_ACK_PAGE_ENABLED: "", TRADE_ACK_PAGE_TOKEN: CURRENT },                                  // switch absent
    { TRADE_ACK_PAGE_ENABLED: "true" },                                                             // no token
    { TRADE_ACK_PAGE_ENABLED: "true", TRADE_ACK_PAGE_TOKEN: "" },                                   // empty current
    { TRADE_ACK_PAGE_ENABLED: "true", TRADE_ACK_PAGE_TOKEN: "", TRADE_ACK_PAGE_TOKEN_NEXT: NEXT },  // current empty, next filled: still disabled
    { TRADE_ACK_PAGE_ENABLED: "true", TRADE_ACK_PAGE_TOKEN: "short" },                              // too short to be a real token
  ];
  for (const env of cases) {
    for (const k of Object.keys(h.env)) delete h.env[k];
    Object.assign(h.env, env);
    for (const [method, url, body] of [["GET", PENDING, undefined], ["POST", MARK, BODY]] as const) {
      for (const headers of [tok(CURRENT), tok(NEXT), {}]) {
        const r = await h.call(method, url, headers, body);
        assert.equal(r.statusCode, 404, `${method} ${url} ${JSON.stringify(env)}`);
      }
    }
  }
  assert.equal(h.counts.size, 0, "a disabled route consumes no counter at all");
  assert.deepEqual(h.storeCalls, { pending: 0, mark: 0 });
  await h.close();
});

test("the switch and the tokens are read on every request (no restart): off then on, current then rotated", async () => {
  const h = await harness({ pending: [] });
  assert.equal((await h.call("GET", PENDING, tok(CURRENT))).statusCode, 200);
  h.env.TRADE_ACK_PAGE_ENABLED = "false";
  assert.equal((await h.call("GET", PENDING, tok(CURRENT))).statusCode, 404, "switched off");
  h.env.TRADE_ACK_PAGE_ENABLED = "true";
  assert.equal((await h.call("GET", PENDING, tok(CURRENT))).statusCode, 200, "switched back on");
  h.env.TRADE_ACK_PAGE_TOKEN_NEXT = NEXT; // rotation: both slots accepted
  assert.equal((await h.call("GET", PENDING, tok(NEXT))).statusCode, 200);
  assert.equal((await h.call("GET", PENDING, tok(CURRENT))).statusCode, 200);
  h.env.TRADE_ACK_PAGE_TOKEN = NEXT; h.env.TRADE_ACK_PAGE_TOKEN_NEXT = ""; // rotation done: the old token is dead
  assert.equal((await h.call("GET", PENDING, tok(CURRENT))).statusCode, 401);
  assert.equal((await h.call("GET", PENDING, tok(NEXT))).statusCode, 200);
  await h.close();
});

test("authentication: no token, wrong token and the workbook token are refused (401); the dedicated token opens nothing else", async () => {
  const h = await harness();
  const refusedHeaders: Array<Record<string, string>> = [{}, tok("wrong"), tok(CURRENT.slice(0, -1)), tok(CURRENT + "x"), tok(GSHEET), { "x-gsheet-token": GSHEET }];
  for (const headers of refusedHeaders) {
    assert.equal((await h.call("GET", PENDING, headers)).statusCode, 401, JSON.stringify(headers));
    assert.equal((await h.call("POST", MARK, headers, BODY)).statusCode, 401, JSON.stringify(headers));
  }
  assert.deepEqual(h.storeCalls, { pending: 0, mark: 0 }, "nothing reaches the store without the token");
  // The dedicated token is accepted ONLY on these two routes: the workbook routes still require x-gsheet-token.
  for (const url of ["/api/gsheet/stocks/portfolio", "/api/gsheet/crypto/portfolio"]) {
    assert.equal((await h.call("GET", url, tok(CURRENT))).statusCode, 401, url);
  }
  assert.equal((await h.call("POST", "/api/gsheet/kraken/balances", tok(CURRENT), {})).statusCode, 401);
  assert.equal((await h.call("POST", "/api/gsheet/scan", tok(CURRENT), {})).statusCode, 401);
  assert.equal((await h.call("POST", "/api/gsheet/trade-ack/take", tok(CURRENT), {})).statusCode, 401);
  assert.equal((await h.call("POST", "/api/gsheet/notify", tok(CURRENT), { event: "test" })).statusCode, 401);
  await h.close();
});

test("responses: listed notifications, mark outcomes and body validation", async () => {
  const pending: PendingAck[] = [{ category: "crypto", occurrence: "AY1-1794470000000", notifiedAt: "2026-11-29T08:00:00.000Z", expiresAt: "2026-11-29T14:00:00.000Z" }];
  const h = await harness({ pending, mark: "recorded" });
  const list = await h.call("GET", PENDING, tok(CURRENT));
  assert.equal(list.statusCode, 200);
  assert.deepEqual(list.json(), { ok: true, pending });
  assert.deepEqual((await h.call("POST", MARK, tok(CURRENT), BODY)).json(), { ok: true });
  for (const bad of [{}, { occurrence: "AY1-1794470000000" }, { category: "crypto" }, { category: "other", occurrence: "AY1-1794470000000" },
    { category: "crypto", occurrence: "x" }, { ...BODY, extra: 1 }, { category: "crypto", occurrence: "a b c d e f g h" }]) {
    assert.equal((await h.call("POST", MARK, tok(CURRENT), bad)).statusCode, 400, JSON.stringify(bad));
  }
  await h.close();
  const dup = await harness({ mark: "duplicate" });
  assert.deepEqual((await dup.call("POST", MARK, tok(CURRENT), BODY)).json(), { ok: true, duplicate: true });
  await dup.close();
  const ref = await harness({ mark: "refused" });
  assert.equal((await ref.call("POST", MARK, tok(CURRENT), BODY)).statusCode, 404);
  await ref.close();
  const bad = await harness({ mark: "unavailable", pending: null });
  assert.equal((await bad.call("POST", MARK, tok(CURRENT), BODY)).statusCode, 503);
  assert.equal((await bad.call("GET", PENDING, tok(CURRENT))).statusCode, 503);
  await bad.close();
});

test("business budget: per minute and per hour, shared by both routes and both token slots, then 429", async () => {
  const h = await harness({ pending: [] });
  h.env.TRADE_ACK_PAGE_TOKEN_NEXT = NEXT;
  for (let i = 0; i < PAGE_BUDGET_PER_MINUTE; i++) {
    const r = await h.call(i % 2 ? "GET" : "POST", i % 2 ? PENDING : MARK, tok(i % 3 ? CURRENT : NEXT), i % 2 ? undefined : BODY);
    assert.equal(r.statusCode, 200, `request ${i + 1}`);
  }
  assert.equal((await h.call("GET", PENDING, tok(CURRENT))).statusCode, 429, "11th request in the minute");
  assert.equal((await h.call("POST", MARK, tok(NEXT), BODY)).statusCode, 429, "the other route and the other slot share the same budget");
  await h.close();

  const hour = await harness({ pending: [] });
  // Same shared counters across "minutes": emulate by resetting only the minute counter.
  let served = 0;
  for (let i = 0; i < PAGE_BUDGET_PER_HOUR + 5; i++) {
    hour.counts.set("trade_ack_page:budget:min", 0);
    const r = await hour.call("GET", PENDING, tok(CURRENT));
    if (r.statusCode === 200) served++; else assert.equal(r.statusCode, 429);
  }
  assert.equal(served, PAGE_BUDGET_PER_HOUR, "the hourly budget caps the total");
  await hour.close();
});

test("a burst of refused attempts never consumes the business budget, and never blocks a valid request from the same shared IP", async () => {
  const h = await harness({ pending: [] });
  const ip = "198.51.100.9"; // a shared Apps Script egress address
  const answers: number[] = [];
  for (let i = 0; i < PAGE_FAILURES_PER_WINDOW + 10; i++) answers.push((await h.call("GET", PENDING, tok("wrong-" + i), undefined, ip)).statusCode);
  assert.equal(answers.filter((s) => s === 401).length, PAGE_FAILURES_PER_WINDOW);
  assert.equal(answers.filter((s) => s === 429).length, 10, "the failure bucket limits the attacker's own attempts");
  assert.equal(h.counts.get("trade_ack_page:budget:min") ?? 0, 0, "refused attempts consumed none of the business budget");
  assert.equal(h.counts.get("trade_ack_page:budget:hour") ?? 0, 0);
  // The failure bucket is per IP and a valid token never consults it.
  for (let i = 0; i < PAGE_BUDGET_PER_MINUTE; i++) {
    assert.equal((await h.call("GET", PENDING, tok(CURRENT), undefined, ip)).statusCode, 200, `valid request ${i + 1} from the saturated IP`);
  }
  // Another address is unaffected by the failures of the first one.
  assert.equal((await h.call("GET", PENDING, tok("wrong"), undefined, "192.0.2.50")).statusCode, 401);
  await h.close();
});

test("counter store failure: fail closed (503), nothing recorded, for refused and valid requests alike", async () => {
  const h = await harness();
  h.failCounters.value = true;
  assert.equal((await h.call("POST", MARK, tok(CURRENT), BODY)).statusCode, 503);
  assert.equal((await h.call("GET", PENDING, tok(CURRENT))).statusCode, 503);
  assert.equal((await h.call("GET", PENDING, tok("wrong"))).statusCode, 503);
  assert.deepEqual(h.storeCalls, { pending: 0, mark: 0 }, "no acknowledgement created, nothing read");
  await h.close();
  const noIncr = await harness({ noIncr: true });
  assert.equal((await noIncr.call("POST", MARK, tok(CURRENT), BODY)).statusCode, 503, "a store without an atomic counter is not trusted");
  assert.equal(noIncr.storeCalls.mark, 0);
  await noIncr.close();
});

test("readPageConfig: strict switch values and token slots", () => {
  assert.equal(readPageConfig({}), null);
  assert.equal(readPageConfig({ TRADE_ACK_PAGE_ENABLED: "yes", TRADE_ACK_PAGE_TOKEN: CURRENT }), null, "only true / 1 enable");
  assert.deepEqual(readPageConfig({ TRADE_ACK_PAGE_ENABLED: "1", TRADE_ACK_PAGE_TOKEN: CURRENT }), { current: CURRENT, next: "" });
  assert.deepEqual(readPageConfig({ TRADE_ACK_PAGE_ENABLED: "TRUE", TRADE_ACK_PAGE_TOKEN: ` ${CURRENT} `, TRADE_ACK_PAGE_TOKEN_NEXT: NEXT }), { current: CURRENT, next: NEXT });
  assert.deepEqual(readPageConfig({ TRADE_ACK_PAGE_ENABLED: "true", TRADE_ACK_PAGE_TOKEN: CURRENT, TRADE_ACK_PAGE_TOKEN_NEXT: "short" }), { current: CURRENT, next: "" });
});

// --- 4. CSRF exemption and rate bucket: EXACTLY the two routes --------------------------------------------------------

test("CSRF: only POST /api/ops/trade-ack/mark is exempt; every other route keeps the guard", () => {
  assert.equal(requiresCsrfOriginCheck("POST", MARK), false);
  assert.equal(requiresCsrfOriginCheck("POST", MARK + "?x=1"), false, "a query string does not change the path");
  for (const p of [MARK + "/", MARK + "x", "/api/ops/trade-ack/markx", "/api/ops/trade-ack", "/api/ops/trade-ack/pending", "/api/ops/other", "/api/ops/trade-ack/mark/../x"]) {
    assert.equal(requiresCsrfOriginCheck("POST", p), true, p);
  }
  // A percent-encoded spelling of the exact path is the SAME route (the guard canonicalises like the router): exempt, not a bypass.
  assert.equal(requiresCsrfOriginCheck("POST", "/api/ops/trade-ack/%6dark"), false);
  assert.equal(requiresCsrfOriginCheck("POST", "/api/ops/trade-ack%2fmark"), true, "an encoded slash is not the route");
  for (const m of ["PUT", "PATCH", "DELETE"]) assert.equal(requiresCsrfOriginCheck(m, MARK), true, `${m} on the exact path keeps the guard (unrouted anyway)`);
  assert.equal(requiresCsrfOriginCheck("GET", MARK), false, "a safe method never needs the guard");
  assert.equal(requiresCsrfOriginCheck("POST", "/api/trade-ack"), false, "existing exemptions unchanged");
  assert.equal(requiresCsrfOriginCheck("POST", "/api/gsheet/notify"), false);
  assert.equal(requiresCsrfOriginCheck("POST", "/api/wallets/link"), true);
});

test("rate bucket: the two routes are outside catch_all (they meter themselves); every other method or path stays under it", () => {
  assert.equal(getApiRateLimitBucket("GET", PENDING), null);
  assert.equal(getApiRateLimitBucket("POST", MARK), null);
  assert.equal(getApiRateLimitBucket("POST", PENDING), "catch_all");
  assert.equal(getApiRateLimitBucket("GET", MARK), "catch_all");
  assert.equal(getApiRateLimitBucket("DELETE", MARK), "catch_all");
  assert.equal(getApiRateLimitBucket("GET", "/api/ops/trade-ack/pendingx"), "catch_all");
  assert.equal(getApiRateLimitBucket("GET", "/api/ops/trade-ack/pending/"), "catch_all");
  assert.equal(getApiRateLimitBucket("GET", "/api/ops/other"), "catch_all");
  assert.equal(getApiRateLimitBucket("GET", "/api/other"), "catch_all");
  assert.equal(getApiRateLimitBucket("GET", "/api/logo/crypto/BTC.png"), "logo");
});

test("after the Redis fallback (in-memory cache) the page gets NO counters: both routes answer 503 instead of metering per process", async () => {
  // The real wiring helper, fed with what the server holds after a startup fallback (a MemoryCacheStore, backend "memory").
  const memory = new MemoryCacheStore();
  assert.deepEqual(pageCountersFor("memory", memory), {}, "an in-memory backend is never trusted for a shared budget");
  assert.deepEqual(pageCountersFor("redis", {}), {}, "a store without an atomic counter either");
  // A Redis-like shared store is wired through unchanged.
  const shared = new MemoryCacheStore();
  const redisLike = pageCountersFor("redis", shared);
  assert.equal(typeof redisLike.incr, "function");
  assert.equal(await redisLike.incr!("k", 60), 1);
  assert.equal(await redisLike.incr!("k", 60), 2, "same store, shared count");

  // End to end through the plugin: with the fallback wiring every valid or refused call is a 503, nothing recorded.
  const app = Fastify({ trustProxy: true });
  const calls = { mark: 0 };
  await app.register(tradeAckPagePlugin, {
    store: { pending: async () => [], mark: async () => { calls.mark++; return "recorded"; }, purgeUntakenPageAcks: async () => 0 },
    counters: pageCountersFor("memory", memory),
    env: () => ({ TRADE_ACK_PAGE_ENABLED: "true", TRADE_ACK_PAGE_TOKEN: CURRENT }),
  });
  await app.ready();
  for (let i = 0; i < 25; i++) {
    const r = await app.inject({ method: "POST", url: MARK, headers: tok(CURRENT), payload: BODY });
    assert.equal(r.statusCode, 503, `call ${i + 1}: never admitted on a per-process budget`);
  }
  assert.equal((await app.inject({ method: "GET", url: PENDING, headers: tok(CURRENT) })).statusCode, 503);
  assert.equal((await app.inject({ method: "GET", url: PENDING, headers: tok("wrong") })).statusCode, 503);
  assert.equal(calls.mark, 0);
  await app.close();
});
