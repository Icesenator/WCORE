// Run: node --import tsx --test packages/core/src/pricing/sources/source-adapters.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { CoinGeckoPriceSource } from "./coingecko.js";
import { DefiLlamaPriceSource } from "./defillama.js";
import { DexScreenerPriceSource } from "./dexscreener.js";
import { GeckoTerminalPriceSource, confirmGtBatchPrices } from "./geckoterminal.js";
import { JupiterPriceSource } from "./jupiter.js";
import { RealTPriceSource } from "./realt.js";
import { ZoraCoinPriceSource } from "./zora.js";
import { GT_OK, GT_UNCONFIRMED, NEED_TRY3, gtConfirmMarkerKey } from "../markers.js";
import { MemoryPricingCache } from "../types.js";
import type { PricingToken, SourcePrice } from "../types.js";
import { MemoryCacheStore } from "../../cache/memory-cache.js";
import type { ChainConfig } from "../../types.js";

const CONTRACT = "0x1111111111111111111111111111111111111111";
const OTHER = "0x2222222222222222222222222222222222222222";

const evmChain: ChainConfig = {
  key: "BASE",
  vm: "EVM",
  CHAIN: {
    CHAIN_ID: 8453,
    DEX_SLUG: "base",
    GT_NETWORK: "base",
    LLAMA_CHAIN_SLUG: "base",
  },
};

const gnosisChain: ChainConfig = {
  key: "GNOSIS",
  vm: "EVM",
  CHAIN: {
    CHAIN_ID: 100,
    DEX_SLUG: "gnosis",
    GT_NETWORK: "xdai",
    LLAMA_CHAIN_SLUG: "gnosis",
  },
};

const svmChain: ChainConfig = {
  key: "SOLANA",
  vm: "SVM",
  CHAIN: {
    DEX_SLUG: "solana",
    GT_NETWORK: "solana",
  },
};

function token(chain = evmChain, key = CONTRACT): PricingToken {
  return {
    key,
    contract: key,
    symbol: "TEST",
    chain,
  };
}

function realtToken(contract: string, symbol: string, name: string): PricingToken {
  return {
    key: contract,
    contract,
    symbol,
    name,
    chain: gnosisChain,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function fetchMock(handler: (url: string) => unknown | Response): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    const value = handler(url);
    return value instanceof Response ? value : jsonResponse(value);
  }) as typeof fetch;
}

test("DefiLlama contract source ignores confidence below 0.6", async () => {
  const source = new DefiLlamaPriceSource(
    fetchMock(() => ({
      coins: {
        [`base:${CONTRACT}`]: { price: 10, confidence: 0.59 },
      },
    })),
  );

  const result = await source.getTokenPriceUsd(token());

  assert.equal(result, null);
});

test("DefiLlama contract source accepts confidence at 0.6", async () => {
  const source = new DefiLlamaPriceSource(
    fetchMock(() => ({
      coins: {
        [`base:${CONTRACT}`]: { price: 10, confidence: 0.6 },
      },
    })),
  );

  const result = await source.getTokenPriceUsd(token());

  assert.deepEqual(result, { priceUsd: 10, source: "llama-pool" });
});

test("DexScreener picks highest liquidity pair and infers quote token price", async () => {
  const source = new DexScreenerPriceSource(
    fetchMock(() => [
      {
        baseToken: { address: OTHER, symbol: "WETH", name: "Wrapped Ether" },
        quoteToken: { address: CONTRACT, symbol: "QUOTE", name: "Quote token" },
        priceUsd: "100",
        priceNative: "2",
        liquidity: { usd: "5000" },
      },
      {
        baseToken: { address: CONTRACT, symbol: "LOW", name: "Low token" },
        quoteToken: { address: OTHER },
        priceUsd: "999",
        priceNative: "1",
        liquidity: { usd: "49" },
      },
    ]),
  );

  const result = await source.getTokenPriceUsd(token());

  assert.deepEqual(result, {
    priceUsd: 50,
    source: "dex",
    symbol: "QUOTE",
    name: "Quote token",
  });
});

// SOL is the dominant quote asset on Solana. Leaving it out of the allowlist
// rejected the deepest pairs of major mints: OFFICIAL TRUMP quotes in SOL with
// tens of millions in liquidity and still resolved to no price.
test("DexScreener accepts SOL-quoted Solana pairs", async () => {
  const mint = "6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN";
  const source = new DexScreenerPriceSource(
    fetchMock(() => [
      {
        baseToken: { address: mint, symbol: "TRUMP", name: "OFFICIAL TRUMP" },
        quoteToken: { address: "So11111111111111111111111111111111111111112", symbol: "SOL" },
        priceUsd: "1.49",
        priceNative: "0.0075",
        liquidity: { usd: "142098" },
      },
    ]),
  );

  const result = await source.getTokenPriceUsd(token(svmChain, mint));

  assert.deepEqual(result, { priceUsd: 1.49, source: "dex", symbol: "TRUMP", name: "OFFICIAL TRUMP" });
});

test("DexScreener rejects a fake SOL quote token", async () => {
  const mint = "6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN";
  const source = new DexScreenerPriceSource(
    fetchMock(() => [
      {
        baseToken: { address: mint, symbol: "TRUMP", name: "OFFICIAL TRUMP" },
        quoteToken: { address: "Fake111111111111111111111111111111111111111", symbol: "SOL" },
        priceUsd: "999999",
        liquidity: { usd: "999999999" },
      },
    ]),
  );

  assert.equal(await source.getTokenPriceUsd(token(svmChain, mint)), null);
});

