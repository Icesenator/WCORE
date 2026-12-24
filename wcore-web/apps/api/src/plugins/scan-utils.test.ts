import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  getScanResultCacheKey,
  getEngineCacheForScan,
  hasCachedValue,
  isRetriableNonEvmResult,
  saveScanResult,
  shouldCacheAssets,
  calcCleanChainValue,
  getBalanceCacheKey,
  readBalanceCache,
  BALANCE_CACHE_TTL_MS,
  runWithTimeout,
  scanResultCacheFor,
} from "./scan-utils.js";
import { listenerCount } from "node:events";
import { detectScam, EvmRpc, getEvmWalletAssets, getEvmWalletsAssets, MemoryPricingCache, type WalletAssets } from "@wcore/core";
import { buildChainScan } from "../server-helpers.js";
import { applyDeFiPositionMirrorsToWalletAssets } from "./gsheet.js";
import type { ChainScan } from "@wcore/shared";

// Minimal in-memory cache for tests
class TestCache {
  private store = new Map<string, { value: unknown; expiresAt: number }>();
  async get<T>(key: string): Promise<T | undefined> {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) { this.store.delete(key); return undefined; }
    return entry.value as T;
  }
  async set(key: string, value: unknown, ttlMs: number): Promise<void> {
    this.store.set(key, { value, expiresAt: Date.now() + ttlMs });
  }
  async mget<T>(keys: string[]): Promise<(T | undefined)[]> {
    return Promise.all(keys.map((key) => this.get<T>(key)));
  }
}

function makeAssets(overrides: Partial<WalletAssets> = {}): WalletAssets {
  return {
    chain: "BASE",
    chainName: "Base",
    native: { symbol: "ETH", balance: 0, priceEur: null, valueEur: null },
    tokens: [],
    errors: [],
    totalValueEur: 0,
    scanMs: 100,
    ...overrides,
  };
}

function makeChainScan(overrides: Partial<ChainScan> = {}): ChainScan {
  return {
    chainKey: "BASE",
    chainName: "Base",
    vm: "EVM",
    native: { contract: "native", symbol: "ETH", name: "Ether", decimals: 18, balance: 1, priceEur: 3000, priceSource: "pricing-cascade", valueEur: 3000, flags: [] },
    tokens: [],
    totals: { valueEur: 3000, tokenCount: 1, pricedCount: 1 },
    errors: [],
    degraded: false,
    fxRate: 0.92,
    scanMs: 100,
    cachedAt: null,
    scriptVersion: "0.2.0",
    ...overrides,
  };
}

describe("getScanResultCacheKey", () => {
  it("normalizes address and chain to lowercase", () => {
    const key = getScanResultCacheKey("0xABC123", "ETHEREUM");
    assert.equal(key, "scan:result:0xabc123:ethereum");
  });
});

describe("getBalanceCacheKey", () => {
  it("normalizes to lowercase", () => {
    const key = getBalanceCacheKey("ETHEREUM", "0xABC");
    assert.equal(key, "bal_cache:ethereum:0xabc");
  });
});

describe("getEngineCacheForScan", () => {
  it("returns the cache unchanged", () => {
    const cache = new TestCache();
    assert.equal(getEngineCacheForScan(false, "EVM", cache as never), cache as never);
  });
});

describe("hasCachedValue", () => {
  it("returns true when tokens exist", () => {
    assert.equal(hasCachedValue(makeAssets({ tokens: [{ contract: "0x1", symbol: "USDC", name: "USD Coin", balance: 100, decimals: 6, priceEur: 1 } as any] })), true);
  });
  it("returns true when native balance > 0 with price", () => {
    assert.equal(hasCachedValue(makeAssets({ native: { symbol: "ETH", balance: 1, priceEur: 3000, valueEur: 3000 } })), true);
  });
  it("returns false when native balance > 0 without price", () => {
    assert.equal(hasCachedValue(makeAssets({ native: { symbol: "ETH", balance: 1, priceEur: null, valueEur: null } })), false);
  });
  it("returns false for empty wallet", () => {
    assert.equal(hasCachedValue(makeAssets()), false);
  });
});

