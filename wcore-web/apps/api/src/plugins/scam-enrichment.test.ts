import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { Prisma } from "@wcore/db";
import { createServer } from "node:http";
import { createRpcBytecodeFetcher, createScamEnrichmentLoader, isScamEnrichmentEnabled } from "./scam-enrichment.js";

type Row = { chainId: number; address: string; verdict: string; source: string; payload: unknown; updatedAt: Date };

function makePrisma(rows: Row[]) {
  const upserts: Array<Record<string, unknown>> = [];
  const prisma = {
    scamVerdict: {
      findMany: async () => rows,
      createMany: async ({ data: [create] }: any) => { upserts.push({ create, update: create }); },
      updateMany: async ({ where, data }: any) => { upserts.push({ create: { ...where, ...data }, update: data }); },
    },
    scamScanLog: { create: async () => ({}) },
  } as unknown as import("@wcore/db").PrismaClient;
  return { prisma, upserts };
}

const ADDR = "0xaaa0000000000000000000000000000000000001";
const HONEYPOT = {
  available: true, isHoneypot: true, isBlacklisted: true,
  canTakeBackOwnership: false, slippageModifiable: false,
  ownerPercent: 62, isOpenSource: false, isInDex: true,
};

function setFlag(on: boolean) {
  if (on) process.env.SCAN_ENRICHMENT = "1";
  else delete process.env.SCAN_ENRICHMENT;
}

beforeEach(() => { delete process.env.SCAN_ENRICHMENT; });

test("flag disabled -> empty map, no DB access", async () => {
  const { prisma, upserts } = makePrisma([]);
  void upserts;
  const loader = createScamEnrichmentLoader({ prisma });
  const m = await loader(1, [ADDR]);
  assert.equal(m.size, 0);
  assert.equal(isScamEnrichmentEnabled(), false);
});

test("fresh combined GoPlus+GT verdict in DB -> served without network", async () => {
  setFlag(true);
  const payload = {
    goPlus: HONEYPOT,
    gt: { available: true, gtScore: 38.8, holderCount: 296160, holderDistribution: { top_10: 100, rest: 0 } },
  };
  const { prisma } = makePrisma([{ chainId: 1, address: ADDR, verdict: "scam", source: "goplus+gt", payload, updatedAt: new Date() }]);
  let fetched = false;
  const original = globalThis.fetch;
  globalThis.fetch = (async () => { fetched = true; throw new Error("should not fetch"); }) as typeof fetch;
  try {
    const loader = createScamEnrichmentLoader({ prisma });
    const m = await loader(1, [ADDR]);
    assert.equal(fetched, false);
    assert.equal(m.get(ADDR)?.goPlus?.isHoneypot, true);
    assert.equal(m.get(ADDR)?.gt?.gtScore, 38.8);
  } finally { globalThis.fetch = original; }
});

test("fresh legacy GoPlus-only cache fetches GT and rewrites combined payload", async () => {
  setFlag(true);
  const { prisma, upserts } = makePrisma([{ chainId: 56, address: ADDR, verdict: "clean", source: "goplus", payload: { ...HONEYPOT, isHoneypot: false, isBlacklisted: false }, updatedAt: new Date() }]);
  const original = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (url: string | URL) => {
    urls.push(String(url));
    if (String(url).includes("geckoterminal")) {
      return new Response(JSON.stringify({ data: { attributes: {
        gt_score: 38.8,
        gt_score_details: { pool: 40, transaction: 0, creation: 100, info: 0, holders: 70 },
        gt_verified: false,
        holders: { count: 296160, distribution_percentage: { top_10: "100", "11_30": "0", "31_50": "0", rest: "0" } },
        is_honeypot: false,
      } } }), { status: 200 });
    }
    throw new Error(`GoPlus must not refetch: ${url}`);
  }) as typeof fetch;
  try {
    const loader = createScamEnrichmentLoader({ prisma });
    const m = await loader(56, [ADDR]);
    assert.equal(urls.length, 1);
    assert.match(urls[0] ?? "", /geckoterminal/);
    assert.equal(m.get(ADDR)?.goPlus?.available, true);
    assert.equal(m.get(ADDR)?.gt?.gtScore, 38.8);
    assert.equal(upserts.length, 1);
    const payload = (upserts[0] as any).update.payload;
    assert.equal(payload.goPlus.available, true);
    assert.equal(payload.gt.gtScore, 38.8);
  } finally { globalThis.fetch = original; }
});

