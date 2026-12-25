// Run: node --import tsx --test packages/core/src/tokens/discovery.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { boundTokenList, discoverTokensForWallet, getDiscoveryCacheKey, getKnownTokensForChain } from "./discovery.js";
import { MemoryCacheStore } from "../cache/memory-cache.js";
import type { CacheStore } from "../cache/types.js";

const BASE_FIRST3 = ["USDC", "USDT", "WETH"];
const ETH_FIRST5 = ["USDC", "USDT", "DAI", "WETH", "WBTC"];

test("getKnownTokensForChain returns Base registry tokens", async () => {
  const tokens = await getKnownTokensForChain("base");
  const symbols = tokens.map((t) => t.symbol);
  assert.ok(symbols.slice(0, 3).every((s, i) => s === BASE_FIRST3[i]));
  assert.ok(tokens.length >= 3);
  assert.equal(tokens[0]?.contract, "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913");
});

test("getKnownTokensForChain returns Ethereum registry tokens", async () => {
  const tokens = await getKnownTokensForChain("ethereum");
  const symbols = tokens.map((t) => t.symbol);
  assert.ok(symbols.slice(0, 5).every((s, i) => s === ETH_FIRST5[i]));
  assert.equal(tokens[0]?.contract, "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
});

test("the list kept for a wallet is bounded: our own tokens and the oldest ones stay, and it says so", async () => {
  const known = await getKnownTokensForChain("BASE");
  const found = Array.from({ length: 5_010 }, (_, i) => ({ contract: `0x${(i + 1).toString(16).padStart(40, "0")}`, symbol: `N${i}`, name: "Found", decimals: 18 }));
  const errors: string[] = [];
  // The engines put what was just found before what was already known.
  const kept = boundTokenList("BASE", [...found, ...known], errors);
  assert.equal(kept.length, 5_000 + known.length);
  assert.equal(kept[0]!.symbol, "N10");
  assert.match(errors.join(), /^\[DEGRADED\] token list: 10 /);
  const few = [...found.slice(0, 50), ...known];
  assert.equal(boundTokenList("BASE", few, errors), few);
  assert.equal(errors.length, 1);
});

test("discoverTokensForWallet returns registry tokens for Base", async () => {
  const tokens = await discoverTokensForWallet("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "BASE");
  const symbols = tokens.map((t) => t.symbol);
  assert.ok(symbols.slice(0, 3).every((s, i) => s === BASE_FIRST3[i]));
});

test("getDiscoveryCacheKey is stable across moving block ranges", () => {
  assert.equal(
    getDiscoveryCacheKey("0xD8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "BASE"),
    "disc:0xd8da6bf26964af9d7eed9e03e53415d37aa96045:base",
  );
});

test("discoverTokensForWallet combines registry and log-discovered metadata", async () => {
  const tokens = await discoverTokensForWallet("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "BASE", {
    logDiscovery: async () => ({
      contracts: ["0x9999999999999999999999999999999999999999"],
      errors: [],
    }),
    metadata: async (contract) => ({
      token: { contract, symbol: "LOG", name: "Log Token", decimals: 18, source: "logs" },
      errors: [],
    }),
  });
  const symbols = tokens.map((t) => t.symbol);
  assert.ok(symbols.includes("LOG"));
  assert.ok(symbols.slice(0, 3).every((s, i) => s === BASE_FIRST3[i]));
});

test("discoverTokensForWallet keeps registry when log scan errors", async () => {
  const tokens = await discoverTokensForWallet("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "BASE", {
    logDiscovery: async () => ({ contracts: [], errors: ["eth_getLogs failed"] }),
  });
  assert.ok(tokens.length > 0);
});

test("discoverTokensForWallet uses cache as first call and returns cached on second", async () => {
  const cache: CacheStore = new MemoryCacheStore();
  let metadataCalls = 0;
  const metadata = async (contract: string) => {
    metadataCalls++;
    return { token: { contract, symbol: `M${metadataCalls}`, name: "Cached Token", decimals: 18, source: "logs" as const }, errors: [] };
  };
  const context = {
    logDiscovery: async () => ({ contracts: ["0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"], errors: [] }),
    metadata, cache, cacheKey: "test:discovery:cache:key",
  };
  const first = await discoverTokensForWallet("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "BASE", context);
  assert.equal(metadataCalls, 1);
  const second = await discoverTokensForWallet("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "BASE", context);
  assert.equal(metadataCalls, 1);
  assert.deepEqual(second, first);
});

test("discoverTokensForWallet caches explorer discovery with the stable wallet chain key", async () => {
  const cache: CacheStore = new MemoryCacheStore();
  let explorerCalls = 0;
  const context = {
    explorerDiscovery: async () => {
      explorerCalls++;
      return {
        tokens: [{ contract: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", symbol: "IDX", name: "Indexer Token", decimals: 18, source: "indexer" as const }],
        errors: [],
      };
    },
    cache,
    cacheKey: getDiscoveryCacheKey("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "BASE"),
  };

  const first = await discoverTokensForWallet("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "BASE", context);
  const second = await discoverTokensForWallet("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "BASE", context);

  assert.equal(explorerCalls, 1);
  assert.ok(first.some((token) => token.symbol === "IDX"));
  assert.deepEqual(second, first);
});

test("discoverTokensForWallet skips log discovery when a trusted explorer finds tokens", async () => {
  let logCalls = 0;
  const tokens = await discoverTokensForWallet("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "BASE", {
    trustExplorerWhenClean: true,
    explorerDiscovery: async () => ({
      tokens: [{ contract: "0xcccccccccccccccccccccccccccccccccccccccc", symbol: "FAST", name: "Fast Indexer", decimals: 18, source: "indexer" }],
      errors: [],
    }),
    logDiscovery: async () => {
      logCalls++;
      return { contracts: ["0xdddddddddddddddddddddddddddddddddddddddd"], errors: [] };
    },
    metadata: async (contract) => ({ token: { contract, symbol: "LOG", name: "Log Token", decimals: 18, source: "logs" }, errors: [] }),
  });

  assert.equal(logCalls, 0);
  assert.ok(tokens.some((token) => token.symbol === "FAST"));
  assert.ok(!tokens.some((token) => token.symbol === "LOG"));
});

test("discoverTokensForWallet can trust a clean explorer response and skip logs", async () => {
  let logCalls = 0;
  const tokens = await discoverTokensForWallet("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "BASE", {
    trustExplorerWhenClean: true,
    explorerDiscovery: async () => ({ tokens: [], errors: [] }),
    logDiscovery: async () => {
      logCalls++;
      return { contracts: ["0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"], errors: [] };
    },
    metadata: async (contract) => ({ token: { contract, symbol: "LOG", name: "Log Token", decimals: 18, source: "logs" }, errors: [] }),
  });

  assert.equal(logCalls, 0);
  assert.ok(tokens.some((token) => token.symbol === "USDC"));
  assert.ok(!tokens.some((token) => token.symbol === "LOG"));
});

test("discoverTokensForWallet falls back to logs when explorer returns an error", async () => {
  let logCalls = 0;
  const tokens = await discoverTokensForWallet("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "BASE", {
    trustExplorerWhenClean: true,
    explorerDiscovery: async () => ({ tokens: [], errors: ["explorer HTTP 429 for BASE"] }),
    logDiscovery: async () => {
      logCalls++;
      return { contracts: ["0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"], errors: [] };
    },
    metadata: async (contract) => ({ token: { contract, symbol: "LOG", name: "Log Token", decimals: 18, source: "logs" }, errors: [] }),
  });

  assert.equal(logCalls, 1);
  assert.ok(tokens.some((token) => token.symbol === "LOG"));
});

// An explorer hosted by a chain sees old transfers but may lag behind: it adds to the log search, never replaces it.
const OLD_TOKEN = "0xcccccccccccccccccccccccccccccccccccccccc", RECENT_TOKEN = "0xdddddddddddddddddddddddddddddddddddddddd";
async function discoverWithBoth(explorerErrors: string[], logErrors: string[]) {
  const resolved: string[] = [], errors: string[] = [];
  const tokens = await discoverTokensForWallet("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "BASE", {
    errors,
    explorerDiscovery: async () => ({ tokens: explorerErrors.length ? [] : [{ contract: OLD_TOKEN, symbol: "OLD", name: "Old Token", decimals: 18, source: "indexer" as const }], errors: explorerErrors }),
    logDiscovery: async () => ({ contracts: logErrors.length ? [] : [OLD_TOKEN, RECENT_TOKEN], errors: logErrors }),
    metadata: async (contract) => { resolved.push(contract); return { token: { contract, symbol: "LOG", name: "Log Token", decimals: 18, source: "logs" }, errors: [] }; },
  });
  return { found: tokens.map((t) => t.contract).filter((c) => c === OLD_TOKEN || c === RECENT_TOKEN), resolved, errors };
}

test("an untrusted explorer adds its tokens to those of the log search, each one once", async () => {
  assert.deepEqual(await discoverWithBoth([], []), { found: [OLD_TOKEN, RECENT_TOKEN], resolved: [RECENT_TOKEN], errors: [] });
});

test("an untrusted explorer and the log search each survive the failure of the other", async () => {
  assert.deepEqual(await discoverWithBoth(["explorer HTTP 500"], []), { found: [OLD_TOKEN, RECENT_TOKEN], resolved: [OLD_TOKEN, RECENT_TOKEN], errors: ["explorer HTTP 500"] });
  assert.deepEqual(await discoverWithBoth([], ["eth_getLogs failed"]), { found: [OLD_TOKEN], resolved: [], errors: ["eth_getLogs failed"] });
});

test("discoverTokensForWallet survives cache read failure", async () => {
  const brokenCache: CacheStore = {
    get: async () => { throw new Error("cache read error"); },
    set: async () => {}, delete: async () => {}, clear: async () => {}, mget: async () => { throw new Error("cache read error"); }, add: async () => true,
  };
  const tokens = await discoverTokensForWallet("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "BASE", {
    cache: brokenCache, cacheKey: "test:broken:cache",
  });
  assert.ok(tokens.length > 0);
});

test("discoverTokensForWallet survives cache write failure", async () => {
  let metadataCalls = 0;
  const metadata = async (contract: string) => {
    metadataCalls++;
    return { token: { contract, symbol: "F", name: "Fail Token", decimals: 18, source: "logs" as const }, errors: [] };
  };
  const brokenWriteCache: CacheStore = { async get() { return undefined; }, async set() { throw new Error("x"); }, async delete() {}, async clear() {}, async mget() { return []; }, async add() { return true; } };
  const result = await discoverTokensForWallet("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "BASE", {
    logDiscovery: async () => ({ contracts: ["0xdddddddddddddddddddddddddddddddddddddddd"], errors: [] }),
    metadata, cache: brokenWriteCache, cacheKey: "test:broken:write",
  });
  assert.equal(metadataCalls, 1);
  assert.ok(result.length > 0);
});

test("discoverTokensForWallet resolves a bounded number of unknown contracts, says so, and does not remember the partial list", async () => {
  const contracts = Array.from({ length: 2000 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, "0")}`);
  const errors: string[] = [];
  const saved: string[] = [];
  let resolved = 0;
  await discoverTokensForWallet("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "BASE", {
    errors,
    cache: { get: async () => undefined, set: async (key: string) => { saved.push(key); } } as never,
    logDiscovery: async () => ({ contracts, errors: [] }),
    metadata: async (contract) => { resolved += 1; return { token: { contract, symbol: "X", name: "X", decimals: 18, source: "logs" }, errors: [] }; },
  });
  assert.equal(resolved, 500);
  assert.ok(errors.some((error) => /1500 .*unread/.test(error)), errors.join(" | "));
  assert.deepEqual(saved, []);
});

test("a received contract that could not be read is asked again at the next scans, three times at most", async () => {
  const { MemoryCacheStore } = await import("../cache/memory-cache.js");
  const store = new MemoryCacheStore();
  const HELD = "0x" + "ab".repeat(20), BROKEN = "0x" + "cd".repeat(20);
  let up = false;
  const asked: string[] = [];
  const scan = (contracts: string[]) => {
    asked.length = 0;
    return discoverTokensForWallet("0x" + "11".repeat(20), "UNLISTED", {
      retry: { cache: store, key: "disc:x:retry" },
      logDiscovery: async () => ({ contracts, errors: [] }),
      metadata: async (contract) => {
        asked.push(contract);
        return up && contract === HELD ? { token: { contract, symbol: "HELD", name: "Held", decimals: 18 }, errors: [] } : { token: null, errors: ["unavailable"] };
      },
    });
  };
  assert.deepEqual(await scan([HELD, BROKEN]), []);
  up = true;
  assert.deepEqual((await scan([])).map((t) => t.symbol), ["HELD"]);
  assert.deepEqual(asked, [HELD, BROKEN]);
  await scan([]);
  assert.deepEqual(asked, [BROKEN]);
  await scan([]);
  await scan([]);
  assert.deepEqual(asked, [], "given up");
});

test("a contract to ask again goes before the new ones, however many arrive", async () => {
  const { MemoryCacheStore } = await import("../cache/memory-cache.js");
  const store = new MemoryCacheStore();
  const HELD = "0x" + "ab".repeat(20);
  let up = false;
  const scan = (contracts: string[]) => discoverTokensForWallet("0x" + "11".repeat(20), "UNLISTED", {
    errors: [],
    retry: { cache: store, key: "disc:y:retry" },
    logDiscovery: async () => ({ contracts, errors: [] }),
    metadata: async (contract) => up && contract === HELD
      ? { token: { contract, symbol: "HELD", name: "Held", decimals: 18 }, errors: [] }
      : { token: null, errors: ["unavailable"] },
  });
  await scan([HELD]);
  up = true;
  const crowd = Array.from({ length: 600 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, "0")}`);
  assert.deepEqual((await scan(crowd)).map((t) => t.symbol), ["HELD"]);
});

test("a full waiting list is asked whole at every scan, and still leaves room for new contracts", async () => {
  const { MemoryCacheStore } = await import("../cache/memory-cache.js");
  const store = new MemoryCacheStore();
  const batch = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `0x${prefix}${i.toString(16).padStart(38, "0")}`);
  const waiting = batch("aa", 100);
  let up = false;
  const asked = new Set<string>();
  const scan = (contracts: string[]) => {
    asked.clear();
    return discoverTokensForWallet("0x" + "11".repeat(20), "UNLISTED", {
      errors: [],
      retry: { cache: store, key: "disc:z:retry" },
      logDiscovery: async () => ({ contracts, errors: [] }),
      metadata: async (contract) => {
        asked.add(contract);
        return up && contract.startsWith("0xaa") ? { token: { contract, symbol: "HELD", name: "Held", decimals: 18 }, errors: [] } : { token: null, errors: ["unavailable"] };
      },
    });
  };
  await scan(waiting);
  await scan(batch("b1", 500));
  assert.ok(waiting.every((contract) => asked.has(contract)));
  assert.equal(asked.size, 500, "the 100 that wait and 400 new ones");
  up = true;
  const found = await scan(batch("b2", 500));
  assert.equal(found.length, 100, "none of them was pushed out by the crowds");
});

// 2026-12-25 : sur les réseaux ZK Stack, le contrat système de l'ETH annonce chaque frais comme un transfert de jeton. Il
// n'a pas de fiche : le lire à chaque passage rendait la lecture incomplète.
test("a contract that carries the native coin is never read as a token", async () => {
  const NATIVE = "0x000000000000000000000000000000000000800a", OTHER = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  for (const chain of ["ZKSYNC_ERA", "ABSTRACT", "LENS", "ZKLINKNOVA"]) {
    const asked: string[] = [], errors: string[] = [];
    await discoverTokensForWallet("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", chain, {
      errors,
      logDiscovery: async () => ({ contracts: [NATIVE, OTHER], errors: [] }),
      metadata: async (contract) => { asked.push(contract); return { token: null, errors: contract === NATIVE ? ["name unavailable"] : [] }; },
    });
    assert.deepEqual([asked, errors], [[OTHER], []], chain);
  }
});