describe("isRetriableNonEvmResult", () => {
  it("returns false when has value", () => {
    assert.equal(isRetriableNonEvmResult(makeAssets({ tokens: [{ contract: "0x1", symbol: "USDC", name: "USD Coin", balance: 100, decimals: 6, priceEur: 1 } as any] })), false);
  });
  it("returns true for RPC error with no value", () => {
    assert.equal(isRetriableNonEvmResult(makeAssets({ errors: ["rpc timeout"] })), true);
  });
  it("returns true for 429 error", () => {
    assert.equal(isRetriableNonEvmResult(makeAssets({ errors: ["HTTP 429"] })), true);
  });
  it("returns false for non-retriable error", () => {
    assert.equal(isRetriableNonEvmResult(makeAssets({ errors: ["some other error"] })), false);
  });
});

describe("shouldCacheAssets", () => {
  it("returns true for clean result with value", () => {
    assert.equal(shouldCacheAssets(makeAssets({ tokens: [{ contract: "0x1", symbol: "USDC", name: "USD Coin", balance: 100, decimals: 6, priceEur: 1 } as any], totalValueEur: 100 })), true);
  });
  it("returns false for errors", () => {
    assert.equal(shouldCacheAssets(makeAssets({ errors: ["token accounts: no data"] })), false);
  });
  it("returns true for valuable degraded results with only non-critical errors", () => {
    assert.equal(shouldCacheAssets(makeAssets({
      tokens: [
        { contract: "0x1", symbol: "WBTC", name: "Wrapped BTC", balance: 0.002, decimals: 8, priceEur: 54000 } as any,
        { contract: "0x2", symbol: "SPAM", name: "Airdropped Spam", balance: 1, decimals: 18, priceEur: null } as any,
      ],
      totalValueEur: 108,
      errors: [
        "https://1rpc.io/eth: RPC error -32001: usage limit",
        "SPAM price: NO_PRICE",
      ],
    })), true);
  });
  it("returns false for empty wallet", () => {
    assert.equal(shouldCacheAssets(makeAssets()), false);
  });
  it("returns false for native balance without price", () => {
    assert.equal(shouldCacheAssets(makeAssets({ native: { symbol: "ETH", balance: 1, priceEur: null, valueEur: null } })), false);
  });
  it("returns false for major token without price", () => {
    assert.equal(shouldCacheAssets(makeAssets({
      tokens: [{ contract: "0x1", symbol: "ETH", name: "Ether", balance: 1, decimals: 18, priceEur: null } as any],
      errors: ["ETH price: NO_PRICE"],
    })), false);
  });
});