test("GeckoTerminal batchTokenPrices fetches multiple tokens in one call", async () => {
  const cache = new MemoryPricingCache();
  const CT1 = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const CT2 = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const CT3 = "0xcccccccccccccccccccccccccccccccccccccccc";
  const source = new GeckoTerminalPriceSource(
    cache,
    fetchMock((url) => {
      if (url.includes("/simple/networks/base/token_price/")) {
        return {
          data: {
            attributes: {
              token_prices: {
                [CT1.toLowerCase()]: "1.5",
                [CT2.toLowerCase()]: "3.2",
                [CT3.toLowerCase()]: null,
              },
            },
          },
        };
      }
      throw new Error(`unexpected url ${url}`);
    }),
  );

  const prices = await source.batchTokenPrices("base", [CT1, CT2, CT3]);

  assert.deepEqual(prices, new Map([[CT1.toLowerCase(), 1.5], [CT2.toLowerCase(), 3.2]]));
});

test("GeckoTerminal batchTokenPrices chunks large token lists", async () => {
  const cache = new MemoryPricingCache();
  const contracts = Array.from({ length: 65 }, (_, i) => `0x${String(i + 1).padStart(40, "0")}`);
  const seenBatchSizes: number[] = [];
  const source = new GeckoTerminalPriceSource(
    cache,
    fetchMock((url) => {
      const list = String(url).split("/token_price/")[1]?.split("?")[0]?.split(",") ?? [];
      seenBatchSizes.push(list.length);
      return {
        data: {
          attributes: {
            token_prices: Object.fromEntries(list.map((contract, i) => [contract.toLowerCase(), String(i + 1)])),
          },
        },
      };
    }),
  );

  const prices = await source.batchTokenPrices("base", contracts);

  assert.deepEqual(seenBatchSizes, [30, 30, 5]);
  assert.equal(prices.size, 65);
});

test("GeckoTerminal Try3 scans pools and keeps the highest reserve price", async () => {
  const cache = new MemoryPricingCache();
  const source = new GeckoTerminalPriceSource(
    cache,
    fetchMock((url) => {
      if (url.includes("/simple/networks/base/token_price/")) {
        return { data: { attributes: { token_prices: { [CONTRACT]: null } } } };
      }
      if (url.includes(`/networks/base/tokens/${CONTRACT}/pools`)) {
        return {
          data: [
            {
              attributes: { base_token_price_usd: "1", reserve_in_usd: "100", volume_usd: { h24: "3" } },
              relationships: { base_token: { data: { id: `base_${CONTRACT}` } } },
            },
            {
              attributes: { base_token_price_usd: "2", reserve_in_usd: "500", volume_usd: { h24: "3" } },
              relationships: { base_token: { data: { id: `base_${CONTRACT}` } } },
            },
          ],
        };
      }
      if (url.includes(`/networks/base/tokens/${CONTRACT}`)) {
        return { data: { attributes: { price_usd: null } } };
      }
      throw new Error(`unexpected url ${url}`);
    }),
  );

  const result = await source.getTokenPriceUsd(token());

  assert.deepEqual(result, { priceUsd: 2, source: "gt" });
  assert.equal(await cache.getMarker(`base:${CONTRACT}`), "NEED_TRY3");
});

test("GeckoTerminal Try3 ignores pools below the liquidity floor", async () => {
  const cache = new MemoryPricingCache();
  const source = new GeckoTerminalPriceSource(
    cache,
    fetchMock((url) => {
      if (url.includes("/simple/networks/base/token_price/")) {
        return { data: { attributes: { token_prices: { [CONTRACT]: null } } } };
      }
      if (url.includes(`/networks/base/tokens/${CONTRACT}/pools`)) {
        return {
          data: [
            {
              attributes: { base_token_price_usd: "0.31", reserve_in_usd: "0.00016" },
              relationships: { base_token: { data: { id: `base_${CONTRACT}` } } },
            },
            {
              attributes: { base_token_price_usd: "0.007", reserve_in_usd: "0.001" },
              relationships: { base_token: { data: { id: `base_${CONTRACT}` } } },
            },
          ],
        };
      }
      if (url.includes(`/networks/base/tokens/${CONTRACT}`)) {
        return { data: { attributes: { price_usd: null } } };
      }
      throw new Error(`unexpected url ${url}`);
    }),
  );

  const result = await source.getTokenPriceUsd(token());

  assert.equal(result?.priceUsd, null);
  assert.equal(result?.marker, "NEED_TRY3");
});

// FTW on Arbitrum One (2026-12-22): GeckoTerminal gives it no price, and its deepest pool, never traded
// since, is against another worthless token: $0.0011 while its ETH pools say $0.0000000009.
test("GeckoTerminal: an untraded pool gives no price to a token it leaves unpriced", async () => {
  const pool = (price: string, reserve: string, h24: string) => ({
    attributes: { base_token_price_usd: price, reserve_in_usd: reserve, volume_usd: { h24 } },
    relationships: { base_token: { data: { id: `base_${CONTRACT}` } } },
  });
  const read = async (pools: unknown[], tokenStatus = 200) => {
    const source = new GeckoTerminalPriceSource(new MemoryPricingCache(), async (input) => {
      const url = String(input);
      if (url.includes("/pools")) return new Response(JSON.stringify({ data: pools }), { status: 200 });
      if (url.includes("/simple/")) return new Response(JSON.stringify({ data: { attributes: { token_prices: {} } } }), { status: 200 });
      return new Response(JSON.stringify({ data: { attributes: { price_usd: null, volume_usd: { h24: "0.0" } } } }), { status: tokenStatus });
    });
    const first = (await source.getTokenPriceUsd(token()))?.priceUsd;
    return [first, (await source.getTokenPriceUsd(token()))?.priceUsd];
  };
  const dead = pool("0.001128873925", "11176.6697", "0.0");
  assert.deepEqual(await read([dead, pool("0.0000000009165", "56.29", "0.0")]), [null, null]);
  assert.deepEqual(await read([dead], 429), [null, null], "nor when /tokens did not answer");
  assert.deepEqual(await read([pool("2", "500", "0.01")]), [2, 2], "a traded pool still does");
});

