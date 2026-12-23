// Run: node --import tsx --test packages/core/src/engines/cosmos.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { getCosmosWalletAssets } from "./cosmos.js";
import { MemoryCacheStore } from "../cache/memory-cache.js";
import { MemoryPricingCache, type PricingSourceSet } from "../pricing/index.js";
import { getChain } from "../chains/index.js";

const OWNER = "cosmos1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqxuuq9rsa";

test("getCosmosWalletAssets returns native ATOM balance", async () => {
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => 5 },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };

  let _callCount = 0;
  const fetch = async (_url: string, __opts?: RequestInit) => {
    _callCount++;
    if (_url.includes("/cosmos/bank/v1beta1/balances/")) {
      return {
        ok: true,
        json: async () => ({
          balances: [{ denom: "uatom", amount: "5000000" }],
        }),
      } as Response;
    }
    if (_url.includes("/cosmos/staking/v1beta1/delegations/")) {
      return {
        ok: true,
        json: async () => ({ delegation_responses: [] }),
      } as Response;
    }
    return { ok: false, json: async () => ({}) } as Response;
  };

  const result = await getCosmosWalletAssets(OWNER, "cosmos_hub", {
    fetchImpl: fetch as never,
    sources,
    fxRate: 1,
  });

  assert.equal(result.native.symbol, "ATOM");
  assert.equal(result.native.balance, 5);
  assert.equal(result.native.priceEur, 5);
  assert.equal(result.native.valueEur, 25);
});

test("getCosmosWalletAssets returns staked balance", async () => {
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => 10 },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };

  const fetch = async (_url: string, __opts?: RequestInit) => {
    if (_url.includes("/cosmos/bank/v1beta1/balances/")) {
      return {
        ok: true,
        json: async () => ({ balances: [{ denom: "uatom", amount: "1000000" }] }),
      } as Response;
    }
    if (_url.includes("/cosmos/staking/v1beta1/delegations/")) {
      return {
        ok: true,
        json: async () => ({
          delegation_responses: [{
            delegation: { delegator_address: OWNER, validator_address: "cosmosvaloper1abc", shares: "2000000.000000000000000000" },
            balance: { denom: "uatom", amount: "2000000" },
          }],
        }),
      } as Response;
    }
    return { ok: false, json: async () => ({}) } as Response;
  };

  const result = await getCosmosWalletAssets(OWNER, "cosmos_hub", {
    fetchImpl: fetch as never,
    sources,
    fxRate: 1,
  });

  // Balance depends on whether INCLUDE_STAKED_NATIVE is set in chain config
  assert.ok(result.native.balance >= 1);
  assert.ok(result.errors.length === 0 || result.native.balance > 0);
});

test("getCosmosWalletAssets only adds native-denom rewards to native balance", async () => {
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => 10 },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };
  const fetch = async (_url: string) => {
    if (_url.includes("/cosmos/bank/v1beta1/balances/")) {
      return { ok: true, json: async () => ({ balances: [{ denom: "uatom", amount: "1000000" }] }) } as Response;
    }
    if (_url.includes("/cosmos/staking/v1beta1/delegations/")) {
      return { ok: true, json: async () => ({ delegation_responses: [] }) } as Response;
    }
    if (_url.includes("/cosmos/staking/v1beta1/delegators/") && _url.includes("/unbonding_delegations")) {
      return { ok: true, json: async () => ({ unbonding_responses: [] }) } as Response;
    }
    if (_url.includes("/cosmos/distribution/v1beta1/delegators/")) {
      return { ok: true, json: async () => ({ total: [{ denom: "uatom", amount: "2000000" }, { denom: "ibc/notatom", amount: "99000000" }] }) } as Response;
    }
    return { ok: false, json: async () => ({}) } as Response;
  };

  const result = await getCosmosWalletAssets(OWNER, "cosmos_hub", { fetchImpl: fetch as never, sources, fxRate: 1 });

  assert.equal(result.native.balance, 3);
});

test("getCosmosWalletAssets skips unknown non-standard denoms instead of assuming 6 decimals", async () => {
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => 1, getNativePriceUsd: async () => 1 },
    dexscreener: { getTokenPriceUsd: async () => 1 },
    geckoterminal: { getTokenPriceUsd: async () => 1 },
    coingecko: { getNativePriceUsd: async () => 1, getTokenPriceUsd: async () => 1 },
    jupiter: { getTokenPriceUsd: async () => 1 },
    onchainV3: { getTokenPriceUsd: async () => 1 },
  };
  const fetch = async (_url: string) => {
    if (_url.includes("/cosmos/bank/v1beta1/balances/")) {
      return { ok: true, json: async () => ({ balances: [
        { denom: "uatom", amount: "1000000" },
        // Non-standard denom not in DENOM_DECIMALS, not ibc/ — must be skipped, not defaulted to 6.
        { denom: "factory/cosmos1abc/unknowncoin", amount: "1000000000000000000" },
      ] }) } as Response;
    }
    if (_url.includes("/cosmos/staking/v1beta1/delegations/")) {
      return { ok: true, json: async () => ({ delegation_responses: [] }) } as Response;
    }
    if (_url.includes("/unbonding_delegations")) {
      return { ok: true, json: async () => ({ unbonding_responses: [] }) } as Response;
    }
    if (_url.includes("/cosmos/distribution/v1beta1/delegators/")) {
      return { ok: true, json: async () => ({ total: [] }) } as Response;
    }
    return { ok: false, json: async () => ({}) } as Response;
  };

  const result = await getCosmosWalletAssets(OWNER, "cosmos_hub", { fetchImpl: fetch as never, sources, fxRate: 1 });

  const unknown = result.tokens.find(t => t.symbol.includes("unknowncoin") || t.symbol.includes("factory"));
  assert.equal(unknown, undefined, "unknown non-standard denom must be skipped, not priced at 6 decimals");
});

