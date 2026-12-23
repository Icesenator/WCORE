import assert from "node:assert/strict";
import { after, test } from "node:test";
import { PrismaClient } from "@wcore/db";
import { addReferralBonus } from "./index.js";

const prisma = new PrismaClient();
const address = (n: number) => `0x${(0x9fe0000 + n).toString(16).padStart(40, "0")}`;
const all = Array.from({ length: 61 }, (_, n) => address(n));
const clean = () => prisma.user.deleteMany({ where: { address: { in: all } } });

after(async () => { await clean(); await prisma.$disconnect(); });

// Each GM is recorded before its bonus is counted: the 21st to be recorded sees at least 21, however many come at once.
test("GMs of friends that arrive together do not exceed the bonuses of the day", async () => {
  await clean();
  const now = new Date();
  const referrer = await prisma.user.create({ data: { address: address(0) } });
  const friends = await Promise.all(all.slice(1).map((a) => prisma.user.create({ data: { address: a, referredById: referrer.id } })));
  await Promise.all(friends.map(async ({ id }) => {
    await prisma.user.update({ where: { id }, data: { lastGmDate: now } });
    await addReferralBonus(prisma, id, 10, now);
  }));
  const { referralEarnings } = await prisma.user.findUniqueOrThrow({ where: { id: referrer.id } });
  assert.ok(referralEarnings <= 20, `${referralEarnings} bonuses`);
});
