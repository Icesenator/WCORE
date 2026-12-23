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
  return new Response(JSON.stringify({ [id]: { usd: 3000, last_updated_at: Math.floor(Date.now() / 1000) } }));
};
const upstreamDown = async () => { throw new Error("down"); };

async function priceApp(cache = memoryCache()) {
  const app = Fastify();
  await app.register(chainsPlugin, { circuitBreakers: new Map(), cache });
  return { app, cache };
}

test("/api/price/native serves a fresh cached price without calling the providers", async () => {
  const { app, cache } = await priceApp();
  cache.store.set("native_price:v2:swan", { price: 1234, source: "defillama", at: Date.now() });
  await withFetch(upstreamOk, async (calls) => {
    const res = await app.inject({ method: "GET", url: "/api/price/native?chain=SWAN" });
    assert.deepEqual(res.json(), { price: 1234, source: "defillama" });
    assert.equal(calls.length, 0);
  });
  await app.close();
});

test("/api/price/native refreshes a stale or undated cached price", async () => {
  const { app, cache } = await priceApp();
  cache.store.set("native_price:v2:swan", { price: 1234, source: "defillama" });
  await withFetch(upstreamOk, async (calls) => {
    const res = await app.inject({ method: "GET", url: "/api/price/native?chain=SWAN" });
    assert.equal(res.json().price, 3000);
    assert.equal(calls.length, 1);
  });
  assert.equal(typeof (cache.store.get("native_price:v2:swan") as { at?: number }).at, "number");
  await app.close();
});

test("/api/price/native refreshes a dated entry older than 60 s", async () => {
  const { app, cache } = await priceApp();
  cache.store.set("native_price:v2:swan", { price: 1234, source: "defillama", at: Date.now() - 61_000 });
  await withFetch(upstreamOk, async (calls) => {
    const res = await app.inject({ method: "GET", url: "/api/price/native?chain=SWAN" });
    assert.equal(res.json().price, 3000);
    assert.equal(calls.length, 1);
  });
  await app.close();
});

