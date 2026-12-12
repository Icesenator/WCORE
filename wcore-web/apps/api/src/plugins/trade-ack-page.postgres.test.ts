// Real PostgreSQL proof of the private page's "Trade fait" store: the truth table through the real rows, the {category, occurrence}
// couple, provenance (`src`), the purge, and forced interleavings with the ntfy button and the workbook's take under the SAME
// advisory lock. Runs in CI against the test database (DATABASE_URL); skipped when none is configured.
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { PrismaClient } from "@wcore/db";
import { createPrismaNotifyAdmission, handleNotify } from "./gsheet-notify.js";
import {
  ACK_MAX_AGE_MS, ACK_TAKE_MAX_AGE_MS, ackExpiry, ackKey, createPrismaAckStore, createPrismaPageAckStore, rebalanceNotifyKey,
  type AckCategory,
} from "./gsheet-trade-ack.js";

const databaseUrl = process.env.DATABASE_URL;
const LOCK_KEY = 74_210_612; // the advisory lock shared by the ntfy button, the workbook's take and the page (gsheet-trade-ack.ts)
const T0 = Date.now();
const topic = "wcore-test-topic-" + randomUUID().replace(/-/g, "").slice(0, 12);
const occ = (n: string) => "OCC-" + n + "-" + randomUUID().replace(/-/g, "").slice(0, 10);

function clock(start: number = T0) {
  let t = start;
  return { now: () => t, set: (v: number) => { t = v; }, advance: (ms: number) => { t += ms; } };
}

async function reset(prisma: PrismaClient): Promise<void> {
  await prisma.opsEvent.deleteMany({ where: { type: { in: ["trade_ack", "ntfy_notify"] } } });
}

/** A notification row as the relay writes it once ntfy confirmed the send (with the data kept for the page). */
async function seedNotification(
  prisma: PrismaClient, category: AckCategory, occurrence: string,
  opts: { sentAt?: number; state?: "sent" | "pending"; complete?: boolean; expiry?: number } = {},
): Promise<number> {
  const sentAt = opts.sentAt ?? T0;
  const expiry = opts.expiry ?? ackExpiry(sentAt);
  const base = { h: rebalanceNotifyKey(topic, category, occurrence), s: opts.state ?? "sent" };
  await prisma.opsEvent.create({
    data: { type: "ntfy_notify", severity: "info", message: "", createdAt: new Date(sentAt), data: opts.complete === false ? base : { ...base, c: category, o: occurrence, e: expiry } },
  });
  return expiry;
}

async function ackRows(prisma: PrismaClient) {
  return (await prisma.opsEvent.findMany({ where: { type: "trade_ack" }, select: { data: true, createdAt: true } })).map((r) => ({ data: r.data as Record<string, unknown>, createdAt: r.createdAt }));
}

test("pending lists only complete, sent, unexpired, unacknowledged notifications, as couples", { skip: !databaseUrl }, async () => {
  const prisma = new PrismaClient();
  const c = clock();
  try {
    await reset(prisma);
    const page = createPrismaPageAckStore(prisma, topic, c.now);
    const a = occ("A"), b = occ("B"), d = occ("D"), e = occ("E"), f = occ("F");
    await seedNotification(prisma, "crypto", a);                                        // listed
    await seedNotification(prisma, "action", b, { expiry: ackExpiry(T0) - 13 * 3600 }); // link already expired (sent 13 h ago)
    await seedNotification(prisma, "crypto", d, { state: "pending" });                   // never confirmed sent
    await seedNotification(prisma, "action", e, { complete: false });                    // an older row: no category, occurrence, expiry kept
    await seedNotification(prisma, "crypto", f);                                         // already acknowledged (fresh)
    await createPrismaAckStore(prisma, c.now).record(ackKey(topic, "crypto", f), "crypto", rebalanceNotifyKey(topic, "crypto", f), f);
    await seedNotification(prisma, "crypto", a); // the same couple stored twice: listed once
    const list = await page.pending();
    assert.ok(list);
    assert.deepEqual(list.map((x) => `${x.category}:${x.occurrence}`), [`crypto:${a}`]);
    assert.deepEqual(Object.keys(list[0]!).sort(), ["category", "expiresAt", "notifiedAt", "occurrence"], "no amount, symbol or platform in the answer");
  } finally {
    await reset(prisma);
    await prisma.$disconnect();
  }
});