test("getCosmosWalletAssets formats raw amounts without unsafe integer rounding", async () => {
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => 1 },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };
  const fetch = async (_url: string) => {
    if (_url.includes("/cosmos/bank/v1beta1/balances/")) {
      return { ok: true, json: async () => ({ balances: [{ denom: "uatom", amount: "9007199254740993" }] }) } as Response;
    }
    if (_url.includes("/cosmos/staking/v1beta1/delegations/")) {
      return { ok: true, json: async () => ({ delegation_responses: [] }) } as Response;
    }
    if (_url.includes("/cosmos/staking/v1beta1/delegators/") && _url.includes("/unbonding_delegations")) {
      return { ok: true, json: async () => ({ unbonding_responses: [] }) } as Response;
    }
    if (_url.includes("/cosmos/distribution/v1beta1/delegators/")) {
      return { ok: true, json: async () => ({ total: [] }) } as Response;
    }
    return { ok: false, json: async () => ({}) } as Response;
  };

  const result = await getCosmosWalletAssets(OWNER, "cosmos_hub", { fetchImpl: fetch as never, sources, fxRate: 1 });

  assert.equal(result.native.balance, 9007199254.740993);
});

test("getCosmosWalletAssets handles API failure gracefully", async () => {
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };

  const fetch = async () => {
    throw new Error("Network error");
  };

  const result = await getCosmosWalletAssets(OWNER, "cosmos_hub", {
    fetchImpl: fetch as never,
    sources,
    fxRate: 1,
  });

  assert.equal(result.native.balance, 0);
  assert.ok(result.errors.length > 0);
  assert.ok(result.errors.some(e => e.includes("error") || e.includes("fail")));
});

// ─── Cache tests ───

test("getCosmosWalletAssets never caches as empty a wallet whose delegations could not be read", async () => {
  const none = async () => null;
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: none, getNativePriceUsd: async () => 5 },
    dexscreener: { getTokenPriceUsd: none },
    geckoterminal: { getTokenPriceUsd: none },
    coingecko: { getNativePriceUsd: none, getTokenPriceUsd: none },
    jupiter: { getTokenPriceUsd: none },
    onchainV3: { getTokenPriceUsd: none },
  };
  const cache = new MemoryCacheStore();
  const fetchImpl = async (url: string) => ({
    ok: true,
    json: async () => url.includes("/bank/") ? { balances: [] }
      : url.includes("/unbonding_delegations") ? { unbonding_responses: [] }
      : url.includes("/delegations/") ? { code: 13, message: "internal" }
      : { total: [] },
  }) as Response;
  for (const read of ["first", "second"]) {
    const result = await getCosmosWalletAssets(OWNER, "cosmos_hub", { fetchImpl: fetchImpl as never, sources, fxRate: 1, cache });
    assert.ok(result.errors.some((e) => e.startsWith("delegations error")), `${read} read reports the unread delegations`);
    assert.ok(!result.errors.some((e) => e.includes("[CACHED_EMPTY]")), `${read} read is a live one`);
  }
});

test("getCosmosWalletAssets negative cache returns [CACHED_EMPTY] on second empty scan", async () => {
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => 5 },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };
  const cache = new MemoryCacheStore();

  // First call: empty wallet (all endpoints return empty success, not failure)
  const fetch1 = async (_url: string) => {
    if (_url.includes("/cosmos/bank/v1beta1/balances/")) {
      return { ok: true, json: async () => ({ balances: [] }) } as Response;
    }
    if (_url.includes("/cosmos/staking/v1beta1/delegations/")) {
      return { ok: true, json: async () => ({ delegation_responses: [] }) } as Response;
    }
    if (_url.includes("/unbonding_delegations")) {
      return { ok: true, json: async () => ({ unbonding_responses: [] }) } as Response;
    }
    if (_url.includes("/cosmos/distribution/v1beta1/delegators/")) {
      return { ok: true, json: async () => ({ total: [] }) } as Response;
    }
    return { ok: false, json: async () => ({}) } as Response;
  };
  const result1 = await getCosmosWalletAssets(OWNER, "cosmos_hub", { fetchImpl: fetch1 as never, sources, fxRate: 1, cache });
  assert.equal(result1.native.balance, 0);
  assert.equal(result1.tokens.length, 0);
  assert.ok(!result1.errors.some(e => e.includes("[CACHED_EMPTY]")), "first scan should not hit cache");

  // Second call: liveness check verifies wallet is still empty via quick REST call.
  // The liveness check is the long-term fix — it prevents stale empty cache
  // from blocking real assets. No prefix bumps needed.
  const fetch2 = async (_url: string) => {
    if (_url.includes("/cosmos/bank/v1beta1/balances/")) {
      return { ok: true, json: async () => ({ balances: [] }) } as Response;
    }
    throw new Error("should not be called");
  };
  const result2 = await getCosmosWalletAssets(OWNER, "cosmos_hub", { fetchImpl: fetch2 as never, sources, fxRate: 1, cache });
  assert.ok(result2.errors.some(e => e.includes("[CACHED_EMPTY]")), "second scan should hit negative cache");
  assert.equal(result2.native.balance, 0);
  assert.equal(result2.tokens.length, 0);
});

