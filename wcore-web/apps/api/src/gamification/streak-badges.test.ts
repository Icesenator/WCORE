import { test } from "node:test";
import assert from "node:assert/strict";
import { checkStreakBadges } from "./index.js";

type Tx = Parameters<typeof checkStreakBadges>[0];

// A fake client whose badge insert fails with a non-duplicate error (skipDuplicates already
// absorbs duplicates, so any error reaching the catch is something else).
function failingTx(): { tx: Tx; inserts: number } {
  const state = { inserts: 0 };
  const tx = {
    badge: { findUnique: async ({ where }: { where: { key: string } }) => ({ id: `badge-${where.key}` }) },
    userBadge: { createMany: async () => { state.inserts++; throw new Error("connection reset during insert"); } },
  } as unknown as Tx;
  return { tx, get inserts() { return state.inserts; } } as { tx: Tx; inserts: number };
}

test("inside a GM transaction, a badge insert failure is rethrown with its real cause (audit 19/11)", async () => {
  const f = failingTx();
  await assert.rejects(checkStreakBadges(f.tx, "user-1", 7, { inTransaction: true }), /connection reset during insert/);
  assert.equal(f.inserts, 1);
});

test("outside a transaction (free GM), the same failure stays non-fatal for every badge", async () => {
  const f = failingTx();
  const original = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
  try {
    await checkStreakBadges(f.tx, "user-1", 30);
  } finally {
    console.error = original;
  }
  assert.equal(f.inserts, 2, "streak_7 and streak_30 both attempted");
  assert.equal(logged.length, 2);
});


test("a duplicate badge is absorbed by skipDuplicates, inside the transaction too", async () => {
  const calls: Array<{ skipDuplicates?: boolean }> = [];
  const tx = {
    badge: { findUnique: async () => ({ id: "badge" }) },
    // What Prisma answers for a badge the user already has: no row written, no error.
    userBadge: { createMany: async (args: { skipDuplicates?: boolean }) => { calls.push(args); return { count: 0 }; } },
  } as unknown as Tx;
  await checkStreakBadges(tx, "user-1", 30, { inTransaction: true });
  assert.deepEqual(calls.map((c) => c.skipDuplicates), [true, true]);
});
