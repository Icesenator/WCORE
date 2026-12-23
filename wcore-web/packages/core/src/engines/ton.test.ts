import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getTonWalletAssets } from "./ton.js";
import { MemoryPricingCache } from "../pricing/index.js";
import { MemoryCacheStore } from "../cache/index.js";

interface FetchCall {
  url: string;
  init?: RequestInit;
}

function makeFetch(
  account: unknown,
  jettons: unknown = { balances: [] },
  options?: { failAccount?: boolean; failJettons?: boolean; failToncenter?: boolean },
) {
  const calls: FetchCall[] = [];
  const impl: typeof fetch = async (url, init) => {
    const u = String(url);
    const pathname = new URL(u).pathname;
    calls.push({ url: u, init });
    if (pathname.endsWith("/jettons") && !options?.failJettons) {
      return new Response(JSON.stringify(jettons), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (pathname.endsWith("/jettons") && options?.failJettons) {
      return new Response("upstream", { status: 503 });
    }
    if (u.includes("tonapi.io") && !options?.failAccount) {
      return new Response(JSON.stringify(account), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (u.includes("tonapi.io") && options?.failAccount) {
      return new Response("upstream", { status: 503 });
    }
    if (u.includes("toncenter.com") && !options?.failToncenter) {
      return new Response(JSON.stringify({ ok: true, result: "1000000000" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (u.includes("toncenter.com") && options?.failToncenter) {
      return new Response("down", { status: 502 });
    }
    return new Response("not found", { status: 404 });
  };
  return { fetch: impl, calls };
}

describe("getTonWalletAssets", () => {
  it("never caches as empty a wallet whose balance reads timed out", async () => {
    const cache = new MemoryCacheStore();
    let balance: string | null = null;
    const fetchImpl = (async (url: string | URL | Request) => {
      if (new URL(String(url)).pathname.endsWith("/jettons")) return new Response(JSON.stringify({ balances: [] }), { status: 200 });
      if (balance === null) throw new Error("The operation was aborted due to timeout");
      return new Response(JSON.stringify({ balance }), { status: 200 });
    }) as typeof fetch;
    const address = "EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const read = () => getTonWalletAssets(address, "TON", { fetchImpl, fxRate: 0.92, cache });

    assert.ok((await read()).errors.some((e) => e.startsWith("tonapi account:")), "the first read is incomplete");
    balance = "0";
    assert.ok(!(await read()).errors.some((e) => e.includes("[CACHED_EMPTY]")), "nothing proved the wallet empty yet");
  });

  it("treats an answer without a balance or a jetton list as unread, and accepts a numeric balance", async () => {
    const address = "EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    let account: unknown = {};
    let jettons: unknown = {};
    const fetchImpl = (async (url: string | URL | Request) => {
      if (!String(url).includes("tonapi")) throw new Error("toncenter down");
      return new Response(JSON.stringify(String(url).endsWith("/jettons") ? jettons : account), { status: 200 });
    }) as typeof fetch;
    const cache = new MemoryCacheStore();
    const read = () => getTonWalletAssets(address, "TON", { fetchImpl, fxRate: 0.92, cache });

    const unread = await read();
    assert.ok(unread.errors.some((e) => e.startsWith("tonapi account:")));
    assert.ok(unread.errors.some((e) => e.startsWith("[DEGRADED] tonapi jettons:")));

    account = { balance: 0 };
    jettons = { balances: [] };
    assert.ok(!(await read()).errors.some((e) => e.includes("tonapi")), "a numeric zero is a balance");
    account = { balance: "" };
    assert.ok(!(await read()).errors.some((e) => e.includes("[CACHED_EMPTY]")), "an empty balance proves nothing");
    account = { balance: 0 };
    await read(); // proven empty again
    jettons = {};
    assert.ok(!(await read()).errors.some((e) => e.includes("[CACHED_EMPTY]")), "neither does a missing list");

    jettons = { balances: [{ jetton: { address: "0:1", name: "J", symbol: "J", decimals: 9 } }] };
    assert.ok((await read()).errors.some((e) => e.startsWith("[DEGRADED] tonapi jettons:")), "a jetton without a balance is reported");
  });

  it("uses the separate TonAPI account and jetton response shapes", async () => {
    const { fetch: fetchImpl, calls } = makeFetch({ balance: "0" });
    const result = await getTonWalletAssets("EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "TON", {
      fetchImpl,
      fxRate: 0.92,
    });

    assert.equal(result.chain, "ton");
    assert.equal(result.native.symbol, "TON");
    assert.equal(result.native.balance, 0);
    assert.equal(result.tokens.length, 0);
    assert.equal(result.totalValueEur, 0);
    assert.deepEqual(
      calls.filter((call) => call.url.includes("tonapi.io")).map((call) => new URL(call.url).pathname),
      [
        "/v2/accounts/EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        "/v2/accounts/EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/jettons",
      ],
    );
  });

  it("converts nano TON to human balance with 9 decimals", async () => {
    const { fetch: fetchImpl } = makeFetch({ balance: "1500000000" });
    const result = await getTonWalletAssets("EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "TON", {
      fetchImpl,
      fxRate: 0.92,
    });
    assert.equal(result.native.balance, 1.5);
  });

  it("reads positive jettons from the real balances response", async () => {
    const jettons = {
      balances: [{
        balance: "5000000000",
        jetton: { address: "EQabc", decimals: 9, symbol: "USD₮", name: "Tether USD" },
      }],
    };
    const { fetch: fetchImpl } = makeFetch({ balance: "1000000000" }, jettons);
    const result = await getTonWalletAssets("EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "TON", {
      fetchImpl,
      fxRate: 0.92,
    });
    assert.equal(result.tokens.length, 1);
    assert.equal(result.tokens[0]?.symbol, "USD₮");
    assert.equal(result.tokens[0]?.balance, 5);
  });

  it("falls back to Toncenter when the account request fails", async () => {
    const { fetch: fetchImpl } = makeFetch(null, { balances: [] }, { failAccount: true });
    const result = await getTonWalletAssets("EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "TON", {
      fetchImpl,
      fxRate: 0.92,
    });
    assert.equal(result.native.balance, 1);
    assert.ok(result.errors.some((error) => error.includes("tonapi account")));
  });

  it("returns degraded empty when both account sources and jettons fail", async () => {
    const { fetch: fetchImpl } = makeFetch(null, { balances: [] }, {
      failAccount: true,
      failJettons: true,
      failToncenter: true,
    });
    const result = await getTonWalletAssets("EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "TON", {
      fetchImpl,
      fxRate: 0.92,
    });
    assert.equal(result.native.balance, 0);
    assert.ok(result.errors.some((error) => error.includes("[DEGRADED] tonapi jettons")));
  });

  it("preserves cached jettons when the separate jetton request fails", async () => {
    const address = "EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const cache = new MemoryCacheStore();
    const jettons = {
      balances: [{
        balance: "5000000000",
        jetton: { address: "EQabc", decimals: 9, symbol: "USD₮", name: "Tether USD" },
      }],
    };
    const first = makeFetch({ balance: "1000000000" }, jettons);
    await getTonWalletAssets(address, "TON", { fetchImpl: first.fetch, fxRate: 0.92, cache });

    const degraded = makeFetch({ balance: "2000000000" }, { balances: [] }, { failJettons: true });
    const result = await getTonWalletAssets(address, "TON", { fetchImpl: degraded.fetch, fxRate: 0.92, cache });

    assert.equal(result.native.balance, 2, "native account data remains live");
    assert.equal(result.tokens[0]?.symbol, "USD₮", "cached jetton remains visible");
    assert.ok(result.errors.some((error) => error.includes("[DEGRADED] tonapi jettons") && error.includes("cached fallback")));
  });
});

it("honours an injected pricing source set", async () => {
  let used = false;
  const sources = {
    defillama: {
      getNativePriceUsd: async () => { used = true; return 3; },
      getTokenPriceUsd: async () => null,
    },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };
  const fetchImpl = (async (url: string) => {
    if (String(url).endsWith("/jettons")) {
      return { ok: true, status: 200, json: async () => ({ balances: [] }) } as unknown as Response;
    }
    if (String(url).includes("tonapi.io")) {
      return { ok: true, status: 200, json: async () => ({ balance: "2000000000" }) } as unknown as Response;
    }
    return { ok: false, status: 404, json: async () => ({}) } as unknown as Response;
  }) as unknown as typeof fetch;

  const assets = await getTonWalletAssets("UQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "TON", {
    fetchImpl,
    fxRate: 1,
    sources: sources as never,
    sharedPriceCache: new MemoryPricingCache(),
  });

  assert.equal(used, true, "the injected source must be the one consulted");
  assert.equal(assets.native.priceEur, 3, "and its price must reach the result");
});

it("prices the official USDT by its contract, never a jetton that only borrows its symbol", async () => {
  const official = "0:b113a994b5024a16719f69139328eb759596c38a25f59028b146fecdc3621dfe";
  const fake = `0:${"ab".repeat(32)}`;
  const miss = async () => null;
  let asked = 0;
  const sources = {
    defillama: { getTokenPriceUsd: async (_token: unknown, id?: string) => (id === "coingecko:tether" ? 1 : null), getNativePriceUsd: miss },
    dexscreener: { getTokenPriceUsd: miss },
    geckoterminal: { getTokenPriceUsd: miss },
    coingecko: { getNativePriceUsd: miss, getTokenPriceUsd: async () => { asked += 1; return { priceUsd: 1, source: "coingecko" }; } },
    jupiter: { getTokenPriceUsd: miss },
    onchainV3: { getTokenPriceUsd: miss },
  };
  const { fetch: fetchImpl } = makeFetch({ balance: "1000000000" }, {
    balances: [official, fake].map((address) => ({ balance: "5000000", jetton: { address, decimals: 6, symbol: "USD₮", name: "Tether USD" } })),
  });

  const result = await getTonWalletAssets("EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "TON", { fetchImpl, fxRate: 1, sources: sources as never });

  const valueOf = (address: string) => result.tokens.find((token) => token.jettonAddress === address)?.valueEur;
  assert.equal(valueOf(official), 5);
  assert.equal(valueOf(fake), null);
  assert.equal(asked, 0);
});

it("keeps the precision of a unit price, for the native coin and for a jetton", async () => {
  const miss = async () => null;
  const sources = {
    defillama: { getTokenPriceUsd: async () => 0.9987, getNativePriceUsd: async () => 0.0043 },
    dexscreener: { getTokenPriceUsd: miss },
    geckoterminal: { getTokenPriceUsd: miss },
    coingecko: { getNativePriceUsd: miss, getTokenPriceUsd: miss },
    jupiter: { getTokenPriceUsd: miss },
    onchainV3: { getTokenPriceUsd: miss },
  };
  const usdt = "0:b113a994b5024a16719f69139328eb759596c38a25f59028b146fecdc3621dfe";
  const { fetch: fetchImpl } = makeFetch({ balance: "1000000000000" }, { balances: [{ balance: "1000000000", jetton: { address: usdt, decimals: 6, symbol: "USD₮", name: "Tether USD" } }] });

  const result = await getTonWalletAssets("EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "TON", { fetchImpl, fxRate: 1, sources: sources as never, sharedPriceCache: new MemoryPricingCache() });

  assert.equal(result.native.priceEur, 0.0043);
  assert.equal(result.native.valueEur, 4.3);
  assert.equal(result.tokens[0]?.priceEur, 0.9987);
  assert.equal(result.tokens[0]?.valueEur, 998.7);
});

it("a jetton with absurd decimals is worth nothing, and the wallet is still read", async () => {
  const jetton = { address: "0:" + "a".repeat(64), symbol: "ODD", name: "Odd", decimals: 400_000 };
  const { fetch } = makeFetch({ balance: "2000000000" }, { balances: [{ balance: "1", jetton }] });
  const start = performance.now();
  const read = await getTonWalletAssets("EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c", "TON", {
    fetchImpl: fetch, fxRate: 1, sharedPriceCache: new MemoryPricingCache(),
    sources: Object.fromEntries(["defillama", "dexscreener", "geckoterminal", "coingecko", "jupiter", "onchainV3"].map((s) => [s, { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null }])) as never,
  });
  assert.ok(performance.now() - start < 1_000);
  assert.equal(read.native.balance, 2);
  assert.equal(read.tokens[0]?.balance, 0);
});

describe("getTonWalletAssets after the caller has left", () => {
  it("prices no further token", async () => {
    const balances = Array.from({ length: 500 }, (_, i) => ({ balance: "1000000000", jetton: { address: `0:${i.toString(16).padStart(64, "0")}`, name: `T${i}`, symbol: `T${i}`, decimals: 9 } }));
    const { fetch: fetchImpl } = makeFetch({ balance: "1000000000" }, { balances });
    const ctrl = new AbortController();
    let asked = 0;
    const none = { getTokenPriceUsd: async () => { if (ctrl.signal.aborted) asked += 1; ctrl.abort(); return null; }, getNativePriceUsd: async () => null };
    const sources = { defillama: none, dexscreener: none, geckoterminal: none, coingecko: none, jupiter: none, onchainV3: none } as never;
    const result = await getTonWalletAssets("EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "TON", { fetchImpl, fxRate: 0.92, sources, priceCache: new MemoryPricingCache(), signal: ctrl.signal });
    assert.equal(asked, 0, "not even the next source of a search already begun");
    assert.ok(result.errors.some((e) => e.startsWith("[DEGRADED] ton pricing stopped")), result.errors.join(" | "));
  });
});