test("GeckoTerminal: an endpoint that does not answer is not a refusal to price the token", async () => {
  const pool = (price: string, reserve: string, h24?: string) => ({
    attributes: { base_token_price_usd: price, reserve_in_usd: reserve, ...(h24 === undefined ? {} : { volume_usd: { h24 } }) },
    relationships: { base_token: { data: { id: `base_${CONTRACT}` } } },
  });
  // A price, null (it has none for this token) or the HTTP status of an endpoint that gives no answer.
  const read = async (simple: string | null | number, tokens: string | null | number, pools: unknown[] | number, opts?: { maxCallsPerWindow: number }) => {
    const answer = (value: unknown, body: unknown) =>
      typeof value === "number" ? new Response("<html>", { status: value }) : new Response(JSON.stringify(body), { status: 200 });
    const result = await new GeckoTerminalPriceSource(new MemoryPricingCache(), async (input) => {
      const url = String(input);
      if (url.includes("/pools")) return answer(pools, { data: pools });
      if (url.includes("/simple/")) return answer(simple, { data: { attributes: { token_prices: simple === null ? {} : { [CONTRACT]: simple } } } });
      return answer(tokens, { data: { attributes: { price_usd: tokens } } });
    }, opts).getTokenPriceUsd(token()) as SourcePrice;
    return [result.priceUsd, result.marker ?? result.reason ?? null];
  };
  const quiet = [pool("1", "100"), pool("2", "500", "0.0")];

  assert.deepEqual(await read(429, 429, quiet), [2, null], "nobody answered: the deepest pool, as before");
  assert.deepEqual(await read(429, 429, 429), [null, "try3_no_price"], "a silence is never remembered");
  assert.deepEqual(await read("5", "5", quiet, { maxCallsPerWindow: 0 }), [null, "try3_no_price"], "nor is our own limit");
  assert.deepEqual(await read(null, 429, quiet), [null, "try3_no_price"], "/simple answered: refused, but /tokens is asked again");
  assert.deepEqual(await read(429, null, quiet), [null, "NEED_TRY3"]);
  assert.deepEqual(await read(429, 404, quiet), [null, "NEED_TRY3"], "an unknown token is an answer too");
  // /simple gives a price that /tokens does not confirm: an untraded pool only settles it by confirming a quote.
  assert.deepEqual(await read("2.1", 429, quiet), [2, null]);
  assert.deepEqual(await read("9", 429, quiet), [null, "gt_confirm_unavailable"]);
  assert.deepEqual(await read("9", "2.1", quiet), [2, null]);
  assert.deepEqual(await read("2.1", "9", quiet), [null, "gt_simple_unconfirmed"], "/tokens is the quote to confirm");
  assert.deepEqual(await read("2", null, quiet), [null, "gt_simple_unconfirmed"], "/tokens leaves the token unpriced");
  assert.deepEqual(await read("2", null, [pool("2", "500", "3")]), [2, null], "a traded pool still settles it");
});

// CYBER on Cyber (2026-12-22): /tokens answered 429, and the largest reported reserve was a pool nobody
// trades, whose reserve is itself computed from its own price ($6.37 instead of $0.147).
test("GeckoTerminal Try3 checks an untraded pool against the deepest one traded in the last 24h", async () => {
  const pool = (price: string, reserve: string, h24?: string) => ({
    attributes: { base_token_price_usd: price, reserve_in_usd: reserve, ...(h24 === undefined ? {} : { volume_usd: { h24 } }) },
    relationships: { base_token: { data: { id: `base_${CONTRACT}` } } },
  });
  const read = async (pools: unknown[]) => (await new GeckoTerminalPriceSource(new MemoryPricingCache(), async (input) => {
    const url = String(input);
    if (url.includes("/pools")) return new Response(JSON.stringify({ data: pools }), { status: 200 });
    if (url.includes("/simple/")) return new Response(JSON.stringify({ data: { attributes: { token_prices: { [CONTRACT]: "0.2299" } } } }), { status: 200 });
    return new Response("", { status: 429 });
  }).getTokenPriceUsd(token()) as { priceUsd: number | null }).priceUsd;
  const cases: Array<[string, unknown[], number | null]> = [
    ["close prices: the traded pool wins (WBTC on Soneium)", [pool("72693", "5631", "0.0"), pool("45793", "2525", "279")], 45793],
    ["dead pool far from the traded one: no price (CYBER)", [pool("6.37", "8184", "0.0"), pool("0.1475", "217", "1.35")], null],
    ["one tiny trade cannot impose its price", [pool("1", "1000000", "0"), pool("100", "50", "0.01")], null],
    ["the deepest pool is the traded one", [pool("2", "500", "10"), pool("90", "100", "0")], 2],
    ["no traded pool: the deepest one, close to the price GeckoTerminal gives", [pool("0.25", "500", "0"), pool("1", "100")], 0.25],
    ["no traded pool, and the deepest one far from that price: no price", [pool("6.37", "8184", "0")], null],
    ["equal reserves: the order of the answer never matters", [pool("1", "1000", "0"), pool("1", "100", "5"), pool("4", "100", "5")], 1],
    ["equal reserves: the most traded pool", [pool("1", "1000", "0"), pool("1", "100", "5"), pool("4", "100", "6")], null],
    ["an unreadable volume is not a trade", [pool("0.25", "500", "0"), pool("0.2", "100", "Infinity"), pool("0.21", "90", "n/a")], 0.25],
  ];
  for (const [label, pools, expected] of cases) {
    assert.equal(await read(pools), expected, label);
    assert.equal(await read([...pools].reverse()), expected, `${label} (reversed)`);
  }
});