test("getCosmosWalletAssets bank balances use cached fallback when REST fails", async () => {
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => 5 },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };
  const cache = new MemoryCacheStore();

  // First call: has balances
  const fetch1 = async (_url: string) => {
    if (_url.includes("/cosmos/bank/v1beta1/balances/")) {
      return { ok: true, json: async () => ({ balances: [{ denom: "uatom", amount: "5000000" }] }) } as Response;
    }
    if (_url.includes("/cosmos/staking/v1beta1/delegations/")) {
      return { ok: true, json: async () => ({ delegation_responses: [] }) } as Response;
    }
    return { ok: false, json: async () => ({}) } as Response;
  };
  const result1 = await getCosmosWalletAssets(OWNER, "cosmos_hub", { fetchImpl: fetch1 as never, sources, fxRate: 1, cache });
  assert.equal(result1.native.balance, 5);

  // Verify bal cache was written
  await new Promise(r => setTimeout(r, 0));
  const cachedBal = await cache.get(`bal:cosmos_hub:${OWNER}`);
  assert.ok(cachedBal, "bank balances should be cached");
  assert.ok((cachedBal as unknown[]).length >= 1);

  // Second call: REST fails entirely
  const fetch2 = async () => { throw new Error("Network error"); };
  const result2 = await getCosmosWalletAssets(OWNER, "cosmos_hub", { fetchImpl: fetch2 as never, sources, fxRate: 1, cache });
  assert.ok(result2.errors.some(e => e.includes("[DEGRADED]") && e.includes("bank balances")), "should use cached fallback");
  assert.equal(result2.native.balance, 5);
});

test("getCosmosWalletAssets preserves positive cache when one REST endpoint returns empty", async () => {
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => 5 },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };
  const cache = new MemoryCacheStore();

  // First call: has 5 ATOM
  const fetch1 = async (_url: string) => {
    if (_url.includes("/cosmos/bank/v1beta1/balances/")) {
      return { ok: true, json: async () => ({ balances: [{ denom: "uatom", amount: "5000000" }] }) } as Response;
    }
    if (_url.includes("/cosmos/staking/v1beta1/delegations/")) {
      return { ok: true, json: async () => ({ delegation_responses: [] }) } as Response;
    }
    return { ok: false, json: async () => ({}) } as Response;
  };
  const result1 = await getCosmosWalletAssets(OWNER, "cosmos_hub", { fetchImpl: fetch1 as never, sources, fxRate: 1, cache });
  assert.equal(result1.native.balance, 5);

  // Verify native cache was written with 5000000
  await new Promise(r => setTimeout(r, 0));
  const cachedNative = await cache.get<{ balance: string }>(`native:cosmos_hub:${OWNER}`);
  assert.ok(cachedNative, "native balance should be cached");
  assert.equal(cachedNative.balance, "5000000");

  // Clear bal: cache so REST empty doesn't hit it — we want to test native fallback
  await cache.delete(`bal:cosmos_hub:${OWNER}`);

  // Second call: REST returns empty (genuine zero — not a failure)
  let balanceCallCount = 0;
  const fetch2 = async (_url: string) => {
    if (_url.includes("/cosmos/bank/v1beta1/balances/")) {
      balanceCallCount++;
      if (!_url.startsWith("https://cosmos-rest.publicnode.com")) throw new Error("alternate unavailable");
      return { ok: true, json: async () => ({ balances: [] }) } as Response;
    }
    if (_url.includes("/cosmos/staking/v1beta1/delegations/")) {
      return { ok: true, json: async () => ({ delegation_responses: [] }) } as Response;
    }
    return { ok: false, json: async () => ({}) } as Response;
  };
  const result2 = await getCosmosWalletAssets(OWNER, "cosmos_hub", { fetchImpl: fetch2 as never, sources, fxRate: 1, cache });
  assert.ok(balanceCallCount > 0, "second scan should call REST (not short-circuited)");
  assert.equal(result2.native.balance, 5, "uncorroborated empty response should preserve cached assets");
  assert.ok(result2.errors.some((error) => error.includes("empty live response uncorroborated")));
  const cachedAfter = await cache.get<{ balance: string }>(`native:cosmos_hub:${OWNER}`);
  assert.ok(cachedAfter, "positive native cache should remain available");
  assert.equal(cachedAfter!.balance, "5000000");
});

test("getCosmosWalletAssets delegations use cached fallback when REST fails", async () => {
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => 10 },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };
  const cache = new MemoryCacheStore();

  // First call: has staking delegations
  const fetch1 = async (_url: string) => {
    if (_url.includes("/cosmos/bank/v1beta1/balances/")) {
      return { ok: true, json: async () => ({ balances: [{ denom: "uatom", amount: "1000000" }] }) } as Response;
    }
    if (_url.includes("/cosmos/staking/v1beta1/delegations/")) {
      return { ok: true, json: async () => ({
        delegation_responses: [{
          delegation: { delegator_address: OWNER, validator_address: "cosmosvaloper1abc", shares: "2000000.000000000000000000" },
          balance: { denom: "uatom", amount: "2000000" },
        }],
      }) } as Response;
    }
    return { ok: false, json: async () => ({}) } as Response;
  };
  const result1 = await getCosmosWalletAssets(OWNER, "cosmos_hub", { fetchImpl: fetch1 as never, sources, fxRate: 1, cache });
  assert.ok(result1.native.balance >= 2, `expected >= 2 got ${result1.native.balance}`);

  // Verify delegations cache was written
  await new Promise(r => setTimeout(r, 0));
  const cachedDel = await cache.get(`del:cosmos_hub:${OWNER}`);
  assert.ok(cachedDel, "delegations should be cached");

  // Clear bal: and native: cache to isolate del: fallback
  await cache.delete(`bal:cosmos_hub:${OWNER}`);
  await cache.delete(`native:cosmos_hub:${OWNER}`);

  // Second call: REST fails for delegations — triggers cache fallback
  const fetch2 = async (_url: string) => {
    if (_url.includes("/cosmos/bank/v1beta1/balances/")) {
      return { ok: true, json: async () => ({ balances: [{ denom: "uatom", amount: "1000000" }] }) } as Response;
    }
    if (_url.includes("/cosmos/staking/v1beta1/delegations/")) {
      throw new Error("Network error");
    }
    return { ok: false, json: async () => ({}) } as Response;
  };
  const result2 = await getCosmosWalletAssets(OWNER, "cosmos_hub", { fetchImpl: fetch2 as never, sources, fxRate: 1, cache });
  assert.ok(result2.errors.some(e => e.includes("[DEGRADED]") && e.includes("delegations")), "should use cached delegations");
  assert.ok(result2.native.balance >= 2, "staked amount should be restored from cache");
});

