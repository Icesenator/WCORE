// Run: node --import tsx --import ./set-test-env.js --test src/plugins/cex-sync-lock.test.ts
// Audit du 10/11, point 11 : deux synchronisations du meme compte CEX ne tournent plus ensemble.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { TEST_JWT_SECRET as JWT_SECRET } from "../test-secret.js";
import { app, prisma, sharedCache } from "../server.js";
import { CEX_SYNC_LOCK_TTL_MS, cexSyncLockKey } from "./cex.js";

const OWNER = "0x3700000000000000000000000000000000000003";

function authHeader(userId: string): { authorization: string } {
  const token = jwt.sign({ sub: userId, address: OWNER, type: "access" }, JWT_SECRET, { expiresIn: "1h" });
  return { authorization: `Bearer ${token}` };
}

async function freshAccount() {
  await prisma.user.deleteMany({ where: { address: OWNER } });
  const user = await prisma.user.create({ data: { address: OWNER } });
  // Unreadable credentials: a sync that gets past the lock fails at once, without any network call.
  const account = await prisma.cexAccount.create({
    data: { userId: user.id, provider: "binance", encryptedCredentials: "not-a-cipher", lastSyncStatus: "configured" },
  });
  return { user, account };
}

describe("CEX sync: one at a time per account", () => {
  before(async () => { await app.ready(); });
  after(async () => {
    await prisma.user.deleteMany({ where: { address: OWNER } });
    await app.close();
    await prisma.$disconnect();
  });

  test("a sync of an account that is already syncing is refused, and writes nothing", async () => {
    const { user, account } = await freshAccount();
    assert.equal(await sharedCache.add(cexSyncLockKey(account.id), "running", CEX_SYNC_LOCK_TTL_MS), true);
    try {
      const res = await app.inject({ method: "POST", url: `/api/cex/accounts/${account.id}/sync`, headers: authHeader(user.id) });
      assert.equal(res.statusCode, 409);
      assert.deepEqual(JSON.parse(res.payload), { error: "sync_failed", message: "sync_in_progress" });
      const after = await prisma.cexAccount.findUniqueOrThrow({ where: { id: account.id } });
      assert.equal(after.lastSyncStatus, "configured", "the running sync keeps the account to itself");
      assert.equal(await sharedCache.get(cexSyncLockKey(account.id)), "running", "the lock of the running sync is left alone");
    } finally {
      await sharedCache.delete(cexSyncLockKey(account.id));
    }
  });

  test("a sync that lost its lock writes nothing and leaves the newer lock alone", async () => {
    const { user } = await freshAccount();
    const created = await app.inject({ method: "POST", url: "/api/cex/accounts", headers: authHeader(user.id), payload: { provider: "bitpanda", apiKey: "test-api-key-0000" } });
    const id = (JSON.parse(created.payload) as { account: { id: string } }).account.id;
    const originalFetch = globalThis.fetch;
    // While the exchange answers, the lock expires and a newer sync takes it.
    globalThis.fetch = (async (input: unknown) => {
      if (String(input).endsWith("/v1/wallets")) await sharedCache.set(cexSyncLockKey(id), "newer", CEX_SYNC_LOCK_TTL_MS);
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }) as typeof fetch;
    try {
      const res = await app.inject({ method: "POST", url: `/api/cex/accounts/${id}/sync`, headers: authHeader(user.id) });
      assert.equal(res.statusCode, 409, res.payload.slice(0, 200));
      const account = await prisma.cexAccount.findUniqueOrThrow({ where: { id } });
      assert.equal(account.lastSyncStatus, "configured", "the stale sync records nothing");
      assert.equal(await sharedCache.get(cexSyncLockKey(id)), "newer");
    } finally {
      globalThis.fetch = originalFetch;
      await sharedCache.delete(cexSyncLockKey(id));
    }
  });

  test("the lock is released when a sync ends, even on failure", async () => {
    const { user, account } = await freshAccount();
    const res = await app.inject({ method: "POST", url: `/api/cex/accounts/${account.id}/sync`, headers: authHeader(user.id) });
    assert.equal(res.statusCode, 502, res.payload.slice(0, 200));
    assert.equal(await sharedCache.get(cexSyncLockKey(account.id)), undefined);
    const again = await app.inject({ method: "POST", url: `/api/cex/accounts/${account.id}/sync`, headers: authHeader(user.id) });
    assert.equal(again.statusCode, 502, "a new sync may start once the previous one is over");
  });
});