describe("calcCleanChainValue", () => {
  const mockDetectScam = (symbol: string, _name: string, _balance: number, _priceEur: number | null, _contract: string) => ({
    isSuspicious: symbol === "SCAM",
    level: "info" as const,
    reason: null,
    weight: 0,
  });

  it("a row that cannot be judged does not bring the scams back", () => {
    const row = (symbol: string, valueEur: number) => ({ contract: symbol, symbol, name: symbol, decimals: 18, balance: 1, priceEur: valueEur, priceSource: "defillama", valueEur, flags: [] }) as any;
    const chain = makeChainScan({ totals: { valueEur: 4000, tokenCount: 3, pricedCount: 3 }, tokens: [row("SCAM", 900), row("ODD", 100)] });
    const detect = ((symbol: string) => { if (symbol === "ODD") throw new Error("odd"); return { isSuspicious: symbol === "SCAM" }; }) as any;
    assert.equal(calcCleanChainValue(chain, detect), 3100);
  });

  // The total of a chain is always the sum of its rows.
  const native = { contract: "native", symbol: "ETH", name: "Ether", decimals: 18, balance: 0, priceEur: 3000, priceSource: "pricing-cascade", valueEur: 0, flags: [] } as any;

  it("keeps a large balance of the chain's own currency", () => {
    const pls = { ...native, symbol: "PLS", name: "PLS", balance: 90_000_000, priceEur: 0.00002, valueEur: 1800 };
    assert.equal(calcCleanChainValue(makeChainScan({ chainKey: "PULSECHAIN", native: pls, totals: { valueEur: 1800, tokenCount: 0, pricedCount: 1 } }), detectScam), 1800);
  });
  it("counts a large holding of an identified contract, not a false price on a token without a known market", () => {
    const row = (contract: string, symbol: string, name: string, balance: number, priceEur: number) => ({ contract, symbol, name, decimals: 18, balance, priceEur, priceSource: "dexscreener", valueEur: balance * priceEur, flags: [] }) as any;
    const usdt0 = row("0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb", "USDT0", "USDT0", 500_000, 0.87);
    const bonsai = row("0x474f4cb764df9da079d94052fed39625c147c12c", "BONSAI", "Bonsai Token", 1_491.775, 73.23642618);
    const total = usdt0.valueEur + bonsai.valueEur;
    assert.equal(Math.round(calcCleanChainValue(makeChainScan({ native, totals: { valueEur: total, tokenCount: 2, pricedCount: 2 }, tokens: [usdt0, bonsai] }), detectScam)), 435_000);
  });
  it("returns total when no scam tokens", () => {
    const chain = makeChainScan({ totals: { valueEur: 1000, tokenCount: 2, pricedCount: 2 } });
    assert.equal(calcCleanChainValue(chain, mockDetectScam as any), 1000);
  });
  it("subtracts scam token value", () => {
    const chain = makeChainScan({
      native,
      totals: { valueEur: 1000, tokenCount: 2, pricedCount: 2 },
      tokens: [
        { contract: "0x1", symbol: "USDC", name: "USD Coin", decimals: 6, balance: 100, priceEur: 1, priceSource: "pricing-cascade", valueEur: 100, flags: [] },
        { contract: "0x2", symbol: "SCAM", name: "Scam Token", decimals: 18, balance: 1000, priceEur: 0.9, priceSource: "pricing-cascade", valueEur: 900, flags: [] },
      ] as any[],
    });
    assert.equal(calcCleanChainValue(chain, mockDetectScam as any), 100);
  });
  it("zone ATLAS : le ZRO natif au-delà de 100 000 unités reste dans le total", () => {
    const alwaysSuspicious = () => ({ isSuspicious: true, level: "scam" as const, reason: "x", weight: 9 });
    const native = { contract: "", symbol: "ZRO", name: "ZRO", decimals: 12, balance: 250_000, priceEur: 1.5, priceSource: "pricing-cascade", valueEur: 375_000, flags: [] };
    const atlas = makeChainScan({ chainKey: "ZERO_ATLAS", native: native as any, totals: { valueEur: 375_000, tokenCount: 1, pricedCount: 1 } });
    assert.equal(calcCleanChainValue(atlas, alwaysSuspicious as any), 375_000);
    const lower = makeChainScan({ chainKey: "zero_atlas", native: native as any, totals: { valueEur: 375_000, tokenCount: 1, pricedCount: 1 } });
    assert.equal(calcCleanChainValue(lower, alwaysSuspicious as any), 375_000);
    const real = makeChainScan({ chainKey: "ZERO_ATLAS", native: native as any, totals: { valueEur: 375_000, tokenCount: 1, pricedCount: 1 } });
    assert.equal(calcCleanChainValue(real, detectScam), 375_000);
    const other = makeChainScan({ chainKey: "BASE", native: native as any, totals: { valueEur: 375_000, tokenCount: 1, pricedCount: 1 } });
    assert.equal(calcCleanChainValue(other, alwaysSuspicious as any), 0);
  });
  it("never returns negative", () => {
    const chain = makeChainScan({ native, totals: { valueEur: 1000, tokenCount: 1, pricedCount: 1 }, tokens: [{ contract: "0x1", symbol: "SCAM", name: "Scam", decimals: 18, balance: 1000, priceEur: 1, priceSource: "pricing-cascade", valueEur: 1000, flags: [] }] as any[] });
    assert.equal(calcCleanChainValue(chain, mockDetectScam as any), 0);
  });
  it("removes a suspicious row, and it alone, from a total built with a coin, a DeFi position and a debt", () => {
    const row = (symbol: string, valueEur: number, extra: object = {}) => ({ contract: `0x${symbol}`, symbol, name: symbol, balance: 1, decimals: 18, priceEur: Math.abs(valueEur), valueEur, ...extra });
    const defi = { protocol: "aave-v3", type: "supply" };
    const assets = { chain: "BASE", chainName: "Base", native: { symbol: "ETH", balance: 1, priceEur: 1000.11, valueEur: 1000.11 }, errors: [], scanMs: 1,
      tokens: [row("USDC", 100.22), row("aUSDC", 50.33, { defi }), row("vDebt", -20.44, { defi }), row("SCAM", 900.55)], totalValueEur: 0 } as unknown as WalletAssets;
    // The total is the one the scan makes: the step on DeFi positions, then the answer.
    const chain = buildChainScan("BASE", applyDeFiPositionMirrorsToWalletAssets("BASE", "0x17d518736ee9341dcdc0a2498e013d33cfcdd080", assets));
    assert.deepEqual(chain.tokens.map((t) => t.flags.includes("DEFI")), [false, true, true, false]);
    assert.equal(chain.totals.valueEur, 2030.77);
    assert.equal(calcCleanChainValue(chain, mockDetectScam as any), 1130.22);
  });
  it("preserves a legitimate net DeFi debt", () => {
    const chain = makeChainScan({
      totals: { valueEur: -100, tokenCount: 1, pricedCount: 1 },
      tokens: [{ contract: "0x1", symbol: "Comp WETH Borrow", name: "Compound V3 Borrowed [Flex]", decimals: 18, balance: -0.1, priceEur: 1000, priceSource: "pricing-cascade", valueEur: -100, flags: ["DEFI"] }] as any[],
    });
    assert.equal(calcCleanChainValue(chain, mockDetectScam as any), -100);
  });
  it("keeps the real holdings whatever a scam claims to be worth", () => {
    const token = (symbol: string, valueEur: number) => ({ contract: "0x1", symbol, name: symbol, decimals: 18, balance: 1, priceEur: valueEur, priceSource: "pricing-cascade", valueEur, flags: [] });
    const chain = makeChainScan({ native, totals: { valueEur: 1e24 + 250, tokenCount: 2, pricedCount: 2 }, tokens: [token("USDC", 250), token("SCAM", 1e24)] as any[] });
    assert.equal(calcCleanChainValue(chain, mockDetectScam as any), 250);
  });
  it("handles detectScam throwing gracefully", () => {
    const throwingDetectScam = () => { throw new Error("boom"); };
    const chain = makeChainScan({ totals: { valueEur: 500, tokenCount: 1, pricedCount: 1 } });
    assert.equal(calcCleanChainValue(chain, throwingDetectScam as any), 500);
  });
});