test("mark follows the truth table on real rows, to the second", { skip: !databaseUrl }, async () => {
  const prisma = new PrismaClient();
  const c = clock();
  try {
    await reset(prisma);
    const page = createPrismaPageAckStore(prisma, topic, c.now);
    const button = createPrismaAckStore(prisma, c.now);
    const o = occ("T");
    const expiry = await seedNotification(prisma, "crypto", o);
    assert.equal(await page.mark("crypto", o), "recorded", "no acknowledgement: created");
    assert.equal(await page.mark("crypto", o), "duplicate", "a fresh acknowledgement: no-op");
    assert.deepEqual((await page.pending())?.map((x) => x.occurrence), [], "an acknowledged notification is not listed");

    // exactly 2 h: still fresh (what take still considers takeable); 2 h + 1 s: revivable and listed again
    c.set(T0 + ACK_TAKE_MAX_AGE_MS);
    assert.equal(await page.mark("crypto", o), "duplicate", "2 h pile");
    c.set(T0 + ACK_TAKE_MAX_AGE_MS + 1000);
    assert.deepEqual((await page.pending())?.map((x) => x.occurrence), [o], "2 h + 1 s: listed again");
    assert.equal(await page.mark("crypto", o), "recorded", "an expired, never taken acknowledgement is revived");
    assert.equal((await ackRows(prisma)).length, 1, "one row, revived in place");

    // taken: never revived, never re-armed
    assert.deepEqual(await createPrismaAckStore(prisma, c.now).take(), [{ category: "crypto", occurrence: o }]);
    c.advance(ACK_TAKE_MAX_AGE_MS + 5000);
    assert.equal(await page.mark("crypto", o), "duplicate", "taken: a no-op for good");
    assert.deepEqual((await page.pending())?.map((x) => x.occurrence), []);

    // the original link expiry: refused after it, even when the acknowledgement was already taken
    c.set(expiry * 1000);
    const o2 = occ("U");
    const e2 = await seedNotification(prisma, "action", o2, { sentAt: expiry * 1000 - ACK_MAX_AGE_MS + 5000 });
    assert.equal(await page.mark("action", o2), "recorded", "exactly at the expiry second: allowed");
    assert.equal(await button.take().then((r) => r?.length), 1);
    c.set(e2 * 1000 + 1000);
    assert.equal(await page.mark("action", o2), "refused", "expiry + 1 s: refused although taken");
    assert.equal(await page.mark("action", occ("never")), "refused", "unknown occurrence");
    assert.equal(await page.mark("crypto", o2), "refused", "right occurrence, wrong category");
  } finally {
    await reset(prisma);
    await prisma.$disconnect();
  }
});

test("the couple {category, occurrence} is the key: two notifications sharing an occurrence never touch each other", { skip: !databaseUrl }, async () => {
  const prisma = new PrismaClient();
  const c = clock();
  try {
    await reset(prisma);
    const page = createPrismaPageAckStore(prisma, topic, c.now);
    const shared = occ("S");
    await seedNotification(prisma, "crypto", shared);
    await seedNotification(prisma, "action", shared);
    assert.equal((await page.pending())?.length, 2);
    assert.equal(await page.mark("crypto", shared), "recorded");
    assert.deepEqual((await page.pending())?.map((x) => x.category), ["action"], "the other category is still pending");
    assert.equal(await page.mark("crypto", shared), "duplicate");
    assert.equal(await page.mark("action", shared), "recorded", "the acknowledgement of one never covers the other");
    assert.equal((await ackRows(prisma)).length, 2);
    const taken = await createPrismaAckStore(prisma, c.now).take();
    assert.deepEqual((taken ?? []).map((x) => x.category).sort(), ["action", "crypto"]);
  } finally {
    await reset(prisma);
    await prisma.$disconnect();
  }
});

