import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";
import { registerGmOnchainRoutes } from "./gm-onchain.js";

const USER = "0x17d518736ee9341dcdc0a2498e013d33cfcdd080";
const USER2 = "0x27d518736ee9341dcdc0a2498e013d33cfcdd081";
const CONTRACT = "0xc9fd9b0b3936916b12a91bacd2267a8750cd99ad";

function topicAddress(address: string): string {
  return `0x${"0".repeat(24)}${address.slice(2).toLowerCase()}`;
}

type MockUser = { id: string; address: string };

function buildApp(opts: { user?: MockUser | undefined } = {}): FastifyInstance {
  const app = Fastify();
  // Fastify expects `req.user` to be a decorated property. Mirror what
  // authPlugin does so the GM handlers can read it without importing JWT.
  app.decorateRequest("user", undefined);
  if (opts.user) {
    const user = opts.user;
    app.addHook("onRequest", async (req) => {
      (req as unknown as { user: MockUser }).user = user;
    });
  }
  return app;
}

async function registerRoutes(app: FastifyInstance) {
  await registerGmOnchainRoutes(app, {} as never, {
    prisma: {} as never,
    startOfUtcDay: (date: Date) => new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())),
    // TEST-NET-3 literal (RFC 5737): safeFetch skips DNS for IP literals, so the
    // public-address guard is still exercised without depending on name resolution.
    getChainRpc: () => "https://203.0.113.10",
    nativePriceUsd: async () => null,
    getChainRpcs: () => ["https://203.0.113.10"],
    checkStreakBadges: async () => {},
    addReferralBonus: async () => {},
    isAdminAuthorized: () => false,
    rpcFetch: async () => ({}),
    FACTORIES: { cronos: { address: "0xef4e94691589224a92e26741e098a3cbcd63d169", chainId: 25 } },
    CONTRACT_DEPLOYED_EVENT: "0x33c981baba081f8fd2c52ac6ad1ea95b6814b4376640f55689051f6584729688",
    extractDeployedContractAddresses: () => [],
    getChainMaxLogRange: () => 1024,
    GM_EVENT_SIG: "0x1374bba5cce7233cce0d4275e8dd0bc1b0ef510fb043198247fc3cb179f8189d",
  });
}

test("status-onchain reads lastGmTimestamp per contract instead of scanning logs", async () => {
  const originalFetch = globalThis.fetch;
  const lastGmCalls: string[] = [];
  let getLogsCalls = 0;

  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string; params?: unknown[] };
    if (body.method === "eth_call") {
      const call = (body.params?.[0] ?? {}) as { data?: string };
      if (call.data === "0x9399869d") {
        return Response.json({ jsonrpc: "2.0", id: 1, result: "0x1" });
      }
      if (call.data?.startsWith("0x474da79a")) {
        return Response.json({ jsonrpc: "2.0", id: 1, result: topicAddress(CONTRACT) });
      }
      if (call.data?.startsWith("0xadb28e69")) {
        lastGmCalls.push(call.data);
        return Response.json({ jsonrpc: "2.0", id: 1, result: `0x${"0".repeat(64)}` });
      }
    }
    if (body.method === "eth_getLogs") {
      getLogsCalls++;
      return Response.json({ jsonrpc: "2.0", id: 1, result: [] });
    }
    return Response.json({ jsonrpc: "2.0", id: 1, result: null });
  }) as typeof fetch;

  try {
    const app = buildApp({ user: { id: "u-lastgm", address: USER } });
    await registerRoutes(app);

    const res = await app.inject({
      method: "GET",
      url: `/api/gm/status-onchain?chain=cronos&address=${USER}`,
    });

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { chainGmDone: false });
    assert.equal(getLogsCalls, 0, "status-onchain must not scan eth_getLogs anymore");
    assert.ok(lastGmCalls.length >= 1, "expected a lastGmTimestamp read");
    // lastGmTimestamp(address): selector + the address padded to a 32-byte word.
    assert.ok(
      lastGmCalls[0]!.startsWith("0xadb28e69" + "0".repeat(24) + USER.slice(2).toLowerCase()),
      `unexpected lastGmTimestamp calldata: ${lastGmCalls[0]}`,
    );
    await app.close();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("status-onchain caches same chain and address for the current UTC day", async () => {
  const originalFetch = globalThis.fetch;
  let lastGmCalls = 0;
  const todayTs = BigInt(Math.floor(Date.now() / 1000));
  const tsData = `0x${todayTs.toString(16).padStart(64, "0")}`;

  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string; params?: unknown[] };
    if (body.method === "eth_call") {
      const call = (body.params?.[0] ?? {}) as { data?: string };
      if (call.data === "0x9399869d") return Response.json({ jsonrpc: "2.0", id: 1, result: "0x1" });
      if (call.data?.startsWith("0x474da79a")) return Response.json({ jsonrpc: "2.0", id: 1, result: topicAddress(CONTRACT) });
      if (call.data?.startsWith("0xadb28e69")) {
        lastGmCalls++;
        return Response.json({ jsonrpc: "2.0", id: 1, result: tsData });
      }
    }
    return Response.json({ jsonrpc: "2.0", id: 1, result: null });
  }) as typeof fetch;

  try {
    const app = buildApp({ user: { id: "u2", address: USER2 } });
    await registerRoutes(app);

    const url = `/api/gm/status-onchain?chain=cronos&address=${USER2}`;
    const first = await app.inject({ method: "GET", url });
    const second = await app.inject({ method: "GET", url });

    assert.equal(first.statusCode, 200);
    assert.equal(second.statusCode, 200);
    assert.deepEqual(first.json(), { chainGmDone: true });
    assert.deepEqual(second.json(), { chainGmDone: true });
    assert.equal(lastGmCalls, 1, "second status check should be served from cache");
    await app.close();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("status-onchain returns 401 when no authenticated user is attached", async () => {
  const app = buildApp();
  await registerRoutes(app);

  const res = await app.inject({
    method: "GET",
    url: "/api/gm/status-onchain?chain=cronos&address=0x0000000000000000000000000000000000000001",
  });

  assert.equal(res.statusCode, 401);
  const body = res.json() as { error?: string };
  assert.equal(body.error, "not_authenticated");

  await app.close();
});

test("status-onchain rejects a non-EVM address when authenticated", async () => {
  const app = buildApp({ user: { id: "u1", address: USER } });
  await registerRoutes(app);

  const res = await app.inject({
    method: "GET",
    url: "/api/gm/status-onchain?chain=cronos&address=not-an-address",
  });

  assert.equal(res.statusCode, 400);
  const body = res.json() as { error?: string };
  assert.equal(body.error, "invalid_query");

  await app.close();
});