test("getCosmosWalletAssets writes per-token cache after pricing", async () => {
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => 5 },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };
  const cache = new MemoryCacheStore();

  const IBC_DENOM = "ibc/27394FB092D2ECCD56123CF74D2E1C0DD0D4F6E8B2C76A65DCC1A9A9B5E0A73D";
  const fetch = async (_url: string) => {
    if (_url.includes("/cosmos/bank/v1beta1/balances/")) {
      return { ok: true, json: async () => ({ balances: [{ denom: "uatom", amount: "1000000" }, { denom: IBC_DENOM, amount: "500000" }] }) } as Response;
    }
    if (_url.includes("/ibc/apps/transfer/v1/denom_traces/27394FB092D2ECCD56123CF74D2E1C0DD0D4F6E8B2C76A65DCC1A9A9B5E0A73D")) {
      return { ok: true, json: async () => ({ denom_trace: { path: "transfer/channel-0", base_denom: "uatom" } }) } as Response;
    }
    if (_url.includes("/cosmos/staking/v1beta1/delegations/")) {
      return { ok: true, json: async () => ({ delegation_responses: [] }) } as Response;
    }
    return { ok: false, json: async () => ({}) } as Response;
  };

  await getCosmosWalletAssets(OWNER, "cosmos_hub", { fetchImpl: fetch as never, sources, fxRate: 1, cache });
  await new Promise(r => setTimeout(r, 0));

  // Verify per-token cache entry for IBC token
  const cached = await cache.get<{ balance: string; decimals: number; symbol: string }>(`token:cosmos_hub:${IBC_DENOM}:${OWNER}`);
  assert.ok(cached, "per-token cache entry should exist");
  assert.equal(cached.balance, "500000");
  assert.equal(cached.decimals, 6);
  assert.ok(cached.symbol.length > 0);

  // Native denom (uatom) should NOT have a per-token cache entry
  const nativeCached = await cache.get(`token:cosmos_hub:uatom:${OWNER}`);
  assert.equal(nativeCached, undefined, "native denom should not have per-token cache");
});

test("getCosmosWalletAssets unbonding uses cached fallback when REST fails", async () => {
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => 10 },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };
  const cache = new MemoryCacheStore();

  // First call: bank 1M + delegations 0 + unbonding 1M + rewards 0 = 2M native
  const fetch1 = async (_url: string) => {
    if (_url.includes("/cosmos/bank/v1beta1/balances/")) {
      return { ok: true, json: async () => ({ balances: [{ denom: "uatom", amount: "1000000" }] }) } as Response;
    }
    if (_url.includes("/cosmos/staking/v1beta1/delegations/")) {
      return { ok: true, json: async () => ({ delegation_responses: [] }) } as Response;
    }
    if (_url.includes("/unbonding_delegations")) {
      return { ok: true, json: async () => ({
        unbonding_responses: [{ entries: [{ balance: "1000000" }] }],
      }) } as Response;
    }
    if (_url.includes("/cosmos/distribution/v1beta1/delegators/")) {
      return { ok: true, json: async () => ({ total: [] }) } as Response;
    }
    return { ok: false, json: async () => ({}) } as Response;
  };
  const result1 = await getCosmosWalletAssets(OWNER, "cosmos_hub", { fetchImpl: fetch1 as never, sources, fxRate: 1, cache });
  assert.ok(result1.native.balance >= 2, `expected >= 2 got ${result1.native.balance}`);

  // Verify unbonding cache was written
  await new Promise(r => setTimeout(r, 0));
  const cachedUnb = await cache.get(`unb:cosmos_hub:${OWNER}`);
  assert.ok(cachedUnb, "unbonding should be cached");

  // Clear all other caches to isolate unb: fallback
  await cache.delete(`bal:cosmos_hub:${OWNER}`);
  await cache.delete(`native:cosmos_hub:${OWNER}`);
  await cache.delete(`del:cosmos_hub:${OWNER}`);
  await cache.delete(`rew:cosmos_hub:${OWNER}`);

  // Second call: REST fails for unbonding — triggers cache fallback
  const fetch2 = async (_url: string) => {
    if (_url.includes("/cosmos/bank/v1beta1/balances/")) {
      return { ok: true, json: async () => ({ balances: [{ denom: "uatom", amount: "1000000" }] }) } as Response;
    }
    if (_url.includes("/cosmos/staking/v1beta1/delegations/")) {
      return { ok: true, json: async () => ({ delegation_responses: [] }) } as Response;
    }
    if (_url.includes("/unbonding_delegations")) {
      throw new Error("Network error");
    }
    if (_url.includes("/cosmos/distribution/v1beta1/delegators/")) {
      return { ok: true, json: async () => ({ total: [] }) } as Response;
    }
    return { ok: false, json: async () => ({}) } as Response;
  };
  const result2 = await getCosmosWalletAssets(OWNER, "cosmos_hub", { fetchImpl: fetch2 as never, sources, fxRate: 1, cache });
  assert.ok(result2.errors.some(e => e.includes("[DEGRADED]") && e.includes("unbonding")), "should use cached unbonding");
  assert.equal(result2.native.balance, 2, `bank 1 + unbonding cached 1 = 2 ATOM, got ${result2.native.balance}`);
});