test("admin verdict never expires and never refetches", async () => {
  setFlag(true);
  const old = new Date(Date.now() - 90 * 24 * 3600 * 1000);
  const { prisma, upserts } = makePrisma([{ chainId: 1, address: ADDR, verdict: "clean", source: "admin", payload: null, updatedAt: old }]);
  void upserts;
  const loader = createScamEnrichmentLoader({ prisma });
  const m = await loader(1, [ADDR]);
  assert.equal(m.has(ADDR), true); // present (short-circuit happens in detectScam via overrides)
});

test("what the database knows counts for every token of a large wallet, not only the first 200", async () => {
  setFlag(true);
  const many = Array.from({ length: 250 }, (_, i) => `0xccc${String(i).padStart(37, "0")}`);
  const [admin, scam] = [many[229]!, many[239]!];
  const { prisma } = makePrisma([
    { chainId: 534352, address: admin, verdict: "clean", source: "admin", payload: null, updatedAt: new Date() },
    { chainId: 534352, address: scam, verdict: "scam", source: "goplus", payload: { goPlus: HONEYPOT, gtAt: Date.now() }, updatedAt: new Date() },
  ]);
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response("", { status: 429 })) as typeof fetch;
  try {
    const m = await createScamEnrichmentLoader({ prisma })(534352, many);
    assert.equal(m.has(admin), true);
    assert.equal(m.get(scam)?.goPlus?.isHoneypot, true);
  } finally { globalThis.fetch = original; }
});

test("missing verdict -> GoPlus fetched + persisted once", async () => {
  setFlag(true);
  const { prisma, upserts } = makePrisma([]);
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ code: 1, message: "OK", result: { [ADDR]: {
      is_honeypot: "1", can_take_back_ownership: "0", is_blacklisted: "0",
      slippage_modifiable: "0", owner_percent: "5", is_open_source: "1", is_in_dex: "1",
    } } }), { status: 200 })) as typeof fetch;
  try {
    const loader = createScamEnrichmentLoader({ prisma });
    const m = await loader(1, [ADDR]);
    assert.equal(m.get(ADDR)?.goPlus?.isHoneypot, true);
    assert.equal(upserts.length, 1);
  } finally { globalThis.fetch = original; }
});

test("a token GoPlus did not answer for is not stored, neither clean nor with GT's opinion alone", async () => {
  // 2026-12-22: 129 tokens stored « miss » in two days, most of them never looked at.
  setFlag(true);
  const other = "0xaaa0000000000000000000000000000000000002";
  const original = globalThis.fetch;
  try {
    for (const [chainId, gtScore] of [[534352, null], [8453, 80]] as const) {
      const { prisma, upserts } = makePrisma([]);
      let goPlusCalls = 0;
      globalThis.fetch = (async (url: string | URL) => {
        if (String(url).includes("geckoterminal")) return new Response(JSON.stringify({ data: { attributes: { gt_score: gtScore } } }), { status: 200 });
        goPlusCalls += 1;
        return new Response(JSON.stringify(goPlusCalls === 1 ? { code: 1, message: "OK", result: {} } : { code: 4029, message: "too many requests" }), { status: 200 });
      }) as typeof fetch;
      const m = await createScamEnrichmentLoader({ prisma })(chainId, [ADDR, other]);
      assert.deepEqual(upserts.map((u) => (u as any).create.address), [ADDR]);
      assert.equal(m.get(other)?.gt?.gtScore, gtScore ?? undefined, "GT's opinion still serves this scan");
    }
  } finally { globalThis.fetch = original; }
});

