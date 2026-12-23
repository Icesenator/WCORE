// Run: node --import tsx --test apps/api/src/gamification/gm-my-contracts-route.test.ts
// P3-REL-SENTINEL-SUITES (point 3) : le parcours de retrait passe par la vraie route /api/gm/my-contracts,
// avec une base et des lectures de solde simulées, pas seulement par les fonctions pures.
import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { registerGmContractsRoutes } from "./gm-contracts.js";

const OWNER_EVM = "0x00000000000000000000000000000000000000aa";
const USER = "0x1000000000000000000000000000000000000001";
const C1 = "0x2000000000000000000000000000000000000001";
const C2 = "0x2000000000000000000000000000000000000002";

type Row = { id: string; chainKey: string; contractAddress: string; createdAt: Date; creatorAddress?: string | null };

async function buildApp(opts: { userAddress: string; owned: Row[]; all?: Row[]; balances: Record<string, { creatorBalance: string; platformBalance: string }>; batchCalls?: string[] }) {
  const prisma = {
    user: { findUnique: async () => ({ address: opts.userAddress }) },
    gmContract: {
      findMany: async (args: { where?: unknown }) => (args?.where ? opts.owned : opts.all ?? []),
    },
  };
  const app = Fastify();
  app.addHook("onRequest", async (req) => { (req as unknown as { user: { id: string } }).user = { id: "u1" }; });
  await registerGmContractsRoutes(app, prisma as never, {
    prisma: prisma as never,
    getChainRpcs: () => undefined,
    rpcFetch: async () => ({}),
    FACTORIES: {},
    CONTRACT_DEPLOYED_EVENT: "0x00",
    extractDeployedContractAddresses: () => [],
    readGmContractBalances: async () => ({ creatorBalance: "0", platformBalance: "0" }),
    readGmContractBalancesBatch: async (chainKey, contracts) => {
      opts.batchCalls?.push(chainKey);
      const map = new Map<string, { creatorBalance: string; platformBalance: string }>();
      for (const c of contracts) {
        const b = opts.balances[c.contractAddress];
        if (b) map.set(c.contractAddress, b);
      }
      return map;
    },
    PLATFORM_OWNER: { EVM: OWNER_EVM, SVM: "owner" },
  } as never);
  return app;
}

const at = new Date("2026-12-01T00:00:00Z");

test("my-contracts: refuses an anonymous caller", async () => {
  const app = Fastify();
  await registerGmContractsRoutes(app, {} as never, { PLATFORM_OWNER: { EVM: OWNER_EVM, SVM: "o" } } as never);
  const res = await app.inject({ method: "GET", url: "/api/gm/my-contracts" });
  assert.equal(res.statusCode, 401);
  await app.close();
});

test("my-contracts: a creator sees the tips left on their contracts, read once per chain", async () => {
  const batchCalls: string[] = [];
  const app = await buildApp({
    userAddress: USER,
    owned: [
      { id: "a", chainKey: "base", contractAddress: C1, createdAt: at, creatorAddress: USER },
      { id: "b", chainKey: "base", contractAddress: C2, createdAt: at, creatorAddress: USER },
    ],
    balances: { [C1]: { creatorBalance: "5000", platformBalance: "100" }, [C2]: { creatorBalance: "0", platformBalance: "0" } },
    batchCalls,
  });
  const res = await app.inject({ method: "GET", url: "/api/gm/my-contracts" });
  assert.equal(res.statusCode, 200);
  const rows = res.json().contracts as Array<{ id: string; creatorBalance: string; platformBalance: string; role: string }>;
  assert.equal(rows.length, 2);
  const first = rows.find((r) => r.id === "a");
  assert.equal(first?.creatorBalance, "5000");
  assert.equal(first?.platformBalance, "0", "a creator never sees the platform share");
  assert.deepEqual(batchCalls, ["base"], "one batched read per chain");
  await app.close();
});

test("my-contracts: the platform owner only keeps rows that hold something to withdraw", async () => {
  const app = await buildApp({
    userAddress: OWNER_EVM,
    owned: [],
    all: [
      { id: "full", chainKey: "base", contractAddress: C1, createdAt: at },
      { id: "empty", chainKey: "base", contractAddress: C2, createdAt: at },
    ],
    balances: { [C1]: { creatorBalance: "0", platformBalance: "700" }, [C2]: { creatorBalance: "0", platformBalance: "0" } },
  });
  const res = await app.inject({ method: "GET", url: "/api/gm/my-contracts" });
  const rows = res.json().contracts as Array<{ id: string; platformBalance: string; role: string }>;
  assert.deepEqual(rows.map((r) => r.id), ["full"]);
  assert.equal(rows[0]?.platformBalance, "700");
  assert.equal(rows[0]?.role, "platform");
  await app.close();
});