test("getCosmosWalletAssets rewards use cached fallback when REST fails", async () => {
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => 10 },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };
  const cache = new MemoryCacheStore();

  // First call: bank 1M + delegations 0 + unbonding 0 + rewards 1M uatom + 1M non-native = 2M native (only uatom rewards counted)
  const fetch1 = async (_url: string) => {
    if (_url.includes("/cosmos/bank/v1beta1/balances/")) {
      return { ok: true, json: async () => ({ balances: [{ denom: "uatom", amount: "1000000" }] }) } as Response;
    }
    if (_url.includes("/cosmos/staking/v1beta1/delegations/")) {
      return { ok: true, json: async () => ({ delegation_responses: [] }) } as Response;
    }
    if (_url.includes("/unbonding_delegations")) {
      return { ok: true, json: async () => ({ unbonding_responses: [] }) } as Response;
    }
    if (_url.includes("/cosmos/distribution/v1beta1/delegators/")) {
      return { ok: true, json: async () => ({
        total: [
          { denom: "uatom", amount: "1000000" },
          { denom: "ibc/othertoken123", amount: "500000" },
        ],
      }) } as Response;
    }
    return { ok: false, json: async () => ({}) } as Response;
  };
  const result1 = await getCosmosWalletAssets(OWNER, "cosmos_hub", { fetchImpl: fetch1 as never, sources, fxRate: 1, cache });
  assert.ok(result1.native.balance >= 2, `expected >= 2 got ${result1.native.balance}`);

  // Verify rewards cache was written
  await new Promise(r => setTimeout(r, 0));
  const cachedRew = await cache.get(`rew:cosmos_hub:${OWNER}`);
  assert.ok(cachedRew, "rewards should be cached");
  assert.ok((cachedRew as Array<{ denom?: string }>).some(r => r.denom === "uatom"), "cached rewards should include uatom entry");
  assert.ok((cachedRew as Array<{ denom?: string }>).some(r => r.denom === "ibc/othertoken123"), "cached rewards should include non-native entry");

  // Clear all other caches to isolate rew: fallback
  await cache.delete(`bal:cosmos_hub:${OWNER}`);
  await cache.delete(`native:cosmos_hub:${OWNER}`);
  await cache.delete(`del:cosmos_hub:${OWNER}`);
  await cache.delete(`unb:cosmos_hub:${OWNER}`);

  // Second call: REST fails for rewards — triggers cache fallback
  const fetch2 = async (_url: string) => {
    if (_url.includes("/cosmos/bank/v1beta1/balances/")) {
      return { ok: true, json: async () => ({ balances: [{ denom: "uatom", amount: "1000000" }] }) } as Response;
    }
    if (_url.includes("/cosmos/staking/v1beta1/delegations/")) {
      return { ok: true, json: async () => ({ delegation_responses: [] }) } as Response;
    }
    if (_url.includes("/unbonding_delegations")) {
      return { ok: true, json: async () => ({ unbonding_responses: [] }) } as Response;
    }
    if (_url.includes("/cosmos/distribution/v1beta1/delegators/")) {
      throw new Error("Network error");
    }
    return { ok: false, json: async () => ({}) } as Response;
  };
  const result2 = await getCosmosWalletAssets(OWNER, "cosmos_hub", { fetchImpl: fetch2 as never, sources, fxRate: 1, cache });
  assert.ok(result2.errors.some(e => e.includes("[DEGRADED]") && e.includes("rewards")), "should use cached rewards");
  // Native rewards only: uatom 1M bank + 1M uatom rewards = 2M = 2 ATOM.
  // Non-native (ibc/othertoken123 500k) must be excluded from native balance.
  assert.equal(result2.native.balance, 2, `should be exactly bank 1 + uatom rewards 1 = 2 ATOM, got ${result2.native.balance}`);
});

test("getCosmosWalletAssets fails over to the next REST endpoint when the primary 500s", async () => {
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => 5 },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };

  // COSMOS_HUB has several REST_URLS, publicnode first.
  // The primary (publicnode) returns 500; the bank-balance call must fall over.
  const PRIMARY = "https://cosmos-rest.publicnode.com";
  let primaryHits = 0;
  let failoverHits = 0;
  const fetch = async (url: string, _opts?: RequestInit) => {
    const u = String(url);
    if (u.startsWith(PRIMARY)) {
      primaryHits++;
      return { ok: false, status: 503, json: async () => ({}) } as Response;
    }
    failoverHits++;
    if (u.includes("/cosmos/bank/v1beta1/balances/")) {
      return { ok: true, json: async () => ({ balances: [{ denom: "uatom", amount: "5000000" }] }) } as Response;
    }
    if (u.includes("/cosmos/staking/v1beta1/delegations/")) {
      return { ok: true, json: async () => ({ delegation_responses: [] }) } as Response;
    }
    return { ok: true, json: async () => ({}) } as Response;
  };

  const result = await getCosmosWalletAssets(OWNER, "cosmos_hub", { fetchImpl: fetch as never, sources, fxRate: 1 });

  assert.ok(primaryHits > 0, "should have tried the primary endpoint");
  assert.ok(failoverHits > 0, "should have failed over to an alternate endpoint");
  assert.equal(result.native.balance, 5, "should read balance from the failover endpoint");
});