test("a token both providers know nothing about is left alone for a day on a GT chain too", async () => {
  setFlag(true);
  const original = globalThis.fetch;
  try {
    const { prisma, upserts } = makePrisma([]);
    globalThis.fetch = (async (url: string | URL) => String(url).includes("geckoterminal")
      ? new Response("", { status: 404 })
      : new Response(JSON.stringify({ code: 1, message: "OK", result: {} }), { status: 200 })) as typeof fetch;
    await createScamEnrichmentLoader({ prisma })(8453, [ADDR]);
    const stored = (upserts[0] as any).create as Row;
    const calls: string[] = [];
    globalThis.fetch = (async (url: string | URL) => { calls.push(String(url)); return new Response("", { status: 404 }); }) as typeof fetch;
    const at = (hours: number) => ({ ...stored, payload: { ...(stored.payload as object), gtAt: hoursAgo(hours).getTime() }, updatedAt: hoursAgo(hours) });
    await createScamEnrichmentLoader({ prisma: makePrisma([at(23)]).prisma })(8453, [ADDR]);
    assert.equal(calls.length, 0);
    await createScamEnrichmentLoader({ prisma: makePrisma([at(25)]).prisma })(8453, [ADDR]);
    assert.ok(calls.some((u) => u.includes("gopluslabs")) && calls.some((u) => u.includes("geckoterminal")));
  } finally { globalThis.fetch = original; }
});

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3600_000);
const TOKENS = ["1", "2", "3", "4", "5"].map((n) => `0xbbb${n.padStart(37, "0")}`);
const [T1, T2, T3, T4, T5] = TOKENS as [string, string, string, string, string];

/**
 * Scans of Base over one table that keeps what they store. A provider answers `null` (nothing usable),
 * « unknown », or its opinion; `asked` lists the tokens it was asked for, in order.
 */
function scansOf(rows: Array<Partial<Row> & { address: string }>, goPlus: (a: string) => object | "unknown" | null, gt: (a: string) => object | "unknown" | null, deps = {}) {
  setFlag(true);
  const table = new Map(rows.map((r) => [r.address, { chainId: 8453, verdict: "clean", ...r } as Row]));
  const prisma = {
    scamVerdict: {
      findMany: async () => [...table.values()],
      // Like Prisma's @updatedAt: dated of the write, unless a date is given.
      createMany: async ({ data: [row] }: any) => { if (!table.has(row.address)) table.set(row.address, { updatedAt: new Date(), ...row }); },
      updateMany: async ({ where, data }: any) => {
        const row = table.get(where.address)!;
        const named = { source: row.source, updatedAt: row.updatedAt, payload: { equals: row.payload ?? Prisma.AnyNull } };
        if (isDeepStrictEqual({ chainId: where.chainId, address: where.address, ...named }, where)) table.set(where.address, { ...row, updatedAt: new Date(), ...data });
      },
    },
  } as unknown as import("@wcore/db").PrismaClient;
  const loader = createScamEnrichmentLoader({ prisma, ...deps });
  const scan = async (addresses: string[]) => {
    const asked = { goPlus: [] as string[], gt: [] as string[] };
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      const address = url.match(/0x[0-9a-f]{40}/)![0];
      const isGt = url.includes("geckoterminal");
      if (!url.includes("gopluslabs.com")) asked[isGt ? "gt" : "goPlus"].push(address);
      const said = (isGt ? gt : goPlus)(address);
      if (said === null) return new Response("", { status: 500 });
      if (isGt) return said === "unknown" ? new Response("", { status: 404 }) : new Response(JSON.stringify({ data: { attributes: said } }));
      return new Response(JSON.stringify({ code: 1, message: "OK", result: said === "unknown" ? {} : { [address]: said } }));
    }) as typeof fetch;
    try { return { verdicts: await loader(8453, addresses), asked }; } finally { globalThis.fetch = original; }
  };
  return { table, scan };
}

test("a row without GoPlus's own answer is asked again, and nothing else renews it", async () => {
  // Stored from 21 to 22/12/2026, when GoPlus's list calls left most tokens unlooked at.
  for (const [source, payload] of [["miss", {}], ["gt-miss", {}], ["miss", null], ["gt", { gt: { available: true, gtScore: 12 } }]] as const) {
    const row = { address: T1, source, payload, updatedAt: hoursAgo(1) };
    const silent = scansOf([row], () => null, () => "unknown");
    const first = await silent.scan([T1]);
    assert.deepEqual(first.asked.goPlus, [T1], source);
    assert.deepEqual(silent.table.get(T1), { chainId: 8453, verdict: "clean", ...row }, `${source}: left as it was`);
    assert.equal(first.verdicts.get(T1)?.gt?.gtScore, source === "gt" ? 12 : undefined);
    const back = scansOf([row], () => ({ is_honeypot: "1" }), () => "unknown");
    assert.equal((await back.scan([T1])).verdicts.get(T1)?.goPlus?.isHoneypot, true, source);
    assert.equal(back.table.get(T1)?.source, source === "gt" ? "goplus+gt" : "goplus");
  }
});