test("my-contracts: an unreadable balance comes back as 0 and the contract stays listed", async () => {
  const app = await buildApp({
    userAddress: USER,
    owned: [{ id: "a", chainKey: "base", contractAddress: C1, createdAt: at, creatorAddress: USER }],
    balances: {},
  });
  const res = await app.inject({ method: "GET", url: "/api/gm/my-contracts" });
  const rows = res.json().contracts as Array<{ id: string; creatorBalance: string }>;
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.creatorBalance, "0");
  await app.close();
});

test("random: the chains a wallet can pay on are read for the signed-in wallet, once in five minutes", async () => {
  const app = Fastify();
  app.addHook("onRequest", async (req) => { (req as unknown as { user: { id: string; address: string } }).user = { id: "u1", address: USER }; });
  const row = { id: "c1", chainKey: "BASE", contractAddress: C1, creatorAddress: null };
  await registerGmContractsRoutes(app, { gmContract: { findMany: async () => [row] }, onchainGm: { findMany: async () => [] } } as never, {
    getChainRpcs: () => ["https://1.1.1.1"], PLATFORM_OWNER: { EVM: OWNER_EVM, SVM: "o" }, nativePriceUsd: async () => 3000,
  } as never);
  const asked: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    if (init?.body) asked.push(JSON.parse(init.body).params[0]);
    return Response.json(init?.body ? { result: "0xde0b6b3a7640000" } : {});
  }) as typeof fetch;
  try {
    for (let i = 0; i < 3; i++) assert.equal((await app.inject({ url: `/api/gm/random?address=${C2}` })).json().contractAddress, C1);
  } finally { globalThis.fetch = real; }
  assert.deepEqual(asked, [USER]);
  await app.close();
});

test("random: each creator has one chance per chain, however many contracts", async (t) => {
  const many = Array.from({ length: 9 }, (_, i) => ({ id: `m${i}`, chainKey: "BASE", contractAddress: `0x300000000000000000000000000000000000000${i}`, creatorAddress: OWNER_EVM }));
  const one = { id: "one", chainKey: "BASE", contractAddress: C1, creatorAddress: C2 };
  const elsewhere = { id: "two", chainKey: "OPTIMISM", contractAddress: C2, creatorAddress: C2 };
  const pick = async (rows: unknown[], draw: number, url: string, address?: string) => {
    const app = Fastify();
    if (address) app.addHook("onRequest", async (req) => { (req as unknown as { user: { id: string; address: string } }).user = { id: "u1", address }; });
    await registerGmContractsRoutes(app, { gmContract: { findMany: async () => rows }, onchainGm: { findMany: async () => [] } } as never, {
      getChainRpcs: () => ["https://1.1.1.1"], PLATFORM_OWNER: { EVM: OWNER_EVM, SVM: "o" },
      nativePriceUsd: async (chainKey: string) => (chainKey === "BASE" ? 3000 : null),
    } as never);
    t.mock.method(globalThis, "fetch", async () => Response.json({ result: "0xde0b6b3a7640000" }));
    t.mock.method(Math, "random", () => draw);
    const { contractAddress } = (await app.inject({ url })).json();
    t.mock.restoreAll();
    await app.close();
    return contractAddress;
  };
  assert.equal(await pick([one, ...many], 0.49, "/api/gm/random?chain=base"), C1);
  assert.notEqual(await pick([one, ...many], 0.51, "/api/gm/random?chain=base"), C1);
  assert.equal(await pick([elsewhere, one, ...many], 0.49, `/api/gm/random?address=${USER}`, USER), C1, "the same from the header button, on the chains the wallet can pay on");
  assert.equal(await pick([elsewhere], 0, `/api/gm/random?address=${USER}`, USER), C2, "no chain the wallet can pay on: a contract all the same");
  assert.equal(await pick([...many, one, elsewhere], 0.34, "/api/gm/random"), C1, "a contract on another chain is another chance");
  assert.equal(await pick([...many, one, elsewhere], 0.67, "/api/gm/random"), C2);
});

test("has-deployed: one search of the chain for requests that arrive together, or within a minute", async () => {
  let lists = 0;
  const app = Fastify();
  app.addHook("onRequest", async (req) => { (req as unknown as { user: { id: string; address: string } }).user = { id: "u1", address: USER }; });
  await registerGmContractsRoutes(app, { gmContract: { count: async () => 0 } } as never, {
    getChainRpcs: () => ["https://203.0.113.10"],
    rpcFetch: async (_rpcs: string[], body: { method: string; params?: Array<{ data?: string }> }) => {
      if (body.method === "eth_blockNumber") return { result: "0x10" };
      if (body.params?.[0]?.data === "0x18d3ce96") { lists++; return { result: "0x" + "20".padStart(64, "0") + "0".repeat(64) }; }
      return {};
    },
    PLATFORM_OWNER: { EVM: OWNER_EVM, SVM: "o" },
  } as never);
  const ask = async () => (await app.inject({ url: "/api/gm/has-deployed?chain=BASE" })).json();
  assert.deepEqual(await Promise.all([ask(), ask(), ask()]), Array(3).fill({ hasDeployed: false, contractCount: 0 }));
  await ask();
  assert.equal(lists, 1);
  await app.close();
});