// Same day, no 429 this time: both endpoints gave $0.2299, the price of an untraded pool, and agreed.
test("GeckoTerminal lets a traded pool replace a price it reports itself as untraded", async () => {
  const pool = (price: string, reserve: string, h24: string) => ({
    attributes: { base_token_price_usd: price, reserve_in_usd: reserve, volume_usd: { h24 } },
    relationships: { base_token: { data: { id: `base_${CONTRACT}` } } },
  });
  const dead = pool("0.2299", "1209", "0.0");
  const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  const read = async (opts: { simple?: string | null; volume?: string | null; reserve?: string; pools?: unknown[]; poolsFail?: () => Response }) => {
    const cache = new MemoryPricingCache();
    let poolCalls = 0;
    const result = await new GeckoTerminalPriceSource(cache, async (input) => {
      const url = String(input);
      if (url.includes("/pools")) { poolCalls++; if (opts.poolsFail) return opts.poolsFail(); return opts.pools ? answer({ data: opts.pools }) : new Response("", { status: 429 }); }
      if (url.includes("/simple/")) return opts.simple === null ? new Response("", { status: 429 }) : answer({ data: { attributes: { token_prices: { [CONTRACT]: opts.simple ?? "0.2299" } } } });
      return answer({ data: { attributes: { price_usd: "0.2299", symbol: "CYBER", ...(opts.volume === undefined ? {} : { volume_usd: { h24: opts.volume } }), ...(opts.reserve === undefined ? {} : { total_reserve_in_usd: opts.reserve }) } } });
    }).getTokenPriceUsd(token()) as { priceUsd: number | null };
    return [result.priceUsd, (await cache.getMarker(`GT_OK:base:${CONTRACT}`)) === "GT_OK" ? "GT_OK" : null, poolCalls];
  };

  const live = [dead, pool("0.1475", "217", "1.35")];
  assert.deepEqual(await read({ volume: "0.0", pools: live }), [0.1475, null, 1], "the traded pool wins, nothing is confirmed");
  assert.deepEqual(await read({ volume: "0.0", pools: live, simple: null }), [0.1475, null, 1], "also when /simple did not answer");
  const far = [dead, pool("0.01", "217", "1.35")];
  assert.deepEqual(await read({ volume: "0.0", pools: far }), [null, null, 1], "too far apart: neither is trusted");
  assert.deepEqual(await read({ volume: "0.0", pools: far, simple: null }), [null, null, 1]);

  assert.deepEqual(await read({ volume: "0.0", pools: [dead] }), [0.2299, "GT_OK", 1], "no traded pool: same price as before");
  assert.deepEqual(await read({ volume: "0.0" }), [0.2299, null, 1], "unreadable pools remove no price, and confirm nothing");
  assert.deepEqual(await read({ volume: "0.0", simple: null }), [0.2299, null, 1]);
  const failures: Array<() => Response> = [
    () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); },
    () => new Response("<html>", { status: 200 }),
    () => answer({ data: {} }),
  ];
  for (const poolsFail of failures) for (const simple of [undefined, null]) {
    assert.deepEqual(await read({ volume: "0.0", poolsFail, simple }), [0.2299, null, 1], "a failed pools call removes no price either");
  }
  for (const volume of ["12.5", null, undefined, "", "n/a"]) {
    assert.deepEqual(await read({ volume, pools: live }), [0.2299, "GT_OK", 0], `volume ${volume}: no extra call`);
  }
  // Traded or not, all its pools together are below the floor asked of a single one.
  assert.deepEqual(await read({ volume: "12.5", reserve: "3.2" }), [null, null, 0]);
  assert.deepEqual(await read({ volume: "12.5", reserve: "3.2", simple: null }), [null, null, 0]);
  assert.deepEqual(await read({ volume: "12.5", reserve: "217" }), [0.2299, "GT_OK", 0]);
});

// USDB on Arc (2026-12-23): both endpoints gave $0.00084, the price of a $12 pool, while its deeper pools said $0.56 to $1.
test("GeckoTerminal: a price nobody trades stands only if the deepest pool above the floor supports it", async () => {
  const pool = (price: string, reserve: string) => ({
    attributes: { base_token_price_usd: price, reserve_in_usd: reserve, volume_usd: { h24: "0.0" } },
    relationships: { base_token: { data: { id: `base_${CONTRACT}` } } },
  });
  const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  const read = async (pools: unknown[], simple: string | null = "0.00084") => {
    const cache = new MemoryPricingCache();
    await cache.setMarker(`GT_OK:base:${CONTRACT}`, "GT_OK", 60_000);
    const result = await new GeckoTerminalPriceSource(cache, async (input) => {
      const url = String(input);
      if (url.includes("/pools")) return answer({ data: pools });
      if (url.includes("/simple/")) return simple === null ? new Response("", { status: 429 }) : answer({ data: { attributes: { token_prices: { [CONTRACT]: simple } } } });
      return answer({ data: { attributes: { price_usd: "0.00084", volume_usd: { h24: "0.0" } } } });
    }).getTokenPriceUsd(token()) as SourcePrice;
    const served = (await confirmGtBatchPrices("base", new Map([[CONTRACT, 0.00084]]), null, cache)).size === 1;
    return [result.priceUsd, result.reason ?? null, served];
  };

  const drained = pool("0.00084", "12");
  assert.deepEqual(await read([pool("0.9993", "52199"), drained]), [null, "gt_untraded_price", false], "a deeper pool contradicts it");
  assert.deepEqual(await read([drained]), [null, "gt_untraded_price", false], "no pool above the floor");
  assert.deepEqual(await read([]), [null, "gt_untraded_price", false], "no pool at all");
  assert.deepEqual((await read([drained], null)).slice(0, 2), [null, "gt_untraded_price"], "also when /simple did not answer");
  assert.deepEqual(await read([pool("0.0009", "5000"), drained]), [0.00084, null, true], "the deepest pool agrees");
});

