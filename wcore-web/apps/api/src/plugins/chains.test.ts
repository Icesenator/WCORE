import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { chainsPlugin } from "./chains.js";

test("/api/chains counts centralized RPC fallbacks", async () => {
  const app = Fastify();
  await app.register(chainsPlugin, {
    circuitBreakers: new Map(),
    cache: {
      get: async () => undefined,
      set: async () => {},
      delete: async () => {},
      clear: async () => {},
      mget: async (keys) => keys.map(() => undefined),
      add: async () => true,
    },
  });

  const res = await app.inject({ method: "GET", url: "/api/chains" });
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body) as { chains: Array<{ key: string; rpcCount: number }> };
  const camp = body.chains.find((chain) => chain.key === "CAMP");
  assert.equal(camp?.rpcCount, 2);

  await app.close();
});

function memoryCache() {
  const store = new Map<string, unknown>();
  return {
    store,
    get: async <T>(k: string) => store.get(k) as T | undefined,
    set: async (k: string, v: unknown) => { store.set(k, v); },
    delete: async (k: string) => { store.delete(k); },
    clear: async () => { store.clear(); },
    mget: async <T>(keys: string[]) => keys.map((k) => store.get(k) as T | undefined),
    add: async () => true,
  };
}

async function withFetch(impl: (url: string) => Promise<Response>, run: (calls: string[]) => Promise<void>) {
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url);
    return impl(url);
  }) as typeof fetch;
  try { await run(calls); } finally { globalThis.fetch = original; }
}

// Any requested id gets the same price, from either provider.
const upstreamOk = async (url: string) => {
  if (url.includes("coins.llama.fi")) {
    const ids = decodeURIComponent(new URL(url).pathname.replace("/prices/current/", "")).split(",");
    return new Response(JSON.stringify({ coins: Object.fromEntries(ids.map((id) => [id, { price: 3000 }])) }));
  }
  const id = new URL(url).searchParams.get("ids") ?? "";
  return new Response(JSON.stringify({ [id]: { usd: 3000 } }));
};
const upstreamDown = async () => { throw new Error("down"); };

async function priceApp(cache = memoryCache()) {
  const app = Fastify();
  await app.register(chainsPlugin, { circuitBreakers: new Map(), cache });
  return { app, cache };
}

test("/api/price/native serves a fresh cached price without calling the providers", async () => {
  const { app, cache } = await priceApp();
  cache.store.set("native_price:swan", { price: 1234, source: "defillama", at: Date.now() });
  await withFetch(upstreamOk, async (calls) => {
    const res = await app.inject({ method: "GET", url: "/api/price/native?chain=SWAN" });
    assert.deepEqual(res.json(), { price: 1234, source: "defillama" });
    assert.equal(calls.length, 0);
  });
  await app.close();
});

test("/api/price/native refreshes a stale or undated cached price", async () => {
  const { app, cache } = await priceApp();
  cache.store.set("native_price:swan", { price: 1234, source: "defillama" });
  await withFetch(upstreamOk, async (calls) => {
    const res = await app.inject({ method: "GET", url: "/api/price/native?chain=SWAN" });
    assert.equal(res.json().price, 3000);
    assert.equal(calls.length, 1);
  });
  assert.equal(typeof (cache.store.get("native_price:swan") as { at?: number }).at, "number");
  await app.close();
});

test("/api/price/native refreshes a dated entry older than 60 s", async () => {
  const { app, cache } = await priceApp();
  cache.store.set("native_price:swan", { price: 1234, source: "defillama", at: Date.now() - 61_000 });
  await withFetch(upstreamOk, async (calls) => {
    const res = await app.inject({ method: "GET", url: "/api/price/native?chain=SWAN" });
    assert.equal(res.json().price, 3000);
    assert.equal(calls.length, 1);
  });
  await app.close();
});

test("/api/price/native serves a price stored by another request while the providers were failing", async () => {
  const { app, cache } = await priceApp();
  cache.store.set("native_price:swan", { price: 1234, source: "defillama", at: Date.now() - 120_000 });
  await withFetch(async () => {
    cache.store.set("native_price:swan", { price: 2500, source: "coingecko", at: Date.now() });
    throw new Error("down");
  }, async () => {
    const res = await app.inject({ method: "GET", url: "/api/price/native?chain=SWAN" });
    assert.deepEqual(res.json(), { price: 2500, source: "coingecko-cached" });
  });
  await app.close();
});

test("/api/price/native makes one provider call for concurrent cold requests", async () => {
  const { app } = await priceApp();
  await withFetch(upstreamOk, async (calls) => {
    const all = await Promise.all(Array.from({ length: 5 }, () => app.inject({ method: "GET", url: "/api/price/native?chain=SWAN" })));
    for (const res of all) assert.equal(res.json().price, 3000);
    assert.equal(calls.length, 1);
  });
  await app.close();
});

test("/api/price/native never calls the providers for a chain outside the registry", async () => {
  const { app, cache } = await priceApp();
  await withFetch(upstreamOk, async (calls) => {
    const res = await app.inject({ method: "GET", url: "/api/price/native?chain=not-a-chain" });
    assert.deepEqual(res.json(), { price: null });
    assert.equal(calls.length, 0);
  });
  cache.store.set("native_price:not-a-chain", { price: 7, source: "coingecko" });
  await withFetch(upstreamOk, async (calls) => {
    const res = await app.inject({ method: "GET", url: "/api/price/native?chain=not-a-chain" });
    assert.deepEqual(res.json(), { price: 7, source: "coingecko-cached" });
    assert.equal(calls.length, 0);
  });
  await app.close();
});

test("/api/price/native falls back to the last known price (undated entries included) when the providers fail", async () => {
  const { app, cache } = await priceApp();
  cache.store.set("native_price:swan", { price: 1234, source: "defillama" });
  await withFetch(upstreamDown, async () => {
    const res = await app.inject({ method: "GET", url: "/api/price/native?chain=SWAN" });
    assert.deepEqual(res.json(), { price: 1234, source: "defillama-cached" });
  });
  await app.close();
});

test("/api/price/native asks DefiLlama once for chains requested together", async () => {
  // The GM page asks for every chain at once: one call per chain timed out and left chains without a price.
  const { app } = await priceApp();
  await withFetch(upstreamOk, async (calls) => {
    const chains = ["polygon", "ethereum", "bsc", "mantle", "swan"];
    const all = await Promise.all(chains.map((c) => app.inject({ method: "GET", url: `/api/price/native?chain=${c}` })));
    for (const res of all) assert.equal(res.json().price, 3000);
    assert.equal(calls.length, 1);
  });
  await app.close();
});