test("each provider's answer keeps its own date", async () => {
  const month = 30 * 24;
  // GeckoTerminal answering about a token does not make GoPlus's answer younger, whatever it says.
  for (const [payload, gt, source] of [
    [{ goPlusUnknown: true }, "unknown", "miss"],
    [{ goPlusUnknown: true }, { gt_score: 12 }, "gt"],
    [{ goPlus: HONEYPOT }, "unknown", "goplus"],
    [{ goPlus: HONEYPOT }, { gt_score: 12 }, "goplus+gt"],
  ] as const) {
    const updatedAt = hoursAgo(23);
    const { table, scan } = scansOf([{ address: T1, source: "goPlus" in payload ? "goplus" : "gt-miss", payload, updatedAt }], () => null, () => gt);
    assert.deepEqual((await scan([T1])).asked, { goPlus: [], gt: [T1] }, source);
    assert.equal(table.get(T1)?.source, source);
    assert.deepEqual(table.get(T1)?.updatedAt, updatedAt, source);
    assert.deepEqual((await scan([T1])).asked, { goPlus: [], gt: [] }, `${source}: settled for both`);
  }
  // « Unknown » lasts a day, an opinion a month; one provider's time does not run for the other.
  for (const [payload, hours, asked] of [
    [{ goPlus: HONEYPOT, gtAt: hoursAgo(23).getTime() }, 100, { goPlus: [], gt: [] }],
    [{ goPlus: HONEYPOT, gtAt: hoursAgo(25).getTime() }, 100, { goPlus: [], gt: [T1] }],
    [{ goPlus: HONEYPOT, gt: { available: true }, gtAt: hoursAgo(1).getTime() }, month + 1, { goPlus: [T1], gt: [] }],
    [{ goPlusUnknown: true, gtAt: hoursAgo(1).getTime() }, 25, { goPlus: [T1], gt: [] }],
    [{ goPlusUnknown: true, gt: { available: true }, gtAt: hoursAgo(1).getTime() }, 25, { goPlus: [T1], gt: [] }],
  ] as const) {
    const { scan } = scansOf([{ address: T1, source: "goplus", payload, updatedAt: hoursAgo(hours) }], () => "unknown", () => "unknown");
    assert.deepEqual((await scan([T1])).asked, asked, JSON.stringify(payload));
  }
});

test("an opinion past its time still counts until its provider answers again", async () => {
  const old = { address: T1, verdict: "suspicious", source: "goplus+gt", payload: { goPlus: HONEYPOT, gt: { available: true, isHoneypot: true } }, updatedAt: hoursAgo(31 * 24) };
  const silent = scansOf([old], () => null, () => null);
  const { verdicts, asked } = await silent.scan([T1]);
  assert.deepEqual(asked, { goPlus: [T1], gt: [T1] });
  assert.deepEqual([verdicts.get(T1)?.goPlus?.isHoneypot, verdicts.get(T1)?.gt?.isHoneypot], [true, true]);
  assert.deepEqual(silent.table.get(T1), { chainId: 8453, ...old });
  // GoPlus answers, GeckoTerminal does not: its opinion stays, and is asked for again.
  const half = scansOf([old], () => ({ is_honeypot: "0" }), () => null);
  const after = await half.scan([T1]);
  assert.deepEqual([after.verdicts.get(T1)?.goPlus?.isHoneypot, after.verdicts.get(T1)?.gt?.isHoneypot], [false, true]);
  assert.deepEqual((await half.scan([T1])).asked, { goPlus: [], gt: [T1] });
  // Both answer that they do not know it any more.
  const gone = scansOf([old], () => "unknown", () => "unknown");
  assert.equal((await gone.scan([T1])).verdicts.has(T1), false);
  assert.equal(gone.table.get(T1)?.source, "miss");
});