test("GeckoTerminal: its last word replaces the previous one, for the bulk path as during an outage", async () => {
  const pool = (price: string, reserve: string, h24: string) => ({
    attributes: { base_token_price_usd: price, reserve_in_usd: reserve, volume_usd: { h24 } },
    relationships: { base_token: { data: { id: `base_${CONTRACT}` } } },
  });
  const quiet = [pool("2", "500", "0.0")];
  const cache = new MemoryPricingCache();
  let now: { simple: string | null | number; tokens: string | null | number; volume?: string; pools: unknown[] | number };
  const source = new GeckoTerminalPriceSource(cache, async (input) => {
    const url = String(input);
    const answer = (value: unknown, body: unknown) =>
      typeof value === "number" ? new Response("<html>", { status: value }) : new Response(JSON.stringify(body), { status: 200 });
    if (url.includes("/pools")) return answer(now.pools, { data: now.pools });
    if (url.includes("/simple/")) return answer(now.simple, { data: { attributes: { token_prices: now.simple === null ? {} : { [CONTRACT]: now.simple } } } });
    return answer(now.tokens, { data: { attributes: { price_usd: now.tokens, volume_usd: { h24: now.volume ?? "5" } } } });
  });
  // [price of the reading, does the bulk path then serve the $2 of /simple]
  const read = async (simple: string | null | number, tokens: string | null | number, pools: unknown[] | number = quiet, volume?: string) => {
    now = { simple, tokens, pools, volume };
    const price = (await source.getTokenPriceUsd(token()))?.priceUsd;
    return [price, (await confirmGtBatchPrices("base", new Map([[CONTRACT, 2]]), null, cache)).size === 1];
  };
  const confirm = async () => assert.deepEqual(await read("2", "2"), [2, true]);

  await confirm();
  assert.deepEqual(await read("2", null), [null, false], "/tokens no longer prices the token: the bulk path must not either");
  assert.deepEqual(await read(429, 429), [null, false], "nor an outage");
  assert.deepEqual(await read(429, "2"), [2, false], "/tokens alone prices it again, which confirms nothing for /simple");
  assert.deepEqual(await read(429, 429), [2, false], "but the refusal is over");

  await confirm();
  assert.deepEqual(await read("2", "9"), [null, false], "the two endpoints disagree");
  assert.deepEqual(await read(429, 429), [2, false], "a disagreement is not a refusal");

  await confirm();
  assert.deepEqual(await read("2", "2", [pool("2", "500", "0.0"), pool("1.2", "217", "1.35")], "0.0"), [1.2, false], "a traded pool replaces the price");

  assert.deepEqual(await read("2", null), [null, false]);
  assert.deepEqual(await read("2", "2", 429, "0.0"), [2, false], "quoted again by both endpoints: unreadable pools do not keep the refusal");
  assert.deepEqual(await read(429, 429), [2, false], "so an outage does not bring it back");

  await confirm();
  assert.deepEqual(await read("2", 429), [2, true], "a silence of /tokens withdraws nothing");
  assert.deepEqual(await read(429, 429), [2, true]);
  assert.deepEqual(await read("2", "2", 429, "0.0"), [2, true], "nor do unreadable pools");
});

test("GeckoTerminal: no combination of answers leaves an outdated last word behind", async () => {
  // /tokens decides when it answers, /simple otherwise. A quote ends a refusal, a refusal replaces a quote,
  // and only the silence of both endpoints leaves things as they were.
  const key = gtConfirmMarkerKey("base", CONTRACT);
  const pool = (price: string, h24: string) => ({
    attributes: { base_token_price_usd: price, reserve_in_usd: "500", volume_usd: { h24 } },
    relationships: { base_token: { data: { id: `base_${CONTRACT}` } } },
  });
  const silent = 429;
  const cases = [null, NEED_TRY3, GT_OK, GT_UNCONFIRMED].flatMap((before) =>
    ["2", null, silent].flatMap((simple) =>
      ["2", "9", null, silent].flatMap((tokens) =>
        ["5", "0.0"].flatMap((volume) =>
          [[pool("2", "0.0")], [pool("1.2", "5")], silent].map((pools) => ({ before, simple, tokens, volume, pools }))))));
  await Promise.all(cases.map(async ({ before, simple, tokens, volume, pools }) => {
    const cache = new MemoryPricingCache();
    if (before) await cache.setMarker(key, before, 60_000);
    const answer = (value: unknown, body: unknown) => new Response(JSON.stringify(body), { status: value === silent ? 429 : 200 });
    const source = new GeckoTerminalPriceSource(cache, async (input) => {
      const url = String(input);
      if (url.includes("/pools")) return answer(pools, { data: pools });
      if (url.includes("/simple/")) return answer(simple, { data: { attributes: { token_prices: { [CONTRACT]: simple } } } });
      return answer(tokens, { data: { attributes: { price_usd: tokens, volume_usd: { h24: volume } } } });
    }, { maxCallsPerWindow: 10 });
    await source.getTokenPriceUsd(token());
    const after = await cache.getMarker(key);
    const label = `before ${before}, /simple ${simple}, /tokens ${tokens}, volume ${volume}, pools ${JSON.stringify(pools)}: ${after}`;
    const word = tokens === silent ? simple : tokens;
    if (word === silent) assert.equal(after, before, label);
    else if (word === null) assert.equal(after, NEED_TRY3, label);
    else assert.notEqual(after, NEED_TRY3, label);
    if (after === GT_OK) assert.ok(before === GT_OK ? tokens === silent || tokens === simple : simple === "2" && tokens === "2", label);
  }));
  assert.equal(cases.length, 288);
});