test("provenance: src is kept by take, replaced by a revival from the other side; purge touches only untaken page rows", { skip: !databaseUrl }, async () => {
  const prisma = new PrismaClient();
  const c = clock();
  try {
    await reset(prisma);
    const page = createPrismaPageAckStore(prisma, topic, c.now);
    const button = createPrismaAckStore(prisma, c.now);
    const [p1, p2, p3, n1] = [occ("P1"), occ("P2"), occ("P3"), occ("N1")];
    for (const o of [p1, p2, p3, n1]) await seedNotification(prisma, "crypto", o);

    assert.equal(await page.mark("crypto", p1), "recorded");
    let rows = await ackRows(prisma);
    assert.deepEqual(Object.keys(rows[0]!.data).sort(), ["c", "h", "o", "src", "taken"]);
    assert.equal(rows[0]!.data.src, "page");

    // take MERGES: the provenance and the occurrence survive it
    assert.equal((await button.take())?.length, 1);
    rows = await ackRows(prisma);
    assert.deepEqual(Object.keys(rows[0]!.data).sort(), ["c", "h", "o", "src", "taken"]);
    assert.equal(rows[0]!.data.taken, true);
    assert.equal(rows[0]!.data.src, "page");

    // the ntfy button's own acknowledgement keeps the historical four keys (no src)
    assert.equal(await button.record(ackKey(topic, "crypto", n1), "crypto", rebalanceNotifyKey(topic, "crypto", n1), n1), "recorded");
    rows = await ackRows(prisma);
    const ntfyRow = rows.find((r) => r.data.o === n1)!;
    assert.deepEqual(Object.keys(ntfyRow.data).sort(), ["c", "h", "o", "taken"]);

    // purge: only a page row that was NOT taken
    assert.equal(await page.mark("crypto", p2), "recorded");      // untaken page row
    assert.equal(await page.mark("crypto", p3), "recorded");      // will be revived by the button below
    c.advance(ACK_TAKE_MAX_AGE_MS + 1000);
    assert.equal(await button.record(ackKey(topic, "crypto", p3), "crypto", rebalanceNotifyKey(topic, "crypto", p3), p3), "recorded", "the button revives the expired page acknowledgement");
    const p3Row = (await ackRows(prisma)).find((r) => r.data.o === p3)!;
    assert.equal(p3Row.data.src, undefined, "a revival from the ntfy side replaces src");
    assert.equal(await page.purgeUntakenPageAcks(), 1, "only the untaken page row (p2) is purged");
    const left = (await ackRows(prisma)).map((r) => String(r.data.o)).sort();
    assert.deepEqual(left, [p1, n1, p3].sort(), "taken page row, button row and revived row all survive");
  } finally {
    await reset(prisma);
    await prisma.$disconnect();
  }
});

/** Holds the common advisory lock until released: everything started meanwhile queues behind it (forced contention). */
async function holdLock(prisma: PrismaClient): Promise<{ release: () => void; held: Promise<void> }> {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let ready: () => void = () => undefined;
  const acquired = new Promise<void>((resolve) => { ready = resolve; });
  const held = prisma.$transaction(async (tx) => {
    await tx.$queryRawUnsafe("SELECT true AS locked FROM pg_advisory_xact_lock($1)", LOCK_KEY);
    ready();
    await gate;
  }, { timeout: 30_000, maxWait: 30_000 });
  await acquired;
  return { release, held };
}