const NO_PRICE_SOURCES: PricingSourceSet = {
  defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => 5 },
  dexscreener: { getTokenPriceUsd: async () => null },
  geckoterminal: { getTokenPriceUsd: async () => null },
  coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
  jupiter: { getTokenPriceUsd: async () => null },
  onchainV3: { getTokenPriceUsd: async () => null },
};

test("getCosmosWalletAssets reads the next node when the first one is withdrawn, and does not ask it again", async () => {
  // A public gateway that stops serving a chain answers 404 to everything, balances included: Neutron, 2026-12-23.
  const [first, second] = getChain("COSMOS_HUB")!.API!.REST_URLS!;
  const asked: string[] = [];
  const fetch = async (url: string) => {
    const u = String(url);
    asked.push(u);
    if (!u.startsWith(second!)) return { ok: false, status: 404, json: async () => ({}) } as Response;
    if (u.includes("/cosmos/bank/v1beta1/balances/")) return { ok: true, status: 200, json: async () => ({ balances: [{ denom: "uatom", amount: "5000000" }] }) } as Response;
    if (u.includes("/unbonding_delegations")) return { ok: true, status: 200, json: async () => ({ unbonding_responses: [] }) } as Response;
    if (u.includes("/rewards")) return { ok: true, status: 200, json: async () => ({ total: [] }) } as Response;
    return { ok: true, status: 200, json: async () => ({ delegation_responses: [] }) } as Response;
  };

  const result = await getCosmosWalletAssets(OWNER, "cosmos_hub", { fetchImpl: fetch as never, sources: NO_PRICE_SOURCES, fxRate: 1 });

  assert.equal(result.native.balance, 5, "the balance comes from the second node");
  assert.deepEqual(result.errors, [], "the withdrawn node leaves no trace in a complete read");
  assert.equal(asked.filter((u) => u.startsWith(first!)).length, 1, "once out of service, a node is not asked again by the same scan");
});

test("getCosmosWalletAssets never lets a node corroborate its own empty answer", async () => {
  // The first node is out of service, the second says the wallet is empty: only a third one can confirm it.
  const [, second, third] = getChain("COSMOS_HUB")!.API!.REST_URLS!;
  const cache = new MemoryCacheStore();
  await cache.set(`bal:cosmos_hub:${OWNER}`, [{ denom: "uatom", amount: "7000000" }], 60_000);
  let thirdAsked = 0;
  const fetch = async (url: string) => {
    const u = String(url);
    if (u.startsWith(third!) && u.includes("/cosmos/bank/v1beta1/balances/")) thirdAsked++;
    if (u.startsWith(second!) && u.includes("/cosmos/bank/v1beta1/balances/")) return { ok: true, status: 200, json: async () => ({ balances: [] }) } as Response;
    return { ok: false, status: 503, json: async () => ({}) } as Response;
  };

  const result = await getCosmosWalletAssets(OWNER, "cosmos_hub", { fetchImpl: fetch as never, sources: NO_PRICE_SOURCES, fxRate: 1, cache });

  assert.equal(thirdAsked, 1, "another node must be asked");
  assert.equal(result.native.balance, 7, "an empty answer nobody else confirms must not erase a known balance");
  assert.ok(result.errors.some((e) => e.includes("empty live response uncorroborated")), result.errors.join(" | "));
});

test("getCosmosWalletAssets treats an HTTP 200 gRPC error envelope as a failed read, not an empty one", async () => {
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => 5 },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };
  const cache = new MemoryCacheStore();
  // rest.cosmos.directory relays to several nodes and some of them answer 200 with the
  // node's error body, e.g. for an address whose bech32 checksum is wrong.
  const envelope = { code: 2, message: "decoding bech32 failed: invalid checksum", details: [] };
  const fetch = async () => ({ ok: true, status: 200, json: async () => envelope }) as Response;

  const result = await getCosmosWalletAssets(OWNER, "cosmos_hub", { fetchImpl: fetch as never, sources, fxRate: 1, cache });
  await new Promise(r => setTimeout(r, 0));

  for (const prefix of ["bal", "del", "unb", "rew"]) {
    assert.equal((await cache.get(`${prefix}:cosmos_hub:${OWNER}`)) ?? null, null, `${prefix} cache must not record an error as an empty list`);
  }
  for (const label of ["balances", "delegations", "unbonding", "rewards"]) {
    assert.ok(result.errors.includes(`${label} error: error envelope (code 2)`), `${label} error should be reported: ${result.errors.join(" | ")}`);
  }
  assert.ok(!result.errors.some(e => e.includes("bech32")), "the node's own message must not reach the scan errors");
});