// IJN on Base (2026-10-29): simple token_price $0.000214 came from a drained v4 pool,
// /tokens price_usd and the only real pool (IJN/WETH, $3.2k reserve) gave $0.0000046.
function ijnFetch(simple: string | null, tokenPrice: string | null, pools: Array<{ price: string; reserve: string }>) {
  return fetchMock((url) => {
    if (url.includes("/simple/networks/base/token_price/")) {
      return { data: { attributes: { token_prices: { [CONTRACT]: simple } } } };
    }
    if (url.includes(`/networks/base/tokens/${CONTRACT}/pools`)) {
      return {
        data: pools.map((p) => ({
          attributes: { base_token_price_usd: p.price, reserve_in_usd: p.reserve },
          relationships: { base_token: { data: { id: `base_${CONTRACT}` } } },
        })),
      };
    }
    if (url.includes(`/networks/base/tokens/${CONTRACT}`)) {
      return { data: { attributes: { price_usd: tokenPrice, symbol: "IJN", name: "I Just Need" } } };
    }
    throw new Error(`unexpected url ${url}`);
  });
}

test("GeckoTerminal rejects a simple price diverging from /tokens and uses the deepest pool", async () => {
  const cache = new MemoryPricingCache();
  const source = new GeckoTerminalPriceSource(cache, ijnFetch("0.00021457721", "0.000004595024852", [
    { price: "0.000004595024852", reserve: "3261.5957" },
    { price: "0.0003969896901", reserve: "0.000000000000000000001" },
  ]));

  const result = await source.getTokenPriceUsd(token());

  assert.deepEqual(result, { priceUsd: 0.000004595024852, source: "gt", symbol: "IJN", name: "I Just Need" });
  assert.notEqual(await cache.getMarker(`GT_OK:base:${CONTRACT}`), "GT_OK", "a divergent token is never marked confirmed");
});

test("GeckoTerminal leaves a divergent token unpriced when no pool clears the liquidity floor", async () => {
  const source = new GeckoTerminalPriceSource(new MemoryPricingCache(), ijnFetch("0.00021457721", "0.000004595024852", [
    { price: "0.0003969896901", reserve: "0.000000000000000000001" },
  ]));

  const result = await source.getTokenPriceUsd(token());

  assert.equal(result?.priceUsd, null);
  assert.equal(result?.reason, "gt_simple_unconfirmed");
});

test("GeckoTerminal keeps a simple price confirmed by /tokens and marks it GT_OK", async () => {
  const cache = new MemoryPricingCache();
  const source = new GeckoTerminalPriceSource(cache, ijnFetch("0.0000096154", "0.0000096154", []));

  const result = await source.getTokenPriceUsd(token());

  assert.deepEqual(result, { priceUsd: 0.0000096154, source: "gt-batch", symbol: "IJN", name: "I Just Need" });
  assert.equal(await cache.getMarker(`GT_OK:base:${CONTRACT}`), "GT_OK");
});

// Jupiter retired the v2 price API: it answers 404, and the source swallowed that
// through `if (!res.ok) return null`, so every SVM token silently lost its most
// important source. v3 replies with a flat map keyed by mint, holding `usdPrice`.
test("Jupiter prices SVM mints through the live v3 endpoint", async () => {
  const mint = "So11111111111111111111111111111111111111112";
  let calls = 0;
  let seenUrl = "";
  const source = new JupiterPriceSource(
    fetchMock((url) => {
      calls++;
      seenUrl = url;
      return { [mint]: { usdPrice: 123.5, decimals: 9, blockId: 1 } };
    }),
  );

  assert.equal(await source.getTokenPriceUsd(token(evmChain, mint)), null);
  const result = await source.getTokenPriceUsd(token(svmChain, mint));

  assert.deepEqual(result, { priceUsd: 123.5, source: "jupiter" });
  assert.equal(calls, 1);
  assert.match(seenUrl, /^https:\/\/lite-api\.jup\.ag\/price\/v3\?ids=/, "v2 is retired and answers 404");
});

test("CoinGecko refuses a price older than six hours, without a date, or dated in the future", async () => {
  // 22/12/2026: PLS was served at a price 146 h old, 24 % off, as if it were fresh.
  const now = Math.floor(Date.now() / 1000);
  const ask = async (last_updated_at?: number) => {
    let asked = "";
    const source = new CoinGeckoPriceSource(fetchMock((url) => { asked = url; return { pulsechain: { usd: 0.0000038, last_updated_at } }; }));
    const price = await source.getNativePriceUsd(token(), "pulsechain");
    assert.match(asked, /include_last_updated_at=true/);
    return price;
  };
  assert.deepEqual(await ask(now - 5 * 3600), { priceUsd: 0.0000038, source: "coingecko" });
  assert.equal(await ask(now - 7 * 3600), null);
  assert.equal(await ask(now - 146 * 3600), null);
  assert.equal(await ask(undefined), null);
  assert.equal(await ask(Date.now()), null, "milliseconds read as seconds");
  assert.equal(await ask(now + 3600), null);
  assert.ok(await ask(now + 60), "our clock may be a little late");
});