describe("readBalanceCache", () => {
  it("returns null on cache miss", async () => {
    const cache = new TestCache();
    const result = await readBalanceCache(cache as any, "BASE", "0x123");
    assert.equal(result, null);
  });
  it("returns cached entry when fresh", async () => {
    const cache = new TestCache();
    const entry = { nativeBalance: "1000000000000000000", nativePriceEur: 3000, tokens: [], block: 100, ts: Date.now() };
    await cache.set("bal_cache:base:0x123", entry, BALANCE_CACHE_TTL_MS);
    const result = await readBalanceCache(cache as any, "BASE", "0x123");
    assert.deepEqual(result, entry);
  });
  it("returns null when expired", async () => {
    const cache = new TestCache();
    const entry = { nativeBalance: "0", nativePriceEur: null, tokens: [], block: 100, ts: Date.now() - BALANCE_CACHE_TTL_MS - 1 };
    await cache.set("bal_cache:base:0x123", entry, 1);
    const result = await readBalanceCache(cache as any, "BASE", "0x123");
    assert.equal(result, null);
  });
});

describe("runWithTimeout parent signal", () => {
  it("aborts the running work when the parent job is cancelled", async () => {
    const parent = new AbortController();
    let seen: AbortSignal | undefined;
    // The deadline is deliberately far away: if the parent link were missing, the
    // timeout would abort the signal anyway and a plain assertion would pass for the
    // wrong reason. Only a prompt rejection proves the cancellation propagated.
    const started = Date.now();
    const handle = runWithTimeout<string>((signal) => {
      seen = signal;
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }, 60_000, parent.signal);

    parent.abort();
    await assert.rejects(handle.promise);
    // A TTL guard used to only relabel the job while this work kept running.
    assert.equal(seen?.aborted, true, "the parent cancellation must reach the running work");
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1000, `cancellation must be prompt, took ${elapsed}ms`);
  });

  it("starts already cancelled when the job is gone before the chain begins", async () => {
    const parent = new AbortController();
    parent.abort();
    let seen: AbortSignal | undefined;
    const handle = runWithTimeout<string>((signal) => {
      seen = signal;
      return Promise.resolve("done");
    }, 60_000, parent.signal);

    await handle.promise.catch(() => undefined);
    assert.equal(seen?.aborted, true, "a chain queued behind a cancelled job must not start fresh");
  });

  it("detaches from the parent signal once the work settles", async () => {
    const parent = new AbortController();
    // One job signal is shared by every chain it covers; leaving listeners attached
    // piles them up on a single signal.
    for (let i = 0; i < 50; i++) {
      const handle = runWithTimeout<string>(() => Promise.resolve("ok"), 60_000, parent.signal);
      await handle.promise;
    }
    // AbortSignal is an EventTarget, which node:events supports at runtime but the
    // ambient typing here only describes EventEmitter.
    const attached = listenerCount(parent.signal as unknown as Parameters<typeof listenerCount>[0], "abort");
    assert.equal(attached, 0, "every linked listener must be removed once its chain settles");
  });
});