test("tokens a provider never answers for do not hold the others back", async () => {
  // GoPlus's pass stops after three failures in a row: at the head of the list, they hid the rest at every scan.
  const some = scansOf([], (a) => ([T1, T2, T3].includes(a) ? null : "unknown"), () => "unknown");
  assert.deepEqual((await some.scan(TOKENS)).asked.goPlus, [T1, T2, T3]);
  assert.deepEqual((await some.scan(TOKENS)).asked.goPlus, [T4, T5, T1, T2, T3]);
  assert.deepEqual([...some.table.keys()], [T4, T5]);
  // None ever answered: each still gets its turn.
  const none = scansOf([], () => null, () => "unknown");
  const turns: string[][] = [];
  for (let i = 0; i < 3; i++) turns.push((await none.scan(TOKENS)).asked.goPlus);
  assert.deepEqual(turns, [[T1, T2, T3], [T4, T5, T1], [T2, T3, T4]]);
  // Same order for GeckoTerminal, where one token without an answer can take the whole pass.
  const gt = scansOf([], () => "unknown", (a) => (a === T1 ? null : "unknown"));
  await gt.scan([T1, T2]);
  assert.deepEqual((await gt.scan([T1, T2, T3])).asked.gt, [T3, T1]);
});

test("GeckoTerminal is asked in one pass for the tokens it alone misses and the new ones", async () => {
  setFlag(true);
  // Two passes each spent their retries on a refused quota, one after the other.
  const { prisma } = makePrisma([{ chainId: 8453, address: T1, verdict: "clean", source: "goplus", payload: { goPlus: HONEYPOT }, updatedAt: hoursAgo(1) }]);
  const original = globalThis.fetch;
  const refused: string[] = [];
  globalThis.fetch = (async (url: string | URL) => {
    if (!String(url).includes("geckoterminal")) return new Response(JSON.stringify({ code: 1, message: "OK", result: {} }));
    refused.push(String(url).match(/0x[0-9a-f]{40}/)![0]);
    return new Response("", { status: 429 });
  }) as typeof fetch;
  try { await createScamEnrichmentLoader({ prisma })(8453, [T1, T2]); } finally { globalThis.fetch = original; }
  assert.deepEqual([...new Set(refused)], [T1]);
});