test("CoinGecko simple price parses a verified id", async () => {
  const source = new CoinGeckoPriceSource(
    fetchMock(() => ({
      ethereum: { usd: 3500, last_updated_at: Math.floor(Date.now() / 1000) },
    })),
  );

  const result = (await source.getNativePriceUsd(token(), "ethereum")) as SourcePrice;

  assert.equal(result.priceUsd, 3500);
  assert.equal(result.source, "coingecko");
});

test("Zora prices Base content coins from tokenPrice.priceInUsdc", async () => {
  const source = new ZoraCoinPriceSource(
    fetchMock((url) => {
      assert.equal(url, `https://api-sdk.zora.engineering/coin?address=${CONTRACT}&chain=8453`);
      return {
        zora20Token: {
          address: CONTRACT,
          name: "Surprise",
          symbol: "Surprise",
          tokenPrice: { priceInUsdc: "0.000008379759007" },
        },
      };
    }),
  );

  const result = await source.getTokenPriceUsd(token());

  assert.deepEqual(result, {
    priceUsd: 0.000008379759007,
    source: "zora",
    symbol: "Surprise",
    name: "Surprise",
  });
});

test("Zora ignores non-Base chains and missing token prices", async () => {
  let calls = 0;
  const source = new ZoraCoinPriceSource(
    fetchMock(() => {
      calls++;
      return { zora20Token: { tokenPrice: { priceInUsdc: null } } };
    }),
  );

  assert.equal(await source.getTokenPriceUsd(token(svmChain)), null);
  assert.equal(await source.getTokenPriceUsd(token()), null);
  assert.equal(calls, 1);
});

test("RealT source serves stale Redis registry when API refresh fails", async () => {
  const contract = "0x7af2c0df2789c2620794aeb24b3019fc350c369d";
  const cache = new MemoryCacheStore();
  await cache.set("realt:registry:v2", {
    ts: Date.now() - 7 * 60 * 60 * 1000,
    entries: [[contract, { priceUsd: 50.18, currency: "USD", symbol: "REALTOKEN-PA-SE-VERVANA-T1v2-PLAYA-VENAO-LS" }]],
  });

  let calls = 0;
  const source = new RealTPriceSource(cache, fetchMock(() => {
    calls++;
    return new Response("blocked", { status: 403 });
  }));

  const result = await source.getTokenPriceUsd(token(gnosisChain, contract));

  assert.deepEqual(result, { priceUsd: 50.18, source: "realt", symbol: "REALTOKEN-PA-SE-VERVANA-T1v2-PLAYA-VENAO-LS", name: undefined });
  assert.equal(await source.isKnownRealTContract(token(gnosisChain, contract)), true);
  assert.equal(calls, 1);
});

test("RealT source prices a token from the official WooCommerce product API", async () => {
  const contract = "0x7af2c0df2789c2620794aeb24b3019fc350c369d";
  const source = new RealTPriceSource(new MemoryCacheStore(), fetchMock((url) => {
    if (url === "https://api.realtoken.community/v1/token") return new Response("gone", { status: 404 });
    if (url.includes("/wp-json/wc/store/v1/products") && url.includes("VERVANA")) {
      return [{
        id: 949273,
        name: "Vervana T1v2, Playa Venao, Los Santos, Panama",
        prices: { price: "50180000", currency_code: "USD", currency_minor_unit: 6 },
      }];
    }
    throw new Error(`unexpected url ${url}`);
  }));

  const result = await source.getTokenPriceUsd(realtToken(
    contract,
    "REALTOKEN-PA-SE-VERVANA-T1v2-PLAYA-VENAO-LS",
    "RealToken Vervana T1v2 Playa Venao",
  ));

  assert.deepEqual(result, { priceUsd: 50.18, source: "realt", symbol: "REALTOKEN-PA-SE-VERVANA-T1v2-PLAYA-VENAO-LS", name: "Vervana T1v2, Playa Venao, Los Santos, Panama" });
});

test("RealT source refuses ambiguous WooCommerce product matches", async () => {
  const contract = "0xd358021be065bda24fd1b713b4f9377696b04a3b";
  const source = new RealTPriceSource(new MemoryCacheStore(), fetchMock((url) => {
    if (url === "https://api.realtoken.community/v1/token") return new Response("gone", { status: 404 });
    if (url.includes("/wp-json/wc/store/v1/products") && url.includes("11222")) {
      return [
        { id: 1, name: "11222 E 7 Mile Rd, Detroit, MI 48234", prices: { price: "50460000", currency_code: "USD", currency_minor_unit: 6 } },
        { id: 2, name: "11222 E 7 Mile Rd, Detroit, MI Duplicate", prices: { price: "99990000", currency_code: "USD", currency_minor_unit: 6 } },
      ];
    }
    throw new Error(`unexpected url ${url}`);
  }));

  const result = await source.getTokenPriceUsd(realtToken(
    contract,
    "REALTOKEN-S-11222-E-7-MILE-RD-DETROIT-MI",
    "RealToken 11222 E 7 Mile Rd Detroit MI",
  ));

  assert.equal(result, null);
});