describe("scanResultCacheFor", () => {
  const TOKEN = "0x00000000000000000000000000000000000000aa";

  it("keeps a strict token scan out of the shared scan result cache, both ways", async () => {
    const store = new TestCache();
    await store.set("full", { tokens: 12 }, 60_000);
    const strict = scanResultCacheFor(store as never, true, [TOKEN]);
    assert.deepEqual(await strict.mget(["full"]), [undefined], "a strict scan is not served from the shared cache");
    await strict.set("partial", { tokens: 1 }, 60_000);
    assert.equal(await store.get("partial"), undefined, "a partial result never enters the shared cache");
    assert.deepEqual(await store.get("full"), { tokens: 12 }, "the existing entry is left untouched");
  });

  it("answers a plain scan only from a plain entry, without its bookkeeping field", async () => {
    const store = new TestCache();
    const custom = scanResultCacheFor(store as never, false, [TOKEN]);
    await custom.set("k", { tokens: 3 }, 60_000);
    assert.deepEqual(await store.get("k"), { tokens: 3, scannedCustomTokens: [TOKEN] }, "the entry records what was looked up");
    const plain = scanResultCacheFor(store as never, false, []);
    assert.deepEqual(await plain.mget(["k", "missing"]), [undefined, undefined], "a token someone else added never enters a plain scan");
    await plain.set("k", { tokens: 2 }, 60_000);
    assert.deepEqual(await plain.mget(["k"]), [{ tokens: 2 }]);
    // Strict without a token list filters nothing: it is a plain scan.
    assert.deepEqual(await scanResultCacheFor(store as never, true, []).mget(["k"]), [{ tokens: 2 }]);
  });

  it("answers a custom token scan only from an entry that looked up the same tokens", async () => {
    const store = new TestCache();
    const OTHER = "0x00000000000000000000000000000000000000bb";
    await scanResultCacheFor(store as never, false, []).set("plain", { tokens: 2 }, 60_000);
    await scanResultCacheFor(store as never, false, [TOKEN.toUpperCase().replace("0X", "0x"), OTHER]).set("both", { tokens: 4 }, 60_000);
    await store.set("legacy", { tokens: 9 }, 60_000); // written before this field existed

    const wantsOne = scanResultCacheFor(store as never, false, [TOKEN]);
    assert.deepEqual(await wantsOne.mget(["plain", "both", "legacy"]), [undefined, undefined, undefined]);
    const wantsBoth = scanResultCacheFor(store as never, false, [OTHER, TOKEN]);
    assert.deepEqual(await wantsBoth.mget(["both"]), [{ tokens: 4 }], "order and case do not matter");
    const wantsMore = scanResultCacheFor(store as never, false, [TOKEN, "0x00000000000000000000000000000000000000cc"]);
    assert.deepEqual(await wantsMore.mget(["both"]), [undefined], "one token never looked up is enough to rescan");
  });
});

