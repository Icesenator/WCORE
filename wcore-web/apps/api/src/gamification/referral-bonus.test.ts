import assert from "node:assert/strict";
import { test } from "node:test";
import { addReferralBonus } from "./index.js";

test("a referrer earns 10% from the first 20 friends of the day", async () => {
  const gain = async (activeToday: number, points = 100) => {
    let bonus = 0;
    let counted: unknown;
    const prisma = {
      user: {
        findUnique: async () => ({ referredById: "referrer" }),
        count: async ({ where }: { where: unknown }) => { counted = where; return activeToday; },
        update: async ({ data }: { data: { score: { increment: number } } }) => { bonus += data.score.increment; },
      },
    };
    await addReferralBonus(prisma as never, "friend", points, new Date("2026-12-23T18:00:00Z"));
    assert.deepEqual(counted, { referredById: "referrer", lastGmDate: { gte: new Date("2026-12-23T00:00:00Z") } });
    return bonus;
  };
  assert.equal(await gain(1), 10);
  assert.equal(await gain(1, 5), 1);
  assert.equal(await gain(20), 10);
  assert.equal(await gain(21), 0);
});