// 2026-11-25 : panne de api.realtoken.community (522 apres ~20 s), sans registre en cache. Avant le
// correctif, chaque vague de jetons relancait un chargement et un scan GNOSIS passait 60 s dans les prix.
const REGISTRY_URL = "https://api.realtoken.community/v1/token";
function countingFetch(registryResponse: () => Response | Promise<Response>) {
  const calls = { registry: 0, other: 0 };
  const impl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === REGISTRY_URL) { calls.registry++; return registryResponse(); }
    calls.other++;
    return jsonResponse([]);
  }) as typeof fetch;
  return { calls, impl };
}
const RT_A = "0x3333333333333333333333333333333333333333";
const RT_B = "0x4444444444444444444444444444444444444444";

test("RealT: an HTTP failure without any registry pauses further loads in the same instance", async () => {
  const { calls, impl } = countingFetch(() => jsonResponse({}, 522));
  const source = new RealTPriceSource(new MemoryCacheStore(), impl);
  for (let i = 0; i < 5; i++) await source.isKnownRealTContract(token(gnosisChain, RT_A));
  await source.getTokenPriceUsd(realtToken(RT_B, "REALTOKEN-S-1-TEST-ST", "RealToken 1 Test St"));
  assert.equal(calls.registry, 1, "a single registry load during the pause, no direct-fetch fallback either");
});

test("RealT: the failure pause is shared with the next scans through the cache", async () => {
  const cache = new MemoryCacheStore();
  const first = countingFetch(() => jsonResponse({}, 522));
  await new RealTPriceSource(cache, first.impl).isKnownRealTContract(token(gnosisChain, RT_A));
  assert.equal(first.calls.registry, 1);
  // Each scan builds its own instance (evm-scan.ts) : the next one must not fetch again.
  const second = countingFetch(() => jsonResponse({}, 522));
  const next = new RealTPriceSource(cache, second.impl);
  for (let i = 0; i < 3; i++) await next.isKnownRealTContract(token(gnosisChain, RT_A));
  assert.equal(second.calls.registry, 0);
});

test("RealT: a network error or an empty registry also pauses the loads", async () => {
  const thrown = countingFetch(() => { throw new Error("timeout"); });
  const a = new RealTPriceSource(new MemoryCacheStore(), thrown.impl);
  for (let i = 0; i < 3; i++) await a.isKnownRealTContract(token(gnosisChain, RT_A));
  assert.equal(thrown.calls.registry, 1);
  const empty = countingFetch(() => jsonResponse([]));
  const b = new RealTPriceSource(new MemoryCacheStore(), empty.impl);
  for (let i = 0; i < 3; i++) await b.isKnownRealTContract(token(gnosisChain, RT_A));
  assert.equal(empty.calls.registry, 1);
});

test("RealT: after the pause, a working API is loaded again and prices the token", async () => {
  const cache = new MemoryCacheStore();
  await cache.set("realt:registry:failed:v1", { ts: Date.now() - 31 * 60 * 1000 }, 60 * 60 * 1000);
  const ok = countingFetch(() => jsonResponse([{ gnosisContract: RT_A, tokenPrice: 52.5, currency: "USD", symbol: "REALTOKEN-A" }]));
  const source = new RealTPriceSource(cache, ok.impl);
  const price = await source.getTokenPriceUsd(realtToken(RT_A, "REALTOKEN-A", "RealToken A"));
  assert.equal(ok.calls.registry, 1);
  assert.equal(price?.priceUsd, 52.5);
});

test("RealT: a stale registry is still served during an outage (no failure pause needed)", async () => {
  const cache = new MemoryCacheStore();
  await cache.set("realt:registry:v2", { ts: Date.now() - 7 * 60 * 60 * 1000, entries: [[RT_A, { priceUsd: 40, currency: "USD", symbol: "REALTOKEN-A" }]] });
  const down = countingFetch(() => jsonResponse({}, 522));
  const source = new RealTPriceSource(cache, down.impl);
  for (let i = 0; i < 3; i++) assert.equal((await source.getTokenPriceUsd(realtToken(RT_A, "REALTOKEN-A", "RealToken A")))?.priceUsd, 40);
  assert.equal(down.calls.registry, 1);
});

test("DefiLlama says which of its prices are fully sure, one by one and in bulk", async () => {
  const at = (confidence?: number) => new DefiLlamaPriceSource((async (url: string) => {
    const keys = decodeURIComponent(String(url).split("/current/")[1]!).split(",");
    return new Response(JSON.stringify({ coins: Object.fromEntries(keys.map((key) => [key, { price: 2, confidence }])) }));
  }) as unknown as typeof fetch);
  const contract = `0x${"a1".repeat(20)}`;
  const token = { key: contract, contract, chain: { key: "BASE", CHAIN: { LLAMA_CHAIN_SLUG: "base" } } } as never;
  const read = async (confidence?: number) => {
    const one = await at(confidence).getTokenPriceUsd(token) as { source: string } | null;
    return [one?.source ?? null, (await at(confidence).batchTokenPrices("base", [contract])).get(contract) ?? null];
  };
  assert.deepEqual(await read(0.99), ["llama-coins", 2]);
  assert.deepEqual(await read(), ["llama-coins", 2]);
  // Left out of the bulk answer: the token is then priced on its own, exchanges first.
  assert.deepEqual(await read(0.94), ["llama-pool", null]);
  assert.deepEqual(await read(0.5), [null, null]);
  assert.deepEqual(await at(0.94).getTokenPriceUsd(token, "coingecko:x"), { priceUsd: 2, source: "llama-map" }, "an identity we mapped ourselves");
});