describe("saveScanResult", () => {
  const full = () => makeAssets({ tokens: [{ contract: "0x1", symbol: "USDC", name: "USD Coin", balance: 100, decimals: 6, priceEur: 1 } as any], totalValueEur: 100 });
  const partial = () => ({ ...full(), totalValueEur: 40, errors: ["[DEGRADED] ABC balance unavailable"] });
  const HOURS = 6 * 60 * 60 * 1000;
  const store = () => {
    const data = new Map<string, any>(), ttls: number[] = [];
    return { data, ttls, async mget(keys: string[]) { return keys.map((k) => data.get(k)); }, async set(k: string, v: any, ttl: number) { data.set(k, v); ttls.push(ttl); } };
  };
  it("keeps a complete result for the whole time", async () => {
    const cache = store();
    await saveScanResult(cache as never, "k", full(), HOURS);
    assert.deepEqual(cache.ttls, [HOURS]);
  });
  it("keeps a result with unread balances, or one landed after its deadline, ten minutes only", async () => {
    const cache = store();
    await saveScanResult(cache as never, "a", partial(), HOURS);
    await saveScanResult(cache as never, "b", full(), HOURS, true);
    assert.deepEqual(cache.ttls, [600_000, 600_000]);
  });
  it("never replaces a complete result with a partial one, and does the other way round", async () => {
    const cache = store();
    await saveScanResult(cache as never, "k", partial(), HOURS);
    await saveScanResult(cache as never, "k", partial(), HOURS);
    await saveScanResult(cache as never, "k", full(), HOURS);
    await saveScanResult(cache as never, "k", partial(), HOURS);
    await saveScanResult(cache as never, "k", full(), HOURS, true);
    assert.equal(cache.data.get("k").totalValueEur, 100);
    assert.deepEqual(cache.ttls, [600_000, 600_000, HOURS]);
  });
  it("keeps ten minutes only a result whose token search failed", async () => {
    const cache = store();
    await saveScanResult(cache as never, "k", { ...full(), errors: ["discovery failed; using cached tokens"] }, HOURS);
    assert.deepEqual(cache.ttls, [600_000]);
  });
  it("keeps ten minutes only a result that shows an older value, stopped early or misses a position", async () => {
    for (const error of [
      "[DEGRADED] ETH balance: no_consensus, using cache fallback",
      "[DEGRADED] bank balances: using cached fallback (REST failed)",
      "[DEGRADED] token accounts: preserving positive cache (empty live response uncorroborated)",
      "[DEGRADED] sonic pricing stopped: the caller has left",
      "[compound-v3] nodes disagree or do not answer",
      "[compound-v3] discoverer failed: HTTP 429",
      "delegations HTTP 503",
      "unbonding fetch: timeout",
      "rewards error: code 2",
    ]) {
      const cache = store();
      await saveScanResult(cache as never, "k", { ...full(), errors: [error] }, HOURS);
      assert.deepEqual(cache.ttls, [600_000], error);
    }
  });
  it("keeps for the whole time a result that another reading would not improve", async () => {
    for (const error of [
      "[DEGRADED] token list: 12 recent tokens left out",
      "[DEGRADED] log discovery: 40 contracts left unread",
      "[logs] PARTIAL coverage none of 0x1-0x2; pending 0x1-0x2; chunks 0/1",
      "[compound-v3] [0xe3] invalid cached cToken skipped: x",
      "explorer HTTP 402 for BASE",
      "native price: NO_PRICE",
    ]) {
      const cache = store();
      await saveScanResult(cache as never, "k", { ...full(), errors: [error] }, HOURS);
      assert.deepEqual(cache.ttls, [HOURS], error);
    }
  });
  it("never replaces a complete result with a real reading whose known tokens did not answer", async () => {
    // The node gives the native balance and stays silent on every contract.
    const answer = (req: { id: number; method: string }) => {
      const known: Record<string, unknown> = { eth_chainId: "0x92", eth_blockNumber: "0x4c4b400", eth_getBalance: "0xde0b6b3a7640000", eth_getLogs: [] };
      return { jsonrpc: "2.0", id: req.id, ...(req.method in known ? { result: known[req.method] } : { error: { code: -32603, message: "internal error" } }) };
    };
    const fetchImpl = (async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      return new Response(JSON.stringify(Array.isArray(body) ? body.map(answer) : answer(body)), { status: 200 });
    }) as unknown as typeof fetch;
    const none = { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null };
    const opts = () => ({
      rpc: new EvmRpc(fetchImpl), sharedPriceCache: new MemoryPricingCache(), fxRate: 1,
      sources: { defillama: { ...none, getNativePriceUsd: async () => 1 }, dexscreener: none, geckoterminal: none, coingecko: none, jupiter: none, onchainV3: none },
    });
    const owner = "0x00000000000000000000000000000000000000a1";
    for (const assets of [
      await getEvmWalletAssets(owner, "SONIC", opts()),
      (await getEvmWalletsAssets([owner], "SONIC", opts())).wallets[0]!.assets,
    ]) {
      assert.equal(assets.totalValueEur, 1, "the reading is worth keeping: only the tokens are missing");
      const cache = store();
      await saveScanResult(cache as never, "k", full(), HOURS);
      await saveScanResult(cache as never, "k", assets, HOURS);
      assert.equal(cache.data.get("k").totalValueEur, 100, assets.errors.join(" | "));
    }
  });
});
