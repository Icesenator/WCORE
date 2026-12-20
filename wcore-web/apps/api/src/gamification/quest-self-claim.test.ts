// Run: node --import tsx --test apps/api/src/gamification/quest-self-claim.test.ts
// P1-SEC-QUEST-SELF-CLAIM : un compte connecte ne peut pas se donner les points d'une quete.
import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { registerLeaderboardRoutes } from "./leaderboard.js";

function stubPrisma(writes: string[]) {
  const write = (name: string) => async () => { writes.push(name); return {}; };
  return {
    quest: { findMany: async () => [{ id: "q1", key: "first_scan", scoreReward: 10 }], findUnique: async () => ({ id: "q1", scoreReward: 10 }) },
    userQuest: { findMany: async () => [], findUnique: async () => null, create: write("userQuest.create"), createMany: write("userQuest.createMany") },
    user: { findMany: async () => [], findUnique: async () => ({ id: "u1", score: 0 }), update: write("user.update") },
    badge: { findMany: async () => [] },
    userBadge: { findMany: async () => [] },
  };
}

test("a signed-in user cannot claim a quest: the completion route no longer exists", async () => {
  const writes: string[] = [];
  const app = Fastify();
  app.addHook("onRequest", async (req) => { (req as unknown as { user: { id: string } }).user = { id: "u1" }; });
  await registerLeaderboardRoutes(app, stubPrisma(writes) as never, { PLATFORM_OWNER: { EVM: "0xowner", SVM: "owner" } });

  const claim = await app.inject({ method: "POST", url: "/api/quests/q1/complete" });
  assert.equal(claim.statusCode, 404);
  assert.deepEqual(writes, [], "no quest completion nor score change");

  const list = await app.inject({ method: "GET", url: "/api/quests" });
  assert.equal(list.statusCode, 200, "the quest list stays readable");
  assert.equal(list.json().quests[0].completed, false);
  await app.close();
});

test("the public quest list hides retired quests (daily_gm, whale_watch), signed in or not", async () => {
  const prisma = stubPrisma([]);
  prisma.quest.findMany = async () => [
    { id: "q1", key: "daily_gm", scoreReward: 10 },
    { id: "q2", key: "first_scan", scoreReward: 25 },
    { id: "q3", key: "multi_wallet", scoreReward: 30 },
    { id: "q4", key: "scan_10_chains", scoreReward: 50 },
    { id: "q5", key: "whale_watch", scoreReward: 100 },
  ];
  for (const signedIn of [false, true]) {
    const app = Fastify();
    if (signedIn) app.addHook("onRequest", async (req) => { (req as unknown as { user: { id: string } }).user = { id: "u1" }; });
    await registerLeaderboardRoutes(app, prisma as never, { PLATFORM_OWNER: { EVM: "0xowner", SVM: "owner" } });
    const list = await app.inject({ method: "GET", url: "/api/quests" });
    assert.deepEqual(list.json().quests.map((q: { key: string }) => q.key), ["first_scan", "multi_wallet", "scan_10_chains"]);
    await app.close();
  }
});