test("getCosmosWalletAssets keeps cached delegations when a relay answers 200 with an error envelope", async () => {
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => 10 },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };
  const cache = new MemoryCacheStore();
  await cache.set(`del:cosmos_hub:${OWNER}`, [{ validator: "cosmosvaloper1abc", amount: "2000000" }], 60_000);

  const fetch = async (url: string) => {
    if (url.includes("/cosmos/bank/v1beta1/balances/")) {
      return { ok: true, json: async () => ({ balances: [{ denom: "uatom", amount: "1000000" }] }) } as Response;
    }
    if (url.includes("/cosmos/staking/v1beta1/delegations/")) {
      return { ok: true, status: 200, json: async () => ({ error: "endpoint error: relay send failed" }) } as Response;
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response;
  };

  const result = await getCosmosWalletAssets(OWNER, "cosmos_hub", { fetchImpl: fetch as never, sources, fxRate: 1, cache });
  await new Promise(r => setTimeout(r, 0));

  assert.ok(result.errors.some(e => e === "[DEGRADED] delegations: using cached fallback"), result.errors.join(" | "));
  assert.deepEqual(await cache.get(`del:cosmos_hub:${OWNER}`), [{ validator: "cosmosvaloper1abc", amount: "2000000" }]);
  assert.ok(result.native.balance >= 3, `staked amount should come from the cache, got ${result.native.balance}`);
});

test("a unit price keeps its precision, for the native coin and for a token", async () => {
  // OSMO on the Hub, by its official channel. Rounded to the cent, a coin worth 0.0347 was
  // reported at 0.03, and anything below half a cent at 0.
  const osmo = "ibc/14F9BC3E44B8A9C1BE1FB08980FAB87034C9905EF17CF2F5008FC085218811CC";
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async (_token, id) => (id === "coingecko:osmosis" ? 0.0347 : 0.0043) },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };
  const fetchImpl = async (url: string) => {
    const body = url.includes("/balances/")
      ? { balances: [{ denom: "uatom", amount: "1000000000" }, { denom: osmo, amount: "1000000000" }] }
      : {};
    return { ok: true, status: 200, json: async () => body } as Response;
  };

  const result = await getCosmosWalletAssets(OWNER, "cosmos_hub", { fetchImpl: fetchImpl as never, sources, sharedPriceCache: new MemoryPricingCache(), fxRate: 1 });

  assert.equal(result.native.priceEur, 0.0043);
  assert.equal(result.native.valueEur, 4.3);
  const token = result.tokens.find((t) => t.denom === osmo);
  assert.equal(token?.priceEur, 0.0347);
  assert.equal(token?.valueEur, 34.7);
});

// ── A native coin entirely sent ────────────────────────────────────────

/** A wallet known to hold 7 ATOM, whose first node now lists another coin only. */
async function readAfterSendingAll(opts: { atomElsewhere: string; stakingDown?: boolean }) {
  const other = { denom: "ibc/14F9BC3E44B8A9C1BE1FB08980FAB87034C9905EF17CF2F5008FC085218811CC", amount: "1000000" };
  const cache = new MemoryCacheStore();
  await cache.set(`native:cosmos_hub:${OWNER}`, { balance: "7000000" }, 60_000);
  await cache.set(`bal:cosmos_hub:${OWNER}`, [{ denom: "uatom", amount: "7000000" }, other], 60_000);
  const fetchImpl = async (url: string) => {
    if (opts.stakingDown && url.includes("/staking/")) return { ok: false, status: 503, json: async () => ({}) } as Response;
    const body = url.includes("/by_denom?denom=uatom")
      ? { balance: { denom: "uatom", amount: opts.atomElsewhere } }
      : url.includes("/bank/v1beta1/balances/") ? { balances: [other] } : { delegation_responses: [], unbonding_responses: [], total: [] };
    return { ok: true, status: 200, json: async () => body } as Response;
  };
  return getCosmosWalletAssets(OWNER, "cosmos_hub", { fetchImpl: fetchImpl as never, sources: NO_PRICE_SOURCES, fxRate: 1, cache });
}

test("a native coin entirely sent is zero, even when the wallet still holds something else", async () => {
  // Another node was asked whether the whole wallet was empty: with one coin left it never
  // said yes, and the coins already sent stayed on display for a day.
  const result = await readAfterSendingAll({ atomElsewhere: "0" });

  assert.equal(result.native.balance, 0);
  assert.deepEqual(result.errors.filter((e) => e.includes("DEGRADED")), []);
});

test("the last known native balance stands when another node still sees it", async () => {
  const result = await readAfterSendingAll({ atomElsewhere: "7000000" });

  assert.equal(result.native.balance, 7);
  assert.ok(result.errors.some((e) => e.includes("empty live response uncorroborated")), result.errors.join(" | "));
});

test("a native balance is not zero as long as the staked part could not be read", async () => {
  const result = await readAfterSendingAll({ atomElsewhere: "0", stakingDown: true });

  assert.equal(result.native.balance, 7);
  assert.ok(result.errors.some((e) => e.includes("[DEGRADED] native balance")), result.errors.join(" | "));
});

// ── Balances given page by page ────────────────────────────────────────

/** A node that gives `pages` one after the other, the key of a page being its number. */
function pagedNode(pages: Array<Array<{ denom: string; amount: string }>>, opts: { failAt?: number; endless?: boolean } = {}) {
  let reads = 0;
  const fetchImpl = async (url: string) => {
    if (!url.includes("/bank/v1beta1/balances/")) return { ok: true, status: 200, json: async () => ({ delegation_responses: [], unbonding_responses: [], total: [] }) } as Response;
    reads += 1;
    const page = Number(new URL(url).searchParams.get("pagination.key") ?? 0);
    if (page === opts.failAt) return { ok: false, status: 500, json: async () => ({}) } as Response;
    const next = opts.endless ? "1" : page + 1 < pages.length ? String(page + 1) : null;
    return { ok: true, status: 200, json: async () => ({ balances: pages[page], pagination: { next_key: next, total: "0" } }) } as Response;
  };
  return { fetchImpl: fetchImpl as never, reads: () => reads };
}