test("forced interleavings under the common lock: mark+mark, mark+ntfy button, mark+take deliver one acknowledgement once", { skip: !databaseUrl }, async () => {
  const holder = new PrismaClient();
  const a = new PrismaClient();
  const b = new PrismaClient();
  try {
    for (let round = 0; round < 4; round++) {
      await reset(a);
      const o = occ("R" + round);
      await seedNotification(a, "crypto", o);
      const pageA = createPrismaPageAckStore(a, topic), pageB = createPrismaPageAckStore(b, topic);
      const buttonA = createPrismaAckStore(a), buttonB = createPrismaAckStore(b);
      const key = ackKey(topic, "crypto", o), nk = rebalanceNotifyKey(topic, "crypto", o);

      const lock = await holdLock(holder);
      let settled = 0;
      const track = <T,>(p: Promise<T>) => p.then((v) => { settled++; return v; });
      // Everything starts while the lock is held: the critical sections then run strictly one after the other, in an order the
      // database chooses, with all the competing operations really waiting at the same moment.
      const marks = [track(pageA.mark("crypto", o)), track(pageB.mark("crypto", o)), track(pageA.mark("crypto", o))];
      const taps = [track(buttonA.record(key, "crypto", nk, o)), track(buttonB.record(key, "crypto", nk, o))];
      const takes = [track(buttonA.take()), track(buttonB.take()), track(buttonA.take())];
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(settled, 0, "nothing proceeds while the common lock is held (page, button and take share it)");
      lock.release();
      await lock.held;
      const markResults = await Promise.all(marks);
      const tapResults = await Promise.all(taps);
      const delivered = (await Promise.all(takes)).flatMap((t) => t ?? []);
      const lateTake = (await buttonA.take()) ?? [];

      const created = [...markResults, ...tapResults].filter((r) => r === "recorded").length;
      assert.equal(created, 1, `round ${round}: exactly one creation among page marks and button taps`);
      assert.equal((await ackRows(a)).length, 1, "one row for the occurrence");
      assert.equal(delivered.length + lateTake.length, 1, `round ${round}: the acknowledgement is taken exactly once`);
      assert.equal((await ackRows(a))[0]!.data.taken, true);
      assert.equal(await pageA.mark("crypto", o), "duplicate", "taken: later marks are no-ops");
    }
  } finally {
    await reset(a);
    await holder.$disconnect();
    await a.$disconnect();
    await b.$disconnect();
  }
});

test("end to end with the real notification path: notify -> button -> take -> duplicate ; notify -> page -> take once", { skip: !databaseUrl }, async () => {
  const prisma = new PrismaClient();
  try {
    await reset(prisma);
    const page = createPrismaPageAckStore(prisma, topic);
    const button = createPrismaAckStore(prisma);
    const notify = (category: AckCategory, occurrence: string) => handleNotify(
      { event: "strat_rebalance", category, occurrence, sell: { symbol: "AAA" }, buy: { symbol: "BBB" } },
      {
        topic, ackBaseUrl: "https://api.example.test", admit: createPrismaNotifyAdmission(prisma, 20),
        fetchImpl: (async () => new Response("ok", { status: 200 })) as unknown as typeof fetch,
      },
    );
    const viaButton = occ("EB"), viaPage = occ("EP");
    assert.equal((await notify("crypto", viaButton)).status, 200);
    assert.equal((await notify("action", viaPage)).status, 200);

    // The real notify wrote the data the page needs, in the same row, with the expiry of the link that was sent.
    const rows = await prisma.opsEvent.findMany({ where: { type: "ntfy_notify" }, select: { data: true } });
    for (const r of rows) {
      const d = r.data as { c?: string; o?: string; e?: number; s?: string };
      assert.equal(d.s, "sent");
      assert.ok(d.c && d.o && typeof d.e === "number");
      assert.ok(Math.abs(d.e - ackExpiry(Date.now())) <= 5, "expiry = sent time + 12 h");
    }
    assert.deepEqual((await page.pending())?.map((x) => x.occurrence).sort(), [viaButton, viaPage].sort());

    // 1. notify -> acknowledged by the button -> the page no longer lists it -> take -> a later page mark is a duplicate
    assert.equal(await button.record(ackKey(topic, "crypto", viaButton), "crypto", rebalanceNotifyKey(topic, "crypto", viaButton), viaButton), "recorded");
    assert.deepEqual((await page.pending())?.map((x) => x.occurrence), [viaPage]);
    assert.equal(await page.mark("crypto", viaButton), "duplicate");
    // 2. notify -> acknowledged by the page -> the button's tap is a duplicate -> take delivers BOTH, once each
    assert.equal(await page.mark("action", viaPage), "recorded");
    assert.equal(await button.record(ackKey(topic, "action", viaPage), "action", rebalanceNotifyKey(topic, "action", viaPage), viaPage), "duplicate");
    const taken = await button.take();
    assert.deepEqual((taken ?? []).map((x) => `${x.category}:${x.occurrence}`).sort(), [`action:${viaPage}`, `crypto:${viaButton}`].sort());
    assert.deepEqual(await button.take(), [], "nothing is delivered twice");
    assert.equal(await page.mark("action", viaPage), "duplicate");
    assert.deepEqual((await page.pending())?.length, 0);
  } finally {
    await reset(prisma);
    await prisma.$disconnect();
  }
});
