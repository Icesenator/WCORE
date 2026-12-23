// Run: node --import tsx --test apps/api/test/account-limits.test.ts
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { TEST_JWT_SECRET as JWT_SECRET } from "../src/test-secret.js";
import { app, prisma } from "../src/server.js";
import { MAX_CUSTOM_TOKENS, MAX_LINKED_WALLETS, MAX_TICKETS_PER_DAY } from "../src/schemas.js";
import { profileInclude } from "../src/auth.js";

const ADDRESS = "0xacc0000000000000000000000000000000000001";
const contractOf = (i: number) => `0x${i.toString(16).padStart(40, "0")}`;

describe("limits per account", () => {
  let userId: string;
  const post = (url: string, payload: Record<string, unknown>) => app.inject({
    method: "POST", url, payload,
    headers: { authorization: `Bearer ${jwt.sign({ sub: userId, address: ADDRESS, type: "access" }, JWT_SECRET, { expiresIn: "1h" })}` },
  });

  before(async () => {
    await app.ready();
    await prisma.user.deleteMany({ where: { address: ADDRESS } });
    userId = (await prisma.user.create({ data: { address: ADDRESS } })).id;
  });
  after(async () => {
    await prisma.ticket.deleteMany({ where: { userId } });
    await prisma.customToken.deleteMany({ where: { userId } });
    await prisma.linkedWallet.deleteMany({ where: { userId } });
    await prisma.user.deleteMany({ where: { id: userId } });
  });

  test("linked wallets stop at the limit, and an existing one is still found", async () => {
    await prisma.linkedWallet.createMany({ data: Array.from({ length: MAX_LINKED_WALLETS - 1 }, (_, i) => ({ userId, address: contractOf(i + 1), chainType: "EVM" as const, verificationStatus: "UNSIGNED" as const })) });
    assert.equal((await post("/api/wallets", { address: contractOf(5000), mode: "view_only" })).statusCode, 200);
    const refused = await post("/api/wallets", { address: contractOf(5001), mode: "view_only" });
    assert.equal(refused.statusCode, 409);
    assert.equal(refused.json().error, "too_many_wallets");
    assert.equal((await post("/api/wallets", { address: contractOf(5000), mode: "view_only" })).statusCode, 200);
    assert.equal(await prisma.linkedWallet.count({ where: { userId } }), MAX_LINKED_WALLETS);
  });

  test("custom tokens stop at the number a scan reads", async () => {
    await prisma.customToken.createMany({ data: Array.from({ length: MAX_CUSTOM_TOKENS - 1 }, (_, i) => ({ userId, contract: contractOf(i + 1), chainType: "EVM" as const })) });
    assert.equal((await post("/api/custom-tokens", { contract: contractOf(6000) })).statusCode, 200);
    const refused = await post("/api/custom-tokens", { contract: contractOf(6001) });
    assert.equal(refused.statusCode, 409);
    assert.equal(refused.json().error, "too_many_tokens");
    assert.equal(await prisma.customToken.count({ where: { userId } }), MAX_CUSTOM_TOKENS);
  });

  test("tickets stop at the daily limit, and older ones do not count", async () => {
    const ticket = { title: "t", description: "d", type: "bug" };
    await prisma.ticket.createMany({ data: Array.from({ length: MAX_TICKETS_PER_DAY }, () => ({ ...ticket, userId, createdAt: new Date(Date.now() - 25 * 3600_000) })) });
    for (let i = 0; i < MAX_TICKETS_PER_DAY; i++) assert.equal((await post("/api/tickets", ticket)).statusCode, 200);
    const refused = await post("/api/tickets", ticket);
    assert.equal(refused.statusCode, 429);
    assert.equal(refused.json().error, "too_many_tickets");
  });

  test("a profile seen by someone else reads neither the wallets nor the scans", () => {
    assert.deepEqual(Object.keys(profileInclude(false)), ["badges"]);
    const own = profileInclude(true);
    assert.ok("wallets" in own && "scans" in own);
    assert.equal(JSON.stringify(own).includes("result"), false, "the stored result is never read for a profile");
    assert.ok(own.scans && "select" in own.scans);
  });
});