test("a slow database does not hold the reading back: the verdicts are stored eight at a time, behind it", { timeout: 10_000 }, async (t) => {
  const many = Array.from({ length: 40 }, (_, i) => `0xccc${String(i).padStart(37, "0")}`);
  const stored: string[] = [];
  const writing: Array<() => void> = [];
  let most = 0;
  const createMany = ({ data: [row] }: any) => new Promise<void>((resolve) => {
    most = Math.max(most, writing.push(() => { stored.push(row.address); resolve(); }));
  });
  const { scan } = scansOf([], () => ({ is_honeypot: "1" }), () => "unknown", { prisma: { scamVerdict: { findMany: async () => [], createMany } } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reading = scan(many);
  while (!writing.length) await new Promise(setImmediate);
  t.mock.timers.tick(2_000);
  assert.equal((await reading).verdicts.size, 40);
  assert.deepEqual(stored, []);
  while (stored.length < 40) {
    writing.splice(0).forEach((done) => done());
    await new Promise(setImmediate);
  }
  assert.deepEqual(stored, many);
  assert.equal(most, 8);
});

test("a token whose bytecode there was no time to read is not stored as unknown", async (t) => {
  const many = Array.from({ length: 10 }, (_, i) => `0xccc${String(i).padStart(37, "0")}`);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const read: string[] = [];
  const { table, scan } = scansOf([], () => "unknown", () => "unknown", {
    bytecodeFetcher: async (_chainId: number, address: string) => { if (read.push(address) === 8) t.mock.timers.tick(10_000); return ""; },
  });
  await scan(many);
  assert.deepEqual(read, many.slice(0, 8));
  assert.deepEqual([...table.keys()], many.slice(0, 8));
});

test("a bytecode found harmless is not read again at every scan GoPlus stays silent for", async () => {
  const read: string[] = [];
  const { scan } = scansOf([], () => null, () => "unknown", {
    bytecodeFetcher: async (_chainId: number, address: string) => { read.push(address); return address === T1 ? "ERC20: transfer to the zero address" : null; },
  });
  await scan([T1, T2]);
  await scan([T1, T2]);
  assert.deepEqual(read, [T1, T2, T2], "T2 gave nothing to read: it is tried again");
});

test("classifyMaliciousBytecode handles Solidity string split by opcode padding", async () => {
  const split = "Blacklisted address canno_\u0000\u0012t sell tokens ... Invalid phantom amount";
  const { classifyMaliciousBytecode } = await import("./scam-enrichment.js");
  const verdict = classifyMaliciousBytecode(split);
  assert.equal(verdict?.isHoneypot, true);
  assert.equal(verdict?.isBlacklisted, true);
});

test("GoPlus omission + anti-sell phantom bytecode -> scam fallback persisted", async () => {
  setFlag(true);
  const { prisma, upserts } = makePrisma([]);
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => {
    if (String(url).includes("gopluslabs")) {
      return new Response(JSON.stringify({ code: 1, message: "OK", result: {} }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  try {
    const loader = createScamEnrichmentLoader({
      prisma,
      bytecodeFetcher: async () => "ERC20: Blacklisted address cannot sell tokens Invalid phantom amount Exceeds phantom balance",
    });
    const m = await loader(1, [ADDR]);
    assert.equal(m.get(ADDR)?.goPlus?.isHoneypot, true);
    assert.equal(m.get(ADDR)?.goPlus?.isBlacklisted, true);
    assert.equal(upserts.length, 1);
  } finally { globalThis.fetch = original; }
});

test("GoPlus failure -> no signal AND nothing persisted as clean", async () => {
  setFlag(true);
  const { prisma, upserts } = makePrisma([]);
  const original = globalThis.fetch;
  globalThis.fetch = (async () => Promise.reject(new Error("TLS dead"))) as typeof fetch;
  try {
    const loader = createScamEnrichmentLoader({ prisma });
    const m = await loader(1, [ADDR]);
    assert.equal(m.size, 0);
    assert.equal(upserts.length, 0); // fail-graceful, no fake-clean freeze
  } finally { globalThis.fetch = original; }
});

test("GT outage cannot cache a clean miss for 24h on a supported chain", async () => {
  setFlag(true);
  // First scan: empty DB, GT quota exhausted -> GT 429, GoPlus empty result.
  {
    const { prisma, upserts } = makePrisma([]);
    const original = globalThis.fetch;
    let gtCalls = 0;
    globalThis.fetch = (async (url: string | URL) => {
      if (String(url).includes("geckoterminal")) {
        gtCalls += 1;
        return new Response("", { status: 429 });
      }
      return new Response(JSON.stringify({ code: 1, message: "OK", result: {} }), { status: 200 }); // GoPlus: no data
    }) as typeof fetch;
    try {
      const loader = createScamEnrichmentLoader({ prisma });
      const m = await loader(8453, [ADDR]);
      assert.equal(m.size, 0, "no enrichment when both providers miss");
      const miss = upserts.find((u) => (u as any).create?.source === "miss");
      assert.equal(miss, undefined, "GT 429 must not persist a fake-clean miss for a supported chain");
      assert.ok(upserts.some((u) => (u as any).create?.source === "gt-miss"), "quota backoff remains bounded");
    } finally { globalThis.fetch = original; }
    assert.ok(gtCalls >= 1);
  }
  // A legacy fresh miss from before the fix must retry GT rather than hide a honeypot. GoPlus is asked too:
  // the row does not tell that it ever answered, and nothing is stored until it does.
  {
    const { prisma, upserts } = makePrisma([{ chainId: 480, address: ADDR, verdict: "clean", source: "miss", payload: null, updatedAt: new Date() }]);
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL) => {
      if (String(url).includes("geckoterminal")) {
        return new Response(JSON.stringify({ data: { attributes: { gt_score: 0, is_honeypot: true } } }), { status: 200 });
      }
      throw new Error("GoPlus down");
    }) as typeof fetch;
    try {
      const loader = createScamEnrichmentLoader({ prisma });
      const m = await loader(480, [ADDR]);
      assert.equal(m.get(ADDR)?.gt?.isHoneypot, true);
      assert.equal(upserts.length, 0);
    } finally { globalThis.fetch = original; }
  }
});

test("bytecode is never asked of an internal address", async () => {
  let asked = 0;
  const server = createServer((_req, res) => { asked++; res.end(JSON.stringify({ result: "0x6001" })); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  try {
    assert.equal(await createRpcBytecodeFetcher(() => [`http://127.0.0.1:${port}`])(1, ADDR), null);
    assert.equal(asked, 0);
  } finally { server.close(); }
});

test("a bytecode counts once two nodes agree on it", async () => {
  const code = (text: string) => "0x" + Buffer.from(text, "latin1").toString("hex");
  const answers: Record<string, unknown> = {
    "1.1.1.1": { result: code("lie") }, "1.0.0.1": { result: code("true") }, "8.8.8.8": { result: code("true") }, "8.8.4.4": { error: { code: 1 } }, "9.9.9.9": { result: "0x" }, "149.112.112.112": { result: "0x" },
  };
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: unknown) => Response.json(answers[new URL(String(url)).hostname])) as typeof fetch;
  const ask = (...hosts: string[]) => createRpcBytecodeFetcher(() => hosts.map((h) => `https://${h}`))(1, ADDR);
  try {
    assert.equal(await ask("1.0.0.1", "8.8.8.8"), "true");
    assert.equal(await ask("1.1.1.1", "1.0.0.1", "8.8.8.8"), "true", "the next nodes settle it");
    assert.equal(await ask("1.1.1.1", "1.0.0.1"), null, "no agreement: not read");
    assert.equal(await ask("1.0.0.1", "8.8.4.4"), null, "one answer of two: not read");
    assert.equal(await ask("1.0.0.1"), "true", "a chain with a single node");
    assert.equal(await ask("9.9.9.9", "149.112.112.112"), "", "no code there: read");
  } finally { globalThis.fetch = real; }
});

test("silent nodes neither hold a scan past its reading time nor keep the next ones from being asked", async () => {
  setFlag(true);
  const { prisma, upserts } = makePrisma([]);
  const real = globalThis.fetch;
  let silent = ["1.1.1.1"];
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const { hostname } = new URL(String(url));
    if (hostname.includes("gopluslabs")) return Response.json({ code: 1, result: {} });
    if (!silent.includes(hostname)) return Response.json({ result: "0x6001" });
    init?.signal?.throwIfAborted(); // as fetch does: no event comes for a signal already aborted
    return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
  }) as typeof fetch;
  const hosts = ["1.1.1.1", "1.0.0.1", "8.8.8.8", "8.8.4.4"];
  const alive = setInterval(() => {}, 1_000); // a time limit alone does not keep the process running, a server does
  const load = createScamEnrichmentLoader({ prisma, bytecodeFetcher: createRpcBytecodeFetcher(() => hosts.map((h) => `https://${h}`)) });
  try {
    await load(1, [ADDR]);
    assert.equal(upserts.length, 1, "read with the second pair");
    silent = hosts;
    const started = Date.now();
    await load(1, Array.from({ length: 20 }, (_, i) => "0x" + String(i + 10).repeat(20)));
    assert.ok(Date.now() - started < 3_000, `${Date.now() - started} ms`);
    assert.equal(upserts.length, 1);
  } finally { clearInterval(alive); globalThis.fetch = real; setFlag(false); }
});

test("a bytecode that could not be read settles nothing: the token is asked again", async () => {
  setFlag(true);
  const { prisma, upserts } = makePrisma([]);
  const real = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ code: 1, result: {} })) as typeof fetch;
  try {
    await createScamEnrichmentLoader({ prisma, bytecodeFetcher: async () => null })(1, [ADDR]);
    assert.equal(upserts.length, 0);
    await createScamEnrichmentLoader({ prisma, bytecodeFetcher: async () => "harmless" })(1, [ADDR]);
    assert.equal(upserts.length, 1);
  } finally { globalThis.fetch = real; setFlag(false); }
});
