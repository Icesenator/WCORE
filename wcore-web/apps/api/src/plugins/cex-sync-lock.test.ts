// Run: node --import tsx --import ./set-test-env.js --test src/plugins/cex-sync-lock.test.ts
// Audit du 10/11, point 11 : deux synchronisations du meme compte CEX ne tournent plus ensemble.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { TEST_JWT_SECRET as JWT_SECRET } from "../test-secret.js";
import { app, prisma, sharedCache } from "../server.js";
import { CEX_SYNC_LOCK_TTL_MS, cexSyncLockKey, cexSyncPauseKey } from "./cex.js";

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

  test("an account just synced, or just refused by its exchange, is not asked again at once", async () => {
    const { user } = await freshAccount();
    const created = await app.inject({ method: "POST", url: "/api/cex/accounts", headers: authHeader(user.id), payload: { provider: "bitpanda", apiKey: "test-api-key-0000" } });
    const id = (JSON.parse(created.payload) as { account: { id: string } }).account.id;
    const pause = cexSyncPauseKey(user.id, "bitpanda");
    const originalFetch = globalThis.fetch;
    let calls = 0, up = false;
    globalThis.fetch = (async (url: string | URL | Request) => { if (String(url).includes("bitpanda")) calls++; return up ? new Response(JSON.stringify({ data: [] })) : new Response("no", { status: 401 }); }) as typeof fetch;
    const sync = () => app.inject({ method: "POST", url: `/api/cex/accounts/${id}/sync`, headers: authHeader(user.id) });
    try {
      assert.equal((await sync()).statusCode, 502);
      const asked = calls;
      assert.ok(asked > 0, "the exchange was called"); // only its calls count: the server probes its chain nodes meanwhile
      const again = await sync();
      assert.deepEqual([again.statusCode, JSON.parse(again.payload)], [429, { error: "sync_failed", message: "sync_too_soon" }]);
      assert.equal(calls, asked, "the exchange is not called during the pause");
      await sharedCache.delete(pause);
      up = true;
      assert.equal((await sync()).statusCode, 200);
      const done = calls;
      const quiet = await sync();
      assert.deepEqual([quiet.statusCode, JSON.parse(quiet.payload)], [200, { ok: true, rows: 0, totalEur: 0 }], "the fresh result is given again");
      assert.equal(calls, done);
    } finally {
      globalThis.fetch = originalFetch;
      await sharedCache.delete(pause);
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

  test("a newer sync committed during this one is not overwritten, even with the lock still held", async () => {
    const { user } = await freshAccount();
    const created = await app.inject({ method: "POST", url: "/api/cex/accounts", headers: authHeader(user.id), payload: { provider: "bitpanda", apiKey: "test-api-key-0000" } });
    const id = (JSON.parse(created.payload) as { account: { id: string } }).account.id;
    const newer = new Date("2026-01-02T00:00:00Z");
    const originalFetch = globalThis.fetch;
    // The exchange answers after another sync has committed: the gap between lock check and write.
    for (const answer of [200, 500]) {
      globalThis.fetch = (async (input: unknown) => {
        if (String(input).endsWith("/v1/wallets")) {
          await prisma.cexHolding.deleteMany({ where: { accountId: id } });
          await prisma.cexHolding.create({ data: { accountId: id, provider: "bitpanda", symbol: "KEPT", bucket: "spot", balance: 1, source: "test" } });
          await prisma.cexAccount.update({ where: { id }, data: { lastSyncAt: newer, lastSyncStatus: "ok" } });
          newer.setUTCMinutes(newer.getUTCMinutes() + 1);
          return new Response(JSON.stringify({ data: [] }), { status: answer });
        }
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }) as typeof fetch;
      await sharedCache.delete(cexSyncPauseKey(user.id, "bitpanda"));
      try {
        const res = await app.inject({ method: "POST", url: `/api/cex/accounts/${id}/sync`, headers: authHeader(user.id) });
        assert.equal(res.statusCode, answer === 200 ? 409 : 502, res.payload.slice(0, 200));
      } finally {
        globalThis.fetch = originalFetch;
      }
      const account = await prisma.cexAccount.findUniqueOrThrow({ where: { id } });
      assert.equal(account.lastSyncStatus, "ok", "the newer result stands");
      assert.equal(await prisma.cexHolding.count({ where: { accountId: id, symbol: "KEPT" } }), 1);
    }
  });

  test("the lock is released when a sync ends, even on failure", async () => {
    const { user, account } = await freshAccount();
    const res = await app.inject({ method: "POST", url: `/api/cex/accounts/${account.id}/sync`, headers: authHeader(user.id) });
    assert.equal(res.statusCode, 502, res.payload.slice(0, 200));
    assert.equal(await sharedCache.get(cexSyncLockKey(account.id)), undefined);
    await sharedCache.delete(cexSyncPauseKey(user.id, account.provider));
    const again = await app.inject({ method: "POST", url: `/api/cex/accounts/${account.id}/sync`, headers: authHeader(user.id) });
    assert.equal(again.statusCode, 502, "a new sync may start once the previous one is over");
  });
});