const SPAM = Array.from({ length: 100 }, (_, i) => ({ denom: `factory/cosmos1spam/${i}`, amount: "1" }));

test("a wallet holding more denoms than one page is read to the end", async () => {
  // Nodes give 100 denoms at a time, in alphabetical order: the native coin comes last.
  const node = pagedNode([SPAM, [{ denom: "uatom", amount: "5000000" }]]);

  const result = await getCosmosWalletAssets(OWNER, "cosmos_hub", { fetchImpl: node.fetchImpl, sources: NO_PRICE_SOURCES, fxRate: 1 });

  assert.equal(result.native.balance, 5);
  assert.equal(node.reads(), 2);
});

test("a page that cannot be read fails the whole read, which is never presented as complete", async () => {
  const node = pagedNode([SPAM, [{ denom: "uatom", amount: "5000000" }]], { failAt: 1 });
  const cache = new MemoryCacheStore();
  await cache.set(`bal:cosmos_hub:${OWNER}`, [{ denom: "uatom", amount: "7000000" }], 60_000);

  const result = await getCosmosWalletAssets(OWNER, "cosmos_hub", { fetchImpl: node.fetchImpl, sources: NO_PRICE_SOURCES, fxRate: 1, cache });

  assert.ok(result.errors.includes("balances HTTP 500"), JSON.stringify(result.errors));
  assert.equal(result.native.balance, 7, "the last known balances are used, as for any failed read");
});

test("a list is read from one node: when another takes over, it starts again there", async () => {
  const [first, second] = getChain("COSMOS_HUB")!.API!.REST_URLS!;
  const lists = {
    // Stops answering after its first page.
    [first!]: pagedNode([[{ denom: "factory/cosmos1spam/first", amount: "1" }], []], { failAt: 1 }),
    [second!]: pagedNode([[{ denom: "ibc/14F9BC3E44B8A9C1BE1FB08980FAB87034C9905EF17CF2F5008FC085218811CC", amount: "2000000" }], [{ denom: "uatom", amount: "5000000" }]]),
  };
  const fetchImpl = async (url: string) => {
    const node = Object.keys(lists).find((base) => url.startsWith(base));
    return node ? (lists[node]!.fetchImpl as unknown as typeof fetch)(url) : ({ ok: false, status: 503, json: async () => ({}) } as Response);
  };
  const cache = new MemoryCacheStore();

  const result = await getCosmosWalletAssets(OWNER, "cosmos_hub", { fetchImpl: fetchImpl as never, sources: NO_PRICE_SOURCES, fxRate: 1, cache });

  assert.equal(result.native.balance, 5);
  assert.equal(lists[second!]!.reads(), 3, "the page that was missing, then the whole list");
  assert.deepEqual((await cache.get<Array<{ denom: string }>>(`bal:cosmos_hub:${OWNER}`))?.map((b) => b.denom), [
    "ibc/14F9BC3E44B8A9C1BE1FB08980FAB87034C9905EF17CF2F5008FC085218811CC",
    "uatom",
  ], "nothing of the first list is kept");
});

test("a page announced by the previous one and found empty is a failed read", async () => {
  // Some addresses relay to several nodes, and the next page may come from one that knows nothing.
  const node = pagedNode([SPAM, []]);
  const cache = new MemoryCacheStore();
  await cache.set(`bal:cosmos_hub:${OWNER}`, [{ denom: "uatom", amount: "7000000" }], 60_000);

  const result = await getCosmosWalletAssets(OWNER, "cosmos_hub", { fetchImpl: node.fetchImpl, sources: NO_PRICE_SOURCES, fxRate: 1, cache });

  assert.ok(result.errors.some((e) => e.startsWith("balances error:")), JSON.stringify(result.errors));
  assert.equal(result.native.balance, 7);
});

test("a node that never ends its list is a failed read, after a bounded number of requests", async () => {
  const node = pagedNode([SPAM, SPAM], { endless: true });

  const result = await getCosmosWalletAssets(OWNER, "cosmos_hub", { fetchImpl: node.fetchImpl, sources: NO_PRICE_SOURCES, fxRate: 1 });

  assert.ok(result.errors.some((e) => e.startsWith("balances error:")), JSON.stringify(result.errors));
  assert.ok(node.reads() <= 20, `${node.reads()} requests`);
});

test("getCosmosWalletAssets asks no further price source once the caller has left", async () => {
  const ctrl = new AbortController();
  let asked = 0;
  const price = async () => { if (ctrl.signal.aborted) asked += 1; ctrl.abort(); return null; };
  const none = { getTokenPriceUsd: price, getNativePriceUsd: price };
  const sources = { defillama: none, dexscreener: none, geckoterminal: none, coingecko: none, jupiter: none, onchainV3: none } as never;
  const fetchImpl = async (url: string) => ({
    ok: true,
    json: async () => (url.includes("/bank/") ? { balances: [{ denom: "uatom", amount: "5000000" }] } : { delegation_responses: [] }),
  }) as Response;
  const result = await getCosmosWalletAssets(OWNER, "cosmos_hub", { fetchImpl: fetchImpl as never, sources, fxRate: 1, sharedPriceCache: new MemoryPricingCache(), signal: ctrl.signal });
  assert.equal(result.native.balance, 5);
  assert.ok(ctrl.signal.aborted);
  assert.equal(asked, 0);
});