test("/api/price/native serves a price stored by another request while the providers were failing", async () => {
  const { app, cache } = await priceApp();
  cache.store.set("native_price:v2:swan", { price: 1234, source: "defillama", at: Date.now() - 120_000 });
  await withFetch(async () => {
    cache.store.set("native_price:v2:swan", { price: 2500, source: "coingecko", at: Date.now() });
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
  cache.store.set("native_price:v2:not-a-chain", { price: 7, source: "coingecko", at: Date.now() - 120_000 });
  await withFetch(upstreamOk, async (calls) => {
    const res = await app.inject({ method: "GET", url: "/api/price/native?chain=not-a-chain" });
    assert.deepEqual(res.json(), { price: 7, source: "coingecko-cached" });
    assert.equal(calls.length, 0);
  });
  await app.close();
});

test("/api/price/native serves the last known price for a day when a provider does not answer, for six hours when both do", async () => {
  const { app, cache } = await priceApp();
  const llamaDown = async (url: string) => { if (url.includes("coins.llama.fi")) throw new Error("down"); return noFreshPrice(url); };
  // An error page may well be valid JSON: without its status it would read as « no such coin ».
  const llamaError = async (url: string) => url.includes("coins.llama.fi") ? new Response("{}", { status: 503 }) : noFreshPrice(url);
  const lastKnown = { price: 1234, source: "defillama-cached" };
  const cases = [
    [upstreamDown, 23, lastKnown], [llamaDown, 23, lastKnown], [llamaError, 23, lastKnown], [upstreamDown, 25, { price: null }],
    [noFreshPrice, 5, lastKnown], [noFreshPrice, 7, { price: null }],
    [upstreamDown, undefined, { price: null }],
  ] as const;
  for (const [upstream, hours, expected] of cases) {
    cache.store.set("native_price:v2:ethereum", { price: 1234, source: "defillama", at: hours && Date.now() - hours * 3600_000 });
    await withFetch(upstream, async () => assert.deepEqual(await askPrice(app, "ethereum"), expected, `${upstream.name}, ${hours} h`));
  }
  await app.close();
});

const llamaIds = (url: string) => decodeURIComponent(new URL(url).pathname.replace("/prices/current/", "")).split(",");
// One price per id, so that a chain given another chain's price is seen.
const priceOf = (id: string) => [...id].reduce((n, c) => n * 31 + c.charCodeAt(0), 7) % 100_003 + 1;
const llamaAnswer = (ids: string[]) => new Response(JSON.stringify({ coins: Object.fromEntries(ids.map((id) => [id, { price: priceOf(id) }])) }));
const askPrice = (app: Awaited<ReturnType<typeof priceApp>>["app"], chain: string) =>
  app.inject({ method: "GET", url: `/api/price/native?chain=${chain}` }).then((r) => r.json() as { price: number | null; source?: string });

test("/api/price/native asks DefiLlama once for chains requested together, each getting its own price", async () => {
  // The GM page asks for every chain at once: one call per chain timed out and left chains without a price.
  const { getChain } = await import("@wcore/core");
  const chains = ["polygon", "ethereum", "bsc", "mantle"];
  const { app } = await priceApp();
  await withFetch(async (url) => llamaAnswer(llamaIds(url)), async (calls) => {
    const all = await Promise.all(chains.map((c) => askPrice(app, c)));
    assert.deepEqual(all.map((r) => r.price), chains.map((c) => priceOf(getChain(c.toUpperCase())!.CHAIN!.NATIVE_LLAMA_ID!)));
    assert.equal(calls.length, 1);
  });
  await app.close();
});

test("/api/price/native asks CoinGecko only for the chain DefiLlama left out", async () => {
  const { app } = await priceApp();
  await withFetch(async (url) => url.includes("coins.llama.fi")
    ? llamaAnswer(llamaIds(url).filter((id) => !id.includes("ethereum")))
    : upstreamOk(url), async (calls) => {
    const [eth, bsc] = await Promise.all([askPrice(app, "ethereum"), askPrice(app, "bsc")]);
    assert.equal(eth.source, "coingecko");
    assert.equal(bsc.source, "defillama");
    assert.equal(calls.filter((u) => u.includes("coingecko.com")).length, 1);
  });
  await app.close();
});

test("/api/price/native starts a new DefiLlama call for a chain asked after the batch left", async () => {
  const { app } = await priceApp();
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await withFetch(async (url) => { await held; return llamaAnswer(llamaIds(url)); }, async (calls) => {
    const first = askPrice(app, "polygon");
    while (calls.length < 1) await new Promise((r) => setTimeout(r, 10));
    const second = askPrice(app, "bsc");
    while (calls.length < 2) await new Promise((r) => setTimeout(r, 10));
    release();
    for (const res of await Promise.all([first, second])) assert.equal(res.source, "defillama");
  });
  await app.close();
});

test("the registry keeps at most 100 unique native ids per provider", async () => {
  // Counts only, no request: all chains asked at once share one URL. 81 DefiLlama ids (20/12/2026)
  // and 82 CoinGecko ids (22/12/2026) were answered in one call; past 100, split the batch in plugins/chains.ts.
  const { chainList } = await import("@wcore/core");
  for (const field of ["NATIVE_LLAMA_ID", "NATIVE_GECKO_ID"] as const) {
    const ids = new Set((chainList as ReadonlyArray<{ CHAIN?: { NATIVE_LLAMA_ID?: string; NATIVE_GECKO_ID?: string } }>).map((c) => c.CHAIN?.[field]).filter(Boolean));
    assert.ok(ids.size > 0 && ids.size <= 100, `${field}: ${ids.size} ids`);
  }
});

test("/api/price/native refuses a CoinGecko price older than six hours", async () => {
  // 22/12/2026: 13 ids of the registry had one, up to eight years old.
  const { app } = await priceApp();
  await withFetch(async (url) => {
    if (url.includes("coins.llama.fi")) return new Response(JSON.stringify({ coins: {} }));
    assert.match(url, /include_last_updated_at=true/);
    const age = (hours: number) => Math.floor(Date.now() / 1000) - hours * 3600;
    const ids = (new URL(url).searchParams.get("ids") ?? "").split(",");
    return new Response(JSON.stringify(Object.fromEntries(ids.map((id) => [id, { usd: 5, last_updated_at: age(id === "ethereum" ? 5 : 7) }]))));
  }, async () => {
    const [eth, bsc] = await Promise.all([askPrice(app, "ethereum"), askPrice(app, "bsc")]);
    assert.deepEqual(eth, { price: 5, source: "coingecko" });
    assert.deepEqual(bsc, { price: null });
  });
  for (const [hours, expected] of [[5, 5], [7, null]] as const) {
    await withFetch(async (url) => new Response(JSON.stringify(url.includes("coins.llama.fi") ? { coins: {} }
      : { ethereum: { usd: 5, last_updated_at: Math.floor(Date.now() / 1000) - hours * 3600 } })), async () => {
      assert.equal((await app.inject({ method: "GET", url: "/api/price/eth" })).json().price, expected);
    });
  }
  await app.close();
});

// Both providers answer: DefiLlama without the coin, CoinGecko with a price it no longer updates.
const noFreshPrice = async (url: string) => new Response(JSON.stringify(url.includes("coins.llama.fi") ? { coins: {} }
  : { ethereum: { usd: 5, last_updated_at: Math.floor(Date.now() / 1000) - 7 * 3600 } }));

test("/api/price/native never serves again a stale price stored before its date was read", async () => {
  // Until 22/12/2026 every refresh stored CoinGecko's old price again, dated of the refresh.
  const { app, cache } = await priceApp();
  cache.store.set("native_price:ethereum", { price: 999, source: "coingecko", at: Date.now() - 61_000 });
  await withFetch(noFreshPrice, async () => assert.deepEqual(await askPrice(app, "ethereum"), { price: null }));
  await app.close();
});

test("/api/price/native asks CoinGecko once for every chain when the DefiLlama batch fails", async () => {
  // 22/12/2026: the DefiLlama batch timed out, then one CoinGecko call per chain left 81 chains without a price.
  const { getChain } = await import("@wcore/core");
  const chains = ["polygon", "ethereum", "bsc", "mantle"];
  const { app } = await priceApp();
  await withFetch(async (url) => {
    if (url.includes("coins.llama.fi")) throw new Error("The operation was aborted due to timeout");
    const ids = (new URL(url).searchParams.get("ids") ?? "").split(",");
    return new Response(JSON.stringify(Object.fromEntries(ids.map((id) => [id, { usd: priceOf(id), last_updated_at: Math.floor(Date.now() / 1000) }]))));
  }, async (calls) => {
    const all = await Promise.all(chains.map((c) => askPrice(app, c)));
    assert.deepEqual(all.map((r) => r.price), chains.map((c) => priceOf(getChain(c.toUpperCase())!.CHAIN!.NATIVE_GECKO_ID!)));
    assert.equal(calls.filter((u) => u.includes("coingecko.com")).length, 1);
  });
  await app.close();
});

test("/api/price/native never lets an empty answer be cached", async () => {
  const { app } = await priceApp();
  await withFetch(upstreamDown, async () => {
    const res = await app.inject({ method: "GET", url: "/api/price/native?chain=SWAN" });
    assert.deepEqual(res.json(), { price: null });
    assert.equal(res.headers["cache-control"], "no-store");
  });
  await withFetch(upstreamOk, async () => {
    const res = await app.inject({ method: "GET", url: "/api/price/native?chain=SWAN" });
    assert.equal(res.json().price, 3000);
    assert.match(String(res.headers["cache-control"]), /max-age=60/);
  });
  await app.close();
});

test("/api/price/native never guesses a CoinGecko id from the chain name", async () => {
  // 22/12/2026: SKALE (sFUEL, worthless gas) was given the price of the "skale" coin; the registry says null.
  const { getChain } = await import("@wcore/core");
  assert.ok(!getChain("SKALE")?.CHAIN?.NATIVE_GECKO_ID && !getChain("SKALE")?.CHAIN?.NATIVE_LLAMA_ID);
  const { app, cache } = await priceApp();
  await withFetch(upstreamOk, async (calls) => {
    assert.deepEqual(await askPrice(app, "skale"), { price: null });
    // A wrong price stored before the fix (24 h TTL) must not be served either, fresh or old.
    for (const age of [0, 120_000]) {
      cache.store.set("native_price:v2:skale", { price: 0.0023, source: "coingecko", at: Date.now() - age });
      const res = await app.inject({ method: "GET", url: "/api/price/native?chain=SKALE" });
      assert.deepEqual(res.json(), { price: null });
      assert.equal(res.headers["cache-control"], "no-store");
    }
    assert.equal(calls.length, 0);
  });
  await app.close();
});

test("/api/price/native falls back to the last known price when CoinGecko answers 429", async () => {
  const { app, cache } = await priceApp();
  cache.store.set("native_price:v2:swan", { price: 1234, source: "defillama", at: Date.now() - 120_000 });
  await withFetch(async (url) => {
    if (url.includes("coins.llama.fi")) throw new Error("down");
    // The body carries a price, so only the HTTP status can reject it.
    const id = new URL(url).searchParams.get("ids") ?? "";
    return new Response(JSON.stringify({ [id]: { usd: 9, last_updated_at: Math.floor(Date.now() / 1000) } }), { status: 429 });
  }, async (calls) => {
    assert.deepEqual(await askPrice(app, "swan"), { price: 1234, source: "defillama-cached" });
    assert.equal(calls.filter((u) => u.includes("coingecko.com")).length, 1);
  });
  await app.close();
});

test("/api/price/native remembers for a minute that a coin has no price", async () => {
  const { app } = await priceApp();
  await withFetch(async (url) => new Response(JSON.stringify(url.includes("llama") ? { coins: {} } : {})), async (calls) => {
    assert.equal((await app.inject({ method: "GET", url: "/api/price/native?chain=SWAN" })).json().price, null);
    const asked = calls.length;
    assert.equal((await app.inject({ method: "GET", url: "/api/price/native?chain=SWAN" })).json().price, null);
    assert.equal(calls.length, asked);
  });
  await app.close();
});

test("/api/price/native wants a second source for a price that collapses, and ignores an uncertain one", async () => {
  for (const coin of [{ price: 3 }, { price: 2900, confidence: 0.3 }, { price: -1 }]) {
    const { app, cache } = await priceApp();
    cache.store.set("native_price:v2:ethereum", { price: 3000, source: "defillama", at: Date.now() - 120_000 });
    await withFetch(async (url) => {
      if (!url.includes("llama")) return upstreamOk(url);
      const ids = decodeURIComponent(new URL(url).pathname.replace("/prices/current/", "")).split(",");
      return new Response(JSON.stringify({ coins: Object.fromEntries(ids.map((id) => [id, coin])) }));
    }, async () => {
      assert.deepEqual((await app.inject({ method: "GET", url: "/api/price/native?chain=ETHEREUM" })).json(), { price: 3000, source: "coingecko" });
    });
    await app.close();
  }
});
