// Run: node --import tsx --test packages/core/src/engines/evm.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { getEvmWalletAssets, getEvmWalletsAssets } from "./evm.js";
import { discoveredTokenVariantKey, normalizeBalanceSelectorExtraArgs, normalizeCachedDiscoveryTokens } from "./evm-scan.js";
import type { RpcCallOptions } from "../rpc/index.js";
import { MemoryPricingCache, type PricingSourceSet } from "../pricing/index.js";
import { gtConfirmMarkerKey } from "../pricing/markers.js";
import type { DiscoveredToken, TokenDiscovery } from "../tokens/index.js";
import { pushBalanceDecisionError } from "./evm-types.js";
import { MemoryCacheStore } from "../cache/memory-cache.js";

const OWNER = "0xd8da6bf26964af9d7eed9e03e53415d37aa96045";
const CUSTOM = "0x9999999999999999999999999999999999999999";

test("pushBalanceDecisionError reports a balance the nodes contradict as unavailable, so that it is not kept as a sure one", () => {
  const errors: string[] = [];
  pushBalanceDecisionError(errors, "SYND", { raw: 0n, source: "rpc", confidence: 0.5, degraded: true, reason: "live_conflict", votes: [] });
  assert.deepEqual(errors, ["[DEGRADED] SYND balance unavailable: live_conflict"]);
});

test("pushBalanceDecisionError reports unavailable balances with no reliable source", () => {
  const errors: string[] = [];

  pushBalanceDecisionError(errors, "SYND", {
    raw: 0n,
    source: "none",
    confidence: 0,
    degraded: true,
    reason: "no_reliable_vote",
    votes: [],
  });

  assert.deepEqual(errors, ["[DEGRADED] SYND balance unavailable: no_reliable_vote"]);
});

test("getEvmWalletAssets uses injected TokenDiscovery instead of a local allowlist", async () => {
  const discovery: TokenDiscovery = {
    async discoverTokensForWallet(): Promise<DiscoveredToken[]> {
      return [
        {
          contract: CUSTOM,
          symbol: "MOCK",
          name: "Mock Token",
          decimals: 6,
        },
      ];
    },
  };

  const dispatcher = {
    async run<T>(
      _endpoints: ReadonlyArray<string>,
      call: (endpoint: string, opts: RpcCallOptions) => Promise<T>,
      __serialize?: (v: T) => string,
    ) {
      const value = await call("https://rpc.example", {});
      return { consensus: true, value, votes: 1, total: 1, attempts: [] };
    },
  };

  const rpc = {
    async getBalance(): Promise<bigint> {
      return 0n;
    },
    async ethCall(_endpoint: string, to: string): Promise<string> {
      assert.equal(to, CUSTOM);
      return "0x" + 1_500_000n.toString(16).padStart(64, "0");
    },
  };

  const sources: PricingSourceSet = {
    defillama: {
      getTokenPriceUsd: async () => null,
      getNativePriceUsd: async () => null,
    },
    dexscreener: {
      getTokenPriceUsd: async () => 2,
    },
    geckoterminal: {
      getTokenPriceUsd: async () => null,
    },
    coingecko: {
      getNativePriceUsd: async () => null,
      getTokenPriceUsd: async () => null,
    },
    jupiter: {
      getTokenPriceUsd: async () => null,
    },
    onchainV3: {
      getTokenPriceUsd: async () => null,
    },
  };

  const result = await getEvmWalletAssets(OWNER, "base", {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources,
    tokenDiscovery: discovery,
    fxRate: 1,
  });

  assert.deepEqual(result.tokens.map((token) => token.symbol), ["MOCK"]);
  assert.equal(result.tokens[0]?.balance, 1.5);
  assert.equal(result.tokens[0]?.valueEur, 3);

  // Phases are populated and consistent with scanMs.
  assert.ok(result.phases, "phases should be populated");
  const phaseSum = result.phases!.nativeMs + result.phases!.discoveryMs + result.phases!.balancesMs + result.phases!.pricingMs;
  assert.ok(result.scanMs >= 0, "scanMs >= 0");
  assert.ok(phaseSum <= result.scanMs + 50, `phase sum (${phaseSum}) must not exceed scanMs (${result.scanMs}) by more than overhead`);
});

test("getEvmWalletAssets forceRefresh bypasses stale shared price cache", async () => {
  const discovery: TokenDiscovery = {
    async discoverTokensForWallet(): Promise<DiscoveredToken[]> {
      return [{ contract: CUSTOM, symbol: "MOCK", name: "Mock Token", decimals: 6 }];
    },
  };
  const dispatcher = {
    async run<T>(_endpoints: ReadonlyArray<string>, call: (endpoint: string, opts: RpcCallOptions) => Promise<T>) {
      const value = await call("https://rpc.example", {});
      return { consensus: true, value, votes: 1, total: 1, attempts: [] };
    },
  };
  const rpc = {
    async getBalance(): Promise<bigint> { return 0n; },
    async ethCall(): Promise<string> { return "0x" + 1_000_000n.toString(16).padStart(64, "0"); },
  };
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null },
    dexscreener: { getTokenPriceUsd: async () => 2 },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };
  const priceCache = new MemoryPricingCache();
  await priceCache.setPrice(`base:${CUSTOM}`, { priceEur: 9, ts: Date.now(), source: "poisoned-cache" });

  const result = await getEvmWalletAssets(OWNER, "base", {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources,
    tokenDiscovery: discovery,
    sharedPriceCache: priceCache,
    fxRate: 1,
    forceRefresh: true,
  });

  assert.equal(result.tokens[0]?.priceEur, 2);
  assert.equal(result.tokens[0]?.valueEur, 2);
});

test("getEvmWalletAssets strictTokens scans only provided custom tokens", async () => {
  const DISCOVERED = "0x8888888888888888888888888888888888888888";
  const discovery: TokenDiscovery = {
    async discoverTokensForWallet(): Promise<DiscoveredToken[]> {
      return [{ contract: DISCOVERED, symbol: "DISC", name: "Discovered Token", decimals: 6 }];
    },
  };
  const dispatcher = {
    async run<T>(_endpoints: ReadonlyArray<string>, call: (endpoint: string, opts: RpcCallOptions) => Promise<T>) {
      const value = await call("https://rpc.example", {});
      return { consensus: true, value, votes: 1, total: 1, attempts: [] };
    },
  };
  const rpc = {
    async getBalance(): Promise<bigint> { return 0n; },
    async ethCall(_endpoint: string, to: string): Promise<string> {
      if (to.toLowerCase() === CUSTOM) return "0x" + 1_000_000n.toString(16).padStart(64, "0");
      if (to.toLowerCase() === DISCOVERED) return "0x" + 2_000_000n.toString(16).padStart(64, "0");
      return "0x";
    },
  };
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null },
    dexscreener: { getTokenPriceUsd: async () => 1 },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };

  const result = await getEvmWalletAssets(OWNER, "base", {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources,
    tokenDiscovery: discovery,
    customTokens: [CUSTOM],
    strictTokens: true,
    sharedPriceCache: new MemoryPricingCache(),
    fxRate: 1,
  } as never);

  assert.deepEqual(result.tokens.map((token) => token.contract), [CUSTOM]);
});

test("getEvmWalletAssets reports an explicit held/zero/unknown status per requested custom token", async () => {
  const HELD = "0x1111111111111111111111111111111111111111";
  const ZERO = "0x2222222222222222222222222222222222222222";
  const FAILED = "0x3333333333333333333333333333333333333333";
  const EMPTY = "0x5555555555555555555555555555555555555555";
  const TRUNC = "0x6666666666666666666666666666666666666666";
  const discovery: TokenDiscovery = {
    async discoverTokensForWallet(): Promise<DiscoveredToken[]> { return []; },
  };
  const dispatcher = {
    async run<T>(_endpoints: ReadonlyArray<string>, call: (endpoint: string, opts: RpcCallOptions) => Promise<T>) {
      try {
        const value = await call("https://rpc.example", {});
        return { consensus: true, value, votes: 1, total: 1, attempts: [{ ok: true, value, endpoint: "https://rpc.example" }] };
      } catch (e) {
        return { consensus: false, value: null, votes: 0, total: 1, attempts: [{ ok: false, error: String(e), endpoint: "https://rpc.example" }] };
      }
    },
  };
  const rpc = {
    async getBalance(): Promise<bigint> { return 0n; },
    async ethCall(_endpoint: string, to: string): Promise<string> {
      const target = to.toLowerCase();
      if (target === HELD) return "0x" + 1_000_000n.toString(16).padStart(64, "0");
      if (target === ZERO) return "0x" + "0".padStart(64, "0");
      if (target === FAILED) throw new Error("timeout");
      if (target === EMPTY) return "0x";
      if (target === TRUNC) return "0x01";
      return "0x";
    },
  };
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null },
    dexscreener: { getTokenPriceUsd: async () => 1 },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };

  const result = await getEvmWalletAssets(OWNER, "base", {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources,
    tokenDiscovery: discovery,
    customTokens: [HELD, ZERO, FAILED, EMPTY, TRUNC, "not-an-address"],
    strictTokens: true,
    sharedPriceCache: new MemoryPricingCache(),
    fxRate: 1,
  } as never);

  const status = Object.fromEntries((result.requestedTokens ?? []).map((t) => [t.contract, t.status]));
  assert.equal(status[HELD], "held");
  assert.equal(status[ZERO], "zero");
  assert.equal(status[FAILED], "unknown");
  assert.equal(status[EMPTY], "unknown", "an empty eth_call answer is never a confirmed zero");
  assert.equal(status[TRUNC], "unknown", "a truncated word is never a confirmed zero");
  assert.equal(status["not-an-address"], "unknown");
  assert.deepEqual(result.tokens.map((t) => t.contract), [HELD]);
});

test("getEvmWalletAssets reads the metadata of many custom tokens in parallel, results kept in order", async () => {
  // Gnosis (30/11/2026): sans cache, une boucle sequentielle de lectures de metadonnees portait le scan
  // a ~19 s, pres des 30 s de la fonction personnalisee du classeur.
  const customs = Array.from({ length: 20 }, (_v, i) => "0x" + (i + 1).toString(16).padStart(40, "0"));
  const discovery: TokenDiscovery = { async discoverTokensForWallet(): Promise<DiscoveredToken[]> { return []; } };
  const dispatcher = {
    async run<T>(_endpoints: ReadonlyArray<string>, call: (endpoint: string, opts: RpcCallOptions) => Promise<T>) {
      const value = await call("https://rpc.example", {});
      return { consensus: true, value, votes: 1, total: 1, attempts: [] };
    },
  };
  const strWord = (s: string) => "0x" + "20".padStart(64, "0") + s.length.toString(16).padStart(64, "0") + Buffer.from(s).toString("hex").padEnd(64, "0");
  let inFlight = 0;
  let maxInFlight = 0;
  const rpc = {
    async getBalance(): Promise<bigint> { return 0n; },
    async ethCall(_endpoint: string, to: string, data: string): Promise<string> {
      const sel = String(data).slice(0, 10);
      const idx = parseInt(to.slice(-40), 16); // 1..20
      if (sel === "0x70a08231") return "0x" + 1_000_000n.toString(16).padStart(64, "0"); // soldes : tous detenus
      if (!["0x95d89b41", "0x06fdde03", "0x313ce567"].includes(sel)) return "0x";
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      // Les premiers jetons repondent le plus lentement : la fin des lectures arrive en ordre inverse.
      await new Promise((r) => setTimeout(r, 10 + (21 - idx) * 8));
      inFlight--;
      if (sel === "0x313ce567") return "0x" + (6).toString(16).padStart(64, "0");
      return strWord(sel === "0x95d89b41" ? `T${idx}` : `Token ${idx}`);
    },
  };
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };
  const result = await getEvmWalletAssets(OWNER, "base", {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources,
    tokenDiscovery: discovery,
    customTokens: customs,
    sharedPriceCache: new MemoryPricingCache(),
    fxRate: 1,
  } as never);
  assert.ok(maxInFlight > 6, `les lectures de metadonnees doivent se chevaucher (max en vol : ${maxInFlight})`);
  assert.ok(maxInFlight <= 24, `concurrence bornee a 8 jetons x 3 lectures (max en vol : ${maxInFlight})`);
  assert.deepEqual((result.requestedTokens ?? []).map((t) => t.contract), customs, "ordre des jetons demandes conserve");
  // Chaque jeton garde SES metadonnees malgre l'ordre inverse de fin des lectures.
  for (const t of result.tokens) {
    const idx = parseInt(t.contract.slice(-40), 16);
    assert.equal(t.symbol, `T${idx}`, "symbole associe au bon jeton");
  }
  assert.ok(result.tokens.length >= 1, "au moins un jeton retourne avec metadonnees");
});

test("getEvmWalletAssets keeps a reverted requested token unknown in a non-degraded scan, also on the 24h skip", async () => {
  const REVERTED = "0x4444444444444444444444444444444444444444";
  const HELD = "0x1111111111111111111111111111111111111111";
  const discovery: TokenDiscovery = { async discoverTokensForWallet(): Promise<DiscoveredToken[]> { return []; } };
  const dispatcher = {
    async run<T>(_endpoints: ReadonlyArray<string>, call: (endpoint: string, opts: RpcCallOptions) => Promise<T>) {
      try {
        const value = await call("https://rpc.example", {});
        return { consensus: true, value, votes: 1, total: 1, attempts: [{ ok: true, value, endpoint: "https://rpc.example" }] };
      } catch (e) {
        return { consensus: false, value: null, votes: 0, total: 1, attempts: [{ ok: false, error: String(e), endpoint: "https://rpc.example" }] };
      }
    },
  };
  const rpc = {
    async getBalance(): Promise<bigint> { return 0n; },
    async ethCall(_endpoint: string, to: string): Promise<string> {
      const target = to.toLowerCase();
      if (target === HELD) return "0x" + 1_000_000n.toString(16).padStart(64, "0");
      if (target === REVERTED) throw new Error("execution reverted");
      return "0x";
    },
  };
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null },
    dexscreener: { getTokenPriceUsd: async () => 1 },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };
  const cache = new MemoryCacheStore();
  const scan = () => getEvmWalletAssets(OWNER, "base", {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources,
    tokenDiscovery: discovery,
    cache,
    customTokens: [HELD, REVERTED],
    strictTokens: true,
    forceRefresh: true,
    sharedPriceCache: new MemoryPricingCache(),
    fxRate: 1,
  } as never);

  for (const round of [1, 2]) {
    const result = await scan();
    const status = Object.fromEntries((result.requestedTokens ?? []).map((t) => [t.contract, t.status]));
    assert.equal(status[REVERTED], "unknown", `round ${round}: a reverted read is never a confirmed zero`);
    assert.equal(status[HELD], "held");
    assert.equal(result.errors.some((e) => e.includes("[DEGRADED]")), false, `round ${round}: the scan itself is not degraded`);
  }
});

test("readErc20Balance never votes for nor caches a malformed answer", async () => {
  const { readErc20Balance } = await import("./evm-balances.js");
  for (const answer of ["0x", "0x01"]) {
    const writes: string[] = [];
    const cache = new MemoryCacheStore();
    const spy = Object.assign(Object.create(cache), {
      get: cache.get.bind(cache),
      delete: cache.delete.bind(cache),
      set: async (key: string, value: unknown, ttl?: number) => { writes.push(key); return cache.set(key, value as never, ttl); },
    });
    const dispatcher = {
      async run() {
        return { consensus: true, value: answer, votes: 2, total: 2, attempts: [
          { ok: true, value: answer, endpoint: "https://rpc-a.example" },
          { ok: true, value: answer, endpoint: "https://rpc-b.example" },
        ] };
      },
    };
    const res = await readErc20Balance(dispatcher as never, {} as never, ["https://rpc-a.example"], "0x7777777777777777777777777777777777777777", OWNER, "BASE", spy as never);
    assert.equal(res.wellFormed, false, `${answer}: not a full ABI word`);
    assert.equal(res.decision.votes.some((v) => v.source === "rpc" && v.confidence > 0), false, `${answer}: no live zero vote`);
    assert.equal(writes.some((k) => k.startsWith("token:")), false, `${answer}: no balance cache written`);
    // Every node gives that same useless answer: like a refusal, it is not asked again node by node at each scan.
    const again = { async run() { throw new Error("asked again"); } };
    const next = await readErc20Balance(again as never, {} as never, ["https://rpc-a.example"], "0x7777777777777777777777777777777777777777", OWNER, "BASE", spy as never);
    assert.equal(next.skipped, true, answer);
  }
});

test("one malformed answer beside a silent or a sound node says nothing about the contract", async () => {
  const { readErc20Balance } = await import("./evm-balances.js");
  const sound = "0x" + "5".padStart(64, "0");
  for (const other of [{ ok: false, error: "timeout", endpoint: "https://rpc-b.example" }, { ok: true, value: sound, endpoint: "https://rpc-b.example" }, null]) {
    const cache = new MemoryCacheStore();
    const dispatcher = { async run() { return { consensus: false, value: null, votes: 1, total: 2, attempts: [{ ok: true, value: "0x", endpoint: "https://rpc-a.example" }, ...(other ? [other] : [])] }; } };
    const contract = "0x7777777777777777777777777777777777777777";
    await readErc20Balance(dispatcher as never, {} as never, ["https://rpc-a.example"], contract, OWNER, "BASE", cache as never);
    assert.equal(await cache.get(`meta:skip:base:${contract}`), undefined);
  }
});

test("getEvmWalletAssets preserves sub-cent token prices", async () => {
  const discovery: TokenDiscovery = {
    async discoverTokensForWallet(): Promise<DiscoveredToken[]> {
      return [{ contract: CUSTOM, symbol: "MICRO", name: "Micro Token", decimals: 6 }];
    },
  };
  const dispatcher = {
    async run<T>(_endpoints: ReadonlyArray<string>, call: (endpoint: string, opts: RpcCallOptions) => Promise<T>) {
      const value = await call("https://rpc.example", {});
      return { consensus: true, value, votes: 1, total: 1, attempts: [] };
    },
  };
  const rpc = {
    async getBalance(): Promise<bigint> { return 0n; },
    async ethCall(): Promise<string> { return "0x" + 1_000_000n.toString(16).padStart(64, "0"); },
  };
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null },
    dexscreener: { getTokenPriceUsd: async () => 0.0000075 },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };

  const result = await getEvmWalletAssets(OWNER, "base", {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources,
    tokenDiscovery: discovery,
    sharedPriceCache: new MemoryPricingCache(),
    fxRate: 1,
  });

  assert.equal(result.tokens[0]?.priceEur, 0.0000075);
});

test("getEvmWalletAssets forceRefresh keeps current-run GT bulk prices", async () => {
  const discovery: TokenDiscovery = {
    async discoverTokensForWallet(): Promise<DiscoveredToken[]> {
      return [{ contract: CUSTOM, symbol: "MICRO", name: "Micro Token", decimals: 6 }];
    },
  };
  const dispatcher = {
    async run<T>(_endpoints: ReadonlyArray<string>, call: (endpoint: string, opts: RpcCallOptions) => Promise<T>) {
      const value = await call("https://rpc.example", {});
      return { consensus: true, value, votes: 1, total: 1, attempts: [] };
    },
  };
  const rpc = {
    async getBalance(): Promise<bigint> { return 0n; },
    async ethCall(): Promise<string> { return "0x" + 1_000_000n.toString(16).padStart(64, "0"); },
  };
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null, batchTokenPrices: async () => new Map() },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => { throw new Error("must use current-run bulk price"); }, batchTokenPrices: async () => new Map([[CUSTOM, 0.0000075]]) },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => 0.1 },
  };
  const priceCache = new MemoryPricingCache();
  priceCache.setMarker(gtConfirmMarkerKey("base", CUSTOM), "GT_OK");
  await priceCache.setPrice(`base:${CUSTOM}`, { priceEur: 9, ts: Date.now(), source: "poisoned-cache" });

  const result = await getEvmWalletAssets(OWNER, "base", {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources,
    tokenDiscovery: discovery,
    sharedPriceCache: priceCache,
    fxRate: 1,
    forceRefresh: true,
  });

  assert.equal(result.tokens[0]?.priceEur, 0.0000075);
});

test("getEvmWalletAssets serves negative cache after native liveness confirms empty wallet/chain", async () => {
  const emptyDiscovery: TokenDiscovery = {
    async discoverTokensForWallet(): Promise<DiscoveredToken[]> {
      return [];
    },
  };

  let nativeCalls = 0;
  const dispatcher = {
    async run<T>(
      _endpoints: ReadonlyArray<string>,
      call: (endpoint: string, opts: RpcCallOptions) => Promise<T>,
    ) {
      const value = await call("https://rpc.example", {});
      return { consensus: true, value, votes: 1, total: 1, attempts: [] };
    },
  };

  const rpc = {
    async getBalance(): Promise<bigint> {
      nativeCalls += 1;
      return 0n;
    },
    async ethCall(): Promise<string> {
      return "0x";
    },
  };

  // Provide a realistic native price so the scan produces zero errors.
  // In production, ETH/native prices almost always resolve; a "no_price"
  // error on a truly empty wallet is a pricing artifact, not a scan failure.
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => 3000 },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };

  const store = new Map<string, { value: unknown; expiresAt: number }>();
  const cache = {
    async get<T>(key: string): Promise<T | undefined> {
      const entry = store.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt < Date.now()) { store.delete(key); return undefined; }
      return entry.value as T;
    },
    async set<T>(key: string, value: T, ttlMs: number): Promise<void> {
      store.set(key, { value, expiresAt: Date.now() + ttlMs });
    },
    async add<T>(key: string, value: T, ttlMs: number): Promise<boolean> {
      const e = store.get(key);
      if (e && e.expiresAt >= Date.now()) return false;
      store.set(key, { value, expiresAt: Date.now() + ttlMs });
      return true;
    },
    async delete(key: string): Promise<void> { store.delete(key); },
    async clear(): Promise<void> { store.clear(); },
    async mget<T>(keys: string[]): Promise<(T | undefined)[]> {
      return keys.map((key) => {
        const entry = store.get(key);
        if (!entry) return undefined;
        if (entry.expiresAt < Date.now()) { store.delete(key); return undefined; }
        return entry.value as T;
      });
    },
  };

  const opts = {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources,
    tokenDiscovery: emptyDiscovery,
    fxRate: 1,
    cache,
  };

  const first = await getEvmWalletAssets(OWNER, "base", opts);
  assert.equal(first.tokens.length, 0);
  assert.equal(first.native.balance, 0);
  assert.equal(first.errors.length, 0, "clean scan should have no errors");
  assert.equal(nativeCalls, 1, "first call should hit RPC");

  const second = await getEvmWalletAssets(OWNER, "base", opts);
  assert.equal(second.tokens.length, 0);
  assert.equal(second.native.balance, 0);
  assert.ok(second.errors.some((e) => e.includes("CACHED_EMPTY")), "second call should be cache hit");
  assert.equal(nativeCalls, 2, "second call should verify native liveness before serving empty cache");
});

test("getEvmWalletAssets writes empty cache with a 10 minute TTL", async () => {
  const emptyDiscovery: TokenDiscovery = {
    async discoverTokensForWallet(): Promise<DiscoveredToken[]> {
      return [];
    },
  };
  const dispatcher = {
    async run<T>(
      _endpoints: ReadonlyArray<string>,
      call: (endpoint: string, opts: RpcCallOptions) => Promise<T>,
    ) {
      const value = await call("https://rpc.example", {});
      return { consensus: true, value, votes: 1, total: 1, attempts: [] };
    },
  };
  const rpc = {
    async getBalance(): Promise<bigint> { return 0n; },
    async ethCall(): Promise<string> { return "0x"; },
  };
  const sources = makeNativeSources(3000);
  const store = new Map<string, unknown>();
  const ttls = new Map<string, number>();
  const cache = {
    async get<T>(key: string): Promise<T | undefined> { return store.get(key) as T | undefined; },
    async set<T>(key: string, value: T, ttlMs: number): Promise<void> { store.set(key, value); ttls.set(key, ttlMs); },
    async add<T>(key: string, value: T, ttlMs: number): Promise<boolean> { if (store.has(key)) return false; store.set(key, value); ttls.set(key, ttlMs); return true; },
    async delete(key: string): Promise<void> { store.delete(key); },
    async clear(): Promise<void> { store.clear(); },
    async mget<T>(keys: string[]): Promise<(T | undefined)[]> { return keys.map((key) => store.get(key) as T | undefined); },
  };

  const result = await getEvmWalletAssets(OWNER, "base", {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources,
    tokenDiscovery: emptyDiscovery,
    fxRate: 1,
    cache,
  });

  assert.equal(result.errors.length, 0);
  assert.equal(ttls.get(`empty:base:${OWNER.toLowerCase()}`), 10 * 60 * 1000);
});

test("getEvmWalletAssets forceRefresh bypasses the empty cache for a fresh re-scan", async () => {
  const emptyDiscovery: TokenDiscovery = {
    async discoverTokensForWallet(): Promise<DiscoveredToken[]> {
      return [];
    },
  };

  let nativeCalls = 0;
  const dispatcher = {
    async run<T>(
      _endpoints: ReadonlyArray<string>,
      call: (endpoint: string, opts: RpcCallOptions) => Promise<T>,
    ) {
      const value = await call("https://rpc.example", {});
      return { consensus: true, value, votes: 1, total: 1, attempts: [] };
    },
  };

  const rpc = {
    async getBalance(): Promise<bigint> {
      nativeCalls += 1;
      return 0n;
    },
    async ethCall(): Promise<string> {
      return "0x";
    },
  };

  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => 3000 },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };

  const store = new Map<string, { value: unknown; expiresAt: number }>();
  const cache = {
    async get<T>(key: string): Promise<T | undefined> {
      const entry = store.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt < Date.now()) { store.delete(key); return undefined; }
      return entry.value as T;
    },
    async set<T>(key: string, value: T, ttlMs: number): Promise<void> {
      store.set(key, { value, expiresAt: Date.now() + ttlMs });
    },
    async add<T>(key: string, value: T, ttlMs: number): Promise<boolean> {
      const e = store.get(key);
      if (e && e.expiresAt >= Date.now()) return false;
      store.set(key, { value, expiresAt: Date.now() + ttlMs });
      return true;
    },
    async delete(key: string): Promise<void> { store.delete(key); },
    async clear(): Promise<void> { store.clear(); },
    async mget<T>(keys: string[]): Promise<(T | undefined)[]> {
      return keys.map((key) => {
        const entry = store.get(key);
        if (!entry) return undefined;
        if (entry.expiresAt < Date.now()) { store.delete(key); return undefined; }
        return entry.value as T;
      });
    },
  };

  // First scan: empty wallet, writes negative cache
  const opts = {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources,
    tokenDiscovery: emptyDiscovery,
    fxRate: 1,
    cache,
  };

  const first = await getEvmWalletAssets(OWNER, "base", opts);
  assert.equal(first.tokens.length, 0);
  assert.equal(first.errors.length, 0, "clean scan should have no errors");
  assert.equal(nativeCalls, 1);

  // Second scan with forceRefresh: must bypass negative cache and hit RPC
  const forceOpts = { ...opts, forceRefresh: true };
  const third = await getEvmWalletAssets(OWNER, "base", forceOpts);
  assert.equal(third.tokens.length, 0);
  assert.equal(nativeCalls, 2, "forceRefresh must call RPC again, skipping empty cache");
});

test("getEvmWalletAssets scans user custom tokens even when discovery is empty", async () => {
  const custom = "0x8888888888888888888888888888888888888888";
  const discovery: TokenDiscovery = {
    async discoverTokensForWallet(): Promise<DiscoveredToken[]> {
      return [];
    },
  };
  const dispatcher = {
    async run<T>(_endpoints: ReadonlyArray<string>, call: (endpoint: string, opts: RpcCallOptions) => Promise<T>) {
      const value = await call("https://rpc.example", {});
      return { consensus: true, value, votes: 1, total: 1, attempts: [] };
    },
  };
  const rpc = {
    async getBalance(): Promise<bigint> { return 0n; },
    async call(): Promise<string> { return "0x"; },
    async ethCall(_endpoint: string, to: string, data = ""): Promise<string> {
      assert.equal(to, custom);
      if (data.startsWith("0x95d89b41")) return encodeAbiString("MOCK");
      if (data.startsWith("0x06fdde03")) return encodeAbiString("Mock Token");
      if (data.startsWith("0x313ce567")) return "0x" + 18n.toString(16).padStart(64, "0");
      return "0x" + 2_000_000_000_000_000_000n.toString(16).padStart(64, "0");
    },
  };
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null },
    dexscreener: { getTokenPriceUsd: async () => 3 },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };

  const result = await getEvmWalletAssets(OWNER, "base", {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources,
    tokenDiscovery: discovery,
    customTokens: [custom],
    fxRate: 1,
  });

  assert.equal(result.tokens.length, 1);
  assert.equal(result.tokens[0]?.contract, custom);
  assert.equal(result.tokens[0]?.symbol, "MOCK");
  assert.equal(result.tokens[0]?.name, "Mock Token");
  assert.equal(result.tokens[0]?.balance, 2);
  assert.equal(result.tokens[0]?.valueEur, 6);
});

test("getEvmWalletAssets does not use cached native balance after a consensus zero", async () => {
  const discovery: TokenDiscovery = { async discoverTokensForWallet(): Promise<DiscoveredToken[]> { return []; } };
  const dispatcher = {
    async run<T>(_endpoints: ReadonlyArray<string>, call: (endpoint: string, opts: RpcCallOptions) => Promise<T>) {
      const value = await call("https://rpc.example", {});
      return { consensus: true, value, votes: 1, total: 1, attempts: [] };
    },
  };
  const rpc = {
    async getBalance(): Promise<bigint> { return 0n; },
    async ethCall(): Promise<string> { return "0x"; },
  };
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => 10 },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };
  const store = new Map<string, unknown>([[`native:base:${OWNER}`, { balance: "1000000000000000000" }]]);
  const cache = {
    async get<T>(key: string): Promise<T | undefined> { return store.get(key) as T | undefined; },
    async set<T>(key: string, value: T): Promise<void> { store.set(key, value); },
    async delete(key: string): Promise<void> { store.delete(key); },
    async clear(): Promise<void> { store.clear(); },
    async mget<T>(keys: string[]): Promise<(T | undefined)[]> { return keys.map((k) => store.get(k) as T | undefined); },
    async add<T>(key: string, value: T): Promise<boolean> { if (store.has(key)) return false; store.set(key, value); return true; },
  };

  const result = await getEvmWalletAssets(OWNER, "base", {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources,
    tokenDiscovery: discovery,
    cache,
    fxRate: 1,
  });

  assert.equal(result.native.balance, 0);
  assert.equal(result.native.valueEur, 0);
  assert.ok(!result.errors.some((e) => e.includes("cached fallback")));
  const cached = store.get(`native:base:${OWNER}`) as { balance: string } | undefined;
  assert.equal(cached?.balance, "0");
});

test("getEvmWalletAssets reads per-token balance fallbacks concurrently when multicall misses", async () => {
  const contracts = [
    "0x1111111111111111111111111111111111111111",
    "0x2222222222222222222222222222222222222222",
    "0x3333333333333333333333333333333333333333",
  ];
  const discovery: TokenDiscovery = {
    async discoverTokensForWallet(): Promise<DiscoveredToken[]> {
      return contracts.map((contract, index) => ({
        contract,
        symbol: `T${index}`,
        name: `Token ${index}`,
        decimals: 18,
      }));
    },
  };

  let activeBalanceReads = 0;
  let maxActiveBalanceReads = 0;
  const dispatcher = {
    async run<T>(
      _endpoints: ReadonlyArray<string>,
      call: (endpoint: string, opts: RpcCallOptions) => Promise<T>,
    ) {
      const value = await call("https://rpc.example", {});
      return { consensus: true, value, votes: 1, total: 1, attempts: [] };
    },
  };
  const rpc = {
    async getBalance(): Promise<bigint> {
      return 0n;
    },
    async call(): Promise<string> {
      return "0x";
    },
    async ethCall(): Promise<string> {
      activeBalanceReads += 1;
      maxActiveBalanceReads = Math.max(maxActiveBalanceReads, activeBalanceReads);
      await new Promise((resolve) => setTimeout(resolve, 20));
      activeBalanceReads -= 1;
      return "0x" + 1_000_000_000_000_000_000n.toString(16).padStart(64, "0");
    },
  };
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null },
    dexscreener: { getTokenPriceUsd: async () => 1 },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };

  const result = await getEvmWalletAssets(OWNER, "base", {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources,
    tokenDiscovery: discovery,
    fxRate: 1,
  });

  assert.equal(maxActiveBalanceReads, contracts.length);
  assert.equal(result.tokens.length, contracts.length);
});

// --- Integration tests for resolveBalance() in readNativeBalance / readErc20Balance ---

// Creates a dispatcher mock that returns realistic `attempts` arrays (not empty).
// The actual `call` function from dispatcher.run is invoked per attempt, which means
// getBalance ÔåÆ rpc.getBalance, blockNumber ÔåÆ rpc.blockNumber, ethCall ÔåÆ rpc.ethCall.
function mockDispatcherWithAttempts(
  spec: Array<{ endpoint: string; ok: boolean; error?: string }>,
) {
  return {
    async run<T>(
      _endpoints: ReadonlyArray<string>,
      call: (endpoint: string, opts: RpcCallOptions) => Promise<T>,
      _serialize?: (v: T) => string,
    ) {
      const resolved = await Promise.all(spec.map(async (a) => {
        try {
          if (a.ok) {
            const raw = await call(a.endpoint, {} as RpcCallOptions);
            const value = _serialize ? _serialize(raw) : String(raw);
            return { ok: true, value, endpoint: a.endpoint };
          }
          return { ok: false, endpoint: a.endpoint, error: a.error ?? "fetch-failed" };
        } catch (_e: unknown) {
          return { ok: false, endpoint: a.endpoint, error: String((_e as Error)?.message ?? "fetch-failed") };
        }
      }));
      const okValues = resolved.filter((a) => a.ok && a.value != null);
      const consensus = okValues.length >= 2 && okValues.every((a) => a.value === okValues[0]?.value);
      const value = consensus ? (okValues[0]?.value ?? null) : null;
      return {
        consensus,
        value,
        votes: okValues.length,
        total: spec.length,
        attempts: resolved,
      };
    },
  };
}

function makeCacheStore(store: Map<string, unknown>) {
  return {
    async get<T>(key: string): Promise<T | undefined> { return store.get(key) as T | undefined; },
    async set<T>(key: string, value: T): Promise<void> { store.set(key, value); },
    async delete(key: string): Promise<void> { store.delete(key); },
    async clear(): Promise<void> { store.clear(); },
    async mget<T>(keys: string[]): Promise<(T | undefined)[]> { return keys.map((k) => store.get(k) as T | undefined); },
    async add<T>(key: string, value: T): Promise<boolean> { if (store.has(key)) return false; store.set(key, value); return true; },
  };
}

function makeNativeSources(nativePrice: number | null): PricingSourceSet {
  return {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => nativePrice },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };
}

function word(hex: string): string {
  return hex.replace(/^0x/i, "").padStart(64, "0");
}

function encodeAbiString(value: string): string {
  const bytes = Buffer.from(value, "utf8");
  return "0x"
    + word("20")
    + word(bytes.length.toString(16))
    + bytes.toString("hex").padEnd(Math.ceil(bytes.length / 32) * 64, "0");
}

function encodeSingleMulticallResult(raw: bigint): string {
  return "0x"
    + word("20") // offset to result array
    + word("1") // array length
    + word("20") // offset to first tuple after array heads
    + word("1") // success=true
    + word("40") // offset to returnData bytes within tuple
    + word("20") // bytes length = 32
    + word(raw.toString(16));
}

test("readNativeBalance: consensus RPC beats stale cache", async () => {
  const ETH_100 = 100_000_000_000_000_000_000n;
  const STALE_ETH_50 = 50_000_000_000_000_000_000n;

  const discovery: TokenDiscovery = { async discoverTokensForWallet(): Promise<DiscoveredToken[]> { return []; } };

  let getBalanceCallCount = 0;
  const dispatcher = mockDispatcherWithAttempts([
    { endpoint: "https://rpc1.example", ok: true },
    { endpoint: "https://rpc2.example", ok: true },
    { endpoint: "https://rpc3.example", ok: true },
  ]);

  const rpc = {
    async getBalance(): Promise<bigint> { getBalanceCallCount++; return ETH_100; },
    async ethCall(): Promise<string> { return "0x"; },
    async call(): Promise<string> { return "0x"; },
  };

  // Stale cache: 48h old, 50 ETH ÔåÆ age > 24h ÔåÆ confidence capped at 0.25
  // Consensus RPC 100 ETH with confidence 0.9 ÔåÆ resolveBalance picks live_consensus
  const store = new Map<string, unknown>([[
    `native:base:${OWNER}`,
    { balance: STALE_ETH_50.toString(), ts: Date.now() - 48 * 60 * 60 * 1000, confidence: 0.8 },
  ]]);

  const result = await getEvmWalletAssets(OWNER, "base", {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources: makeNativeSources(3000),
    sharedPriceCache: new MemoryPricingCache(),
    tokenDiscovery: discovery,
    cache: makeCacheStore(store),
    fxRate: 1,
  });

  // Native balance = 100 ETH (RPC consensus wins over stale 50 ETH cache)
  assert.equal(result.native.balance, 100);
  assert.equal(result.native.valueEur, 300_000);
  assert.ok(!result.errors.some((e) => e.includes("[DEGRADED]")), "should not be degraded when RPC consensus is clean");
  assert.equal(getBalanceCallCount, 3, "all 3 RPCs should be called for getBalance");
});

test("readNativeBalance: RPC all-fail + fresh cache returns degraded fallback", async () => {
  const CACHED_ETH = 50_000_000_000_000_000_000n;

  const discovery: TokenDiscovery = { async discoverTokensForWallet(): Promise<DiscoveredToken[]> { return []; } };

  const dispatcher = mockDispatcherWithAttempts([
    { endpoint: "https://rpc1.example", ok: false, error: "connection-refused" },
    { endpoint: "https://rpc2.example", ok: false, error: "timeout" },
  ]);

  const rpc = {
    async getBalance(): Promise<bigint> { throw new Error("connection-refused"); },
    async call(): Promise<string> { return "0x"; },
  };

  // Fresh cache: 5 min old, 50 ETH, confidence 0.8 ÔåÆ resolveBalance returns cache_fallback_live_failed
  const cachedTs = Date.now() - 5 * 60 * 1000;
  const store = new Map<string, unknown>([[
    `native:base:${OWNER}`,
    { balance: CACHED_ETH.toString(), ts: cachedTs, confidence: 0.8 },
  ]]);

  const result = await getEvmWalletAssets(OWNER, "base", {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources: makeNativeSources(3000),
    sharedPriceCache: new MemoryPricingCache(),
    tokenDiscovery: discovery,
    cache: makeCacheStore(store),
    fxRate: 1,
  });

  // Native balance = 50 ETH (cache fallback since RPCs all failed)
  assert.equal(result.native.balance, 50);
  assert.ok(result.errors.some((e) => e.includes("[DEGRADED]")), "should be degraded when RPCs fail");
  assert.ok(result.errors.some((e) => e.includes("cache_fallback_live_failed")), "reason should be cache_fallback_live_failed");
  // Finances (17/12): a balance served from the cache is dated, as priceStale/priceTs for prices.
  assert.equal(result.native.balanceStale, true);
  assert.equal(result.native.balanceTs, cachedTs, "balanceTs is the last real read, not now");
  // And it is not written back to the no-activity shortcut, where it would come out fresh.
  assert.equal(store.has(`bal_cache:base:${OWNER}`), false);
});

test("readErc20Balance: consensus RPC beats stale token cache", async () => {
  const CONTRACT = "0x1111111111111111111111111111111111111111";
  const TOKEN_BALANCE_WEI = 1_000_000_000_000_000_000n; // 1 token (18 decimals)
  const STALE_BALANCE_WEI = 100_000_000_000_000_000n; // 0.1 token (18 decimals)

  const discovery: TokenDiscovery = {
    async discoverTokensForWallet(): Promise<DiscoveredToken[]> {
      return [{ contract: CONTRACT, symbol: "TST", name: "Test Token", decimals: 18 }];
    },
  };

  const dispatcher = mockDispatcherWithAttempts([
    { endpoint: "https://rpc1.example", ok: true },
    { endpoint: "https://rpc2.example", ok: true },
  ]);

  const rpc = {
    async getBalance(): Promise<bigint> { return 0n; },
    async blockNumber(): Promise<number> { return 20_000_000; },
    // Multicall returns 0x ÔåÆ triggers per-token fallback
    async call(): Promise<string> { return "0x"; },
    // Per-token ethCall returns consensus balance
    async ethCall(): Promise<string> {
      return "0x" + TOKEN_BALANCE_WEI.toString(16).padStart(64, "0");
    },
  };

  // Stale cache: 48h old, 0.1 token ÔåÆ age > 24h ÔåÆ confidence capped at 0.25
  const store = new Map<string, unknown>([[
    `token:base:${CONTRACT.toLowerCase()}:${OWNER}`,
    { balance: STALE_BALANCE_WEI.toString(), ts: Date.now() - 48 * 60 * 60 * 1000, confidence: 0.8 },
  ]]);

  const result = await getEvmWalletAssets(OWNER, "base", {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources: makeNativeSources(null),
    sharedPriceCache: new MemoryPricingCache(),
    tokenDiscovery: discovery,
    cache: makeCacheStore(store),
    fxRate: 1,
  });

  // Token balance = 1 (consensus RPC wins over stale 0.1 cache)
  assert.equal(result.tokens.length, 1);
  assert.equal(result.tokens[0]?.symbol, "TST");
  assert.equal(result.tokens[0]?.balance, 1);
  // A live balance carries no stale mark.
  assert.equal(result.tokens[0]?.balanceStale, undefined);
  assert.equal(result.tokens[0]?.balanceTs, undefined);
});

test("readErc20Balance: RPC consensus failure preserves fresh token cache", async () => {
  const CONTRACT = "0x1111111111111111111111111111111111111111";
  const TOKEN_BALANCE_WEI = 1_000_000_000_000_000_000n;

  const discovery: TokenDiscovery = {
    async discoverTokensForWallet(): Promise<DiscoveredToken[]> {
      return [{ contract: CONTRACT, symbol: "TST", name: "Test Token", decimals: 18 }];
    },
  };

  const dispatcher = mockDispatcherWithAttempts([
    { endpoint: "https://rpc1.example", ok: false, error: "timeout" },
    { endpoint: "https://rpc2.example", ok: false, error: "fetch failed" },
  ]);

  const rpc = {
    async getBalance(): Promise<bigint> { throw new Error("timeout"); },
    async call(): Promise<string> { throw new Error("timeout"); },
    async ethCall(): Promise<string> { throw new Error("timeout"); },
  };

  const cachedTs = Date.now() - 5 * 60 * 1000;
  const store = new Map<string, unknown>([[
    `token:base:${CONTRACT.toLowerCase()}:${OWNER}`,
    { balance: TOKEN_BALANCE_WEI.toString(), ts: cachedTs, source: "rpc", confidence: 1 },
  ]]);

  const result = await getEvmWalletAssets(OWNER, "base", {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources: makeNativeSources(null),
    sharedPriceCache: new MemoryPricingCache(),
    tokenDiscovery: discovery,
    cache: makeCacheStore(store),
    fxRate: 1,
  });

  assert.equal(result.tokens.length, 1);
  assert.equal(result.tokens[0]?.balance, 1);
  assert.ok(result.errors.some((e) => e.includes("[DEGRADED]") && e.includes("cache_fallback_live_failed")));
  assert.equal(result.tokens[0]?.balanceStale, true);
  assert.equal(result.tokens[0]?.balanceTs, cachedTs);
});

test("batch scan: cache fallback balances are dated and never written back as fresh", async () => {
  const CONTRACT = "0x1111111111111111111111111111111111111111";
  const TOKEN_BALANCE_WEI = 1_000_000_000_000_000_000n;
  const CACHED_ETH = 2_000_000_000_000_000_000n;
  const discovery: TokenDiscovery = {
    async discoverTokensForWallet(): Promise<DiscoveredToken[]> {
      return [{ contract: CONTRACT, symbol: "TST", name: "Test Token", decimals: 18 }];
    },
  };
  const dispatcher = mockDispatcherWithAttempts([
    { endpoint: "https://rpc1.example", ok: false, error: "timeout" },
    { endpoint: "https://rpc2.example", ok: false, error: "fetch failed" },
  ]);
  const rpc = {
    async getBalance(): Promise<bigint> { throw new Error("timeout"); },
    async blockNumber(): Promise<number> { throw new Error("timeout"); },
    async call(): Promise<string> { throw new Error("timeout"); },
    async ethCall(): Promise<string> { throw new Error("timeout"); },
  };
  const tokenTs = Date.now() - 10 * 60 * 1000;
  const nativeTs = Date.now() - 7 * 60 * 1000;
  const tokenKey = `token:base:${CONTRACT.toLowerCase()}:${OWNER}`;
  const store = new Map<string, unknown>([
    [tokenKey, { balance: TOKEN_BALANCE_WEI.toString(), ts: tokenTs, source: "rpc", confidence: 1 }],
    [`native:base:${OWNER}`, { balance: CACHED_ETH.toString(), ts: nativeTs, source: "rpc", confidence: 1 }],
  ]);

  const result = await getEvmWalletsAssets([OWNER], "base", {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources: makeNativeSources(3000),
    sharedPriceCache: new MemoryPricingCache(),
    tokenDiscovery: discovery,
    cache: makeCacheStore(store),
    fxRate: 1,
  });

  const assets = result.wallets[0]?.assets;
  assert.ok(assets, "the wallet must be scanned");
  assert.equal(assets.native.balance, 2);
  assert.equal(assets.native.balanceStale, true);
  assert.equal(assets.native.balanceTs, nativeTs);
  const token = assets.tokens.find((t) => t.contract.toLowerCase() === CONTRACT);
  assert.equal(token?.balance, 1);
  assert.equal(token?.balanceStale, true);
  assert.equal(token?.balanceTs, tokenTs);
  // The per-token cache keeps the date of the last real read: the fallback balance is not
  // written back as a fresh multicall read.
  assert.equal((store.get(tokenKey) as { ts: number }).ts, tokenTs);
  assert.equal(store.has(`bal_cache:base:${OWNER}`), false);
});

test("batch scan: an undecodable Multicall result is never cached as a fresh zero", async () => {
  const CONTRACT = "0x1111111111111111111111111111111111111111";
  const WALLET = "0x00000000000000000000000000000000000000a1"; // its own wallet: no state shared with other tests
  const discovery: TokenDiscovery = {
    async discoverTokensForWallet(): Promise<DiscoveredToken[]> {
      return [{ contract: CONTRACT, symbol: "TST", name: "Test Token", decimals: 18 }];
    },
  };
  const dispatcher = mockDispatcherWithAttempts([
    { endpoint: "https://rpc1.example", ok: true },
    { endpoint: "https://rpc2.example", ok: true },
  ]);
  // Multicall3 says success, but its returnData ("0xzz") does not decode; the per-token read then fails.
  const malformed = "0x" + word("20") + word("1") + word("20") + word("1") + word("40") + word("1") + "zz".padEnd(64, "0");
  const rpc = {
    async getBalance(): Promise<bigint> { return 0n; },
    async blockNumber(): Promise<number> { throw new Error("timeout"); }, // no block number cached for later tests
    async call(): Promise<string> { return malformed; },
    async ethCall(): Promise<string> { throw new Error("timeout"); },
  };
  const tokenTs = Date.now() - 10 * 60 * 1000;
  const tokenKey = `token:base:${CONTRACT.toLowerCase()}:${WALLET}`;
  const store = new Map<string, unknown>([[tokenKey, { balance: "0", ts: tokenTs, source: "rpc", confidence: 1 }]]);

  await getEvmWalletsAssets([WALLET], "base", {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources: makeNativeSources(null),
    sharedPriceCache: new MemoryPricingCache(),
    tokenDiscovery: discovery,
    cache: makeCacheStore(store),
    fxRate: 1,
  });

  assert.equal((store.get(tokenKey) as { ts: number }).ts, tokenTs, "the cached zero keeps the date of its last real read");
});

test("batch scan: a token balance that was not read is reported, and never leads to an empty wallet", async () => {
  const discovery: TokenDiscovery = {
    async discoverTokensForWallet(): Promise<DiscoveredToken[]> {
      return [{ contract: "0x1111111111111111111111111111111111111111", symbol: "TST", name: "Test Token", decimals: 18 }];
    },
  };
  const dispatcher = {
    async run(_endpoints: string[], op: (endpoint: string) => Promise<unknown>) {
      let value: unknown;
      try { value = await op("https://rpc1.example"); } catch (error) {
        if ((error as Error).message === "boom") throw error; // the dispatcher itself fails
        return { consensus: false, value: undefined, votes: 0, total: 1, attempts: [{ ok: false, error: "timeout", endpoint: "https://rpc1.example" }] };
      }
      const attempts = ["https://rpc1.example", "https://rpc2.example"].map((endpoint) => ({ ok: true, value, endpoint }));
      return { consensus: true, value, votes: 2, total: 2, attempts };
    },
  };
  // Multicall3 says success with a one-byte answer: it decodes to 0 but is not a balance.
  const shortWord = "0x" + word("20") + word("1") + word("20") + word("1") + word("40") + word("1") + "00".padEnd(64, "0");
  const cases: Array<[string, string, () => Promise<string>]> = [
    ["short answer everywhere", "0x00000000000000000000000000000000000000b1", async () => "0x00"],
    ["per-token read that throws", "0x00000000000000000000000000000000000000b2", async () => { throw new Error("boom"); }],
  ];
  for (const [label, wallet, ethCall] of cases) {
    const rpc = {
      async getBalance(): Promise<bigint> { return 0n; },
      async blockNumber(): Promise<number> { return 20_000_000; },
      async call(): Promise<string> { return shortWord; },
      ethCall,
    };
    const cache = new MemoryCacheStore();
    // GNOSIS: no other test of this file reads the block number cached here.
    const read = async () => (await getEvmWalletsAssets([wallet], "GNOSIS", {
      dispatcher: dispatcher as never, rpc: rpc as never, sources: makeNativeSources(null),
      sharedPriceCache: new MemoryPricingCache(), tokenDiscovery: discovery, cache, fxRate: 1,
    })).wallets[0]!.assets;
    assert.ok((await read()).errors.some((e) => e.startsWith("[DEGRADED] TST balance unavailable")), label);
    assert.ok(!(await read()).errors.some((e) => e.includes("[CACHED_EMPTY]")), `${label}: not proven empty`);
  }
});

test("batch scan: a log range that could not be read is reported, and never leads to an empty wallet", async () => {
  const dispatcher = {
    async run(_endpoints: string[], op: (endpoint: string) => Promise<unknown>) {
      try {
        const value = await op("https://rpc1.example");
        return { consensus: true, value, votes: 2, total: 2, attempts: ["https://rpc1.example", "https://rpc2.example"].map((endpoint) => ({ ok: true, value, endpoint })) };
      } catch {
        return { consensus: false, value: undefined, votes: 0, total: 1, attempts: [{ ok: false, error: "timeout", endpoint: "https://rpc1.example" }] };
      }
    },
  };
  const rpc = {
    async getBalance(): Promise<bigint> { return 0n; },
    async blockNumber(): Promise<number> { throw new Error("timeout"); },
  };
  const cache = new MemoryCacheStore();
  const read = async () => (await getEvmWalletsAssets(["0x00000000000000000000000000000000000000b3"], "SCROLL", {
    dispatcher: dispatcher as never, rpc: rpc as never, sources: makeNativeSources(null), sharedPriceCache: new MemoryPricingCache(),
    tokenDiscovery: { discoverTokensForWallet: async () => [] }, cache, fxRate: 1,
  })).wallets[0]!.assets;
  assert.ok((await read()).errors.some((e) => e.startsWith("blockNumber unavailable")));
  assert.ok(!(await read()).errors.some((e) => e.includes("[CACHED_EMPTY]")), "not proven empty");
});

test("readErc20Balance: confirmed zero overwrites positive token cache", async () => {
  const CONTRACT = "0x1111111111111111111111111111111111111111";
  const TOKEN_BALANCE_WEI = 1_000_000_000_000_000_000n;

  const discovery: TokenDiscovery = {
    async discoverTokensForWallet(): Promise<DiscoveredToken[]> {
      return [{ contract: CONTRACT, symbol: "TST", name: "Test Token", decimals: 18 }];
    },
  };

  const dispatcher = mockDispatcherWithAttempts([
    { endpoint: "https://rpc1.example", ok: true },
    { endpoint: "https://rpc2.example", ok: true },
  ]);

  const rpc = {
    async getBalance(): Promise<bigint> { return 0n; },
    async blockNumber(): Promise<number> { return 20_000_000; },
    async call(): Promise<string> { return "0x"; },
    async ethCall(): Promise<string> { return "0x" + "0".repeat(64); },
  };

  const tokenCacheKey = `token:base:${CONTRACT.toLowerCase()}:${OWNER}`;
  const store = new Map<string, unknown>([[
    tokenCacheKey,
    { balance: TOKEN_BALANCE_WEI.toString(), ts: Date.now(), source: "rpc", confidence: 1 },
  ]]);

  const result = await getEvmWalletAssets(OWNER, "base", {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources: makeNativeSources(null),
    sharedPriceCache: new MemoryPricingCache(),
    tokenDiscovery: discovery,
    cache: makeCacheStore(store),
    fxRate: 1,
  });

  assert.equal(result.tokens.length, 0);
  const cached = store.get(tokenCacheKey) as { balance: string } | undefined;
  assert.equal(cached?.balance, "0");
});

test("multicall confirmed zero overwrites positive token cache", async () => {
  const CONTRACT = "0x1111111111111111111111111111111111111111";
  const discovery: TokenDiscovery = {
    async discoverTokensForWallet(): Promise<DiscoveredToken[]> {
      return [{ contract: CONTRACT, symbol: "TST", name: "Test Token", decimals: 18 }];
    },
  };

  const dispatcher = mockDispatcherWithAttempts([
    { endpoint: "https://rpc1.example", ok: true },
    { endpoint: "https://rpc2.example", ok: true },
  ]);

  const rpc = {
    async getBalance(): Promise<bigint> { return 0n; },
    async blockNumber(): Promise<number> { return 20_000_000; },
    async call(): Promise<string> { return encodeSingleMulticallResult(0n); },
    async ethCall(): Promise<string> { throw new Error("ethCall fallback should not run"); },
  };

  const tokenCacheKey = `token:base:${CONTRACT.toLowerCase()}:${OWNER}`;
  const store = new Map<string, unknown>([[
    tokenCacheKey,
    { balance: 1_000_000_000_000_000_000n.toString(), ts: Date.now(), source: "rpc", confidence: 1 },
  ]]);

  const result = await getEvmWalletAssets(OWNER, "base", {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources: makeNativeSources(null),
    sharedPriceCache: new MemoryPricingCache(),
    tokenDiscovery: discovery,
    cache: makeCacheStore(store),
    fxRate: 1,
  });

  assert.equal(result.tokens.length, 0);
  const cached = store.get(tokenCacheKey) as { balance: string } | undefined;
  assert.equal(cached?.balance, "0");
});

test("readErc20Balance: non-ERC20 all-revert ÔåÆ token skipped", async () => {
  const CONTRACT = "0x1111111111111111111111111111111111111111";

  const discovery: TokenDiscovery = {
    async discoverTokensForWallet(): Promise<DiscoveredToken[]> {
      return [{ contract: CONTRACT, symbol: "NOPE", name: "Not An ERC20", decimals: 18 }];
    },
  };

  // All RPCs revert ÔåÆ non_erc20_revert ÔåÆ token skipped
  const dispatcher = mockDispatcherWithAttempts([
    { endpoint: "https://rpc1.example", ok: true },
    { endpoint: "https://rpc2.example", ok: true },
  ]);

  const rpc = {
    async getBalance(): Promise<bigint> { return 0n; },
    async blockNumber(): Promise<number> { return 20_000_000; },
    async call(): Promise<string> { return "0x"; },
    async ethCall(): Promise<string> { throw new Error("execution reverted"); },
  };

  const store = new Map<string, unknown>();

  const result = await getEvmWalletAssets(OWNER, "base", {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources: makeNativeSources(null),
    sharedPriceCache: new MemoryPricingCache(),
    tokenDiscovery: discovery,
    cache: makeCacheStore(store),
    fxRate: 1,
  });

  // Token should be skipped (not in results), skip cache written
  assert.equal(result.tokens.length, 0, "non-ERC20 token should be skipped");
  const skipKey = `meta:skip:base:${CONTRACT.toLowerCase()}`;
  assert.ok(store.has(skipKey), "skip cache should be written for non-ERC20");
});

test("readErc20Balance: a contract most nodes refuse is skipped, unless a balance is known", async () => {
  const { readErc20Balance } = await import("./evm-balances.js");
  const CONTRACT = "0x8888888888888888888888888888888888888888";
  const revert = { ok: false, value: null, error: new Error("execution reverted") };
  const timeout = { ok: false, value: null, error: new Error("timeout") };
  const five = { ok: true, value: "0x" + "5".padStart(64, "0") };
  const read = async (attempts: object[], cached?: object) => {
    const store = new Map<string, unknown>();
    if (cached) store.set(`token:base:${CONTRACT}:${OWNER}`, cached);
    const dispatcher = { async run() { return { consensus: false, value: null, votes: 1, total: attempts.length, attempts }; } };
    const res = await readErc20Balance(dispatcher as never, {} as never, [], CONTRACT, OWNER, "BASE", makeCacheStore(store));
    return { skipped: res.skipped, degraded: res.decision.degraded, raw: res.decision.raw, marked: store.has(`meta:skip:base:${CONTRACT}`) };
  };

  // Two nodes say the contract has no such function, the third never answers: that used to stay a failure forever.
  // The 24h mark hides the contract from every wallet, so it still takes every node.
  assert.deepEqual(await read([revert, revert, timeout]), { skipped: true, degraded: false, raw: 0n, marked: false });
  assert.deepEqual(await read([revert, revert, revert]), { skipped: true, degraded: false, raw: 0n, marked: true });
  // Arbitrum Stylus contract nobody reactivated after an upgrade: the nodes never say « revert ».
  const dormant = { ok: false, value: null, error: new Error("RPC error -32000: error ProgramNeedsUpgrade(2, 3)") };
  const quota = { ok: false, value: null, error: new Error("RPC error -32001: You've reached the usage limit, please upgrade") };
  assert.deepEqual(await read([dormant, quota, dormant]), { skipped: true, degraded: false, raw: 0n, marked: false });
  assert.deepEqual(await read([dormant, dormant, dormant]), { skipped: true, degraded: false, raw: 0n, marked: true });
  assert.deepEqual(await read([quota, quota, dormant]), { skipped: false, degraded: true, raw: 0n, marked: false }, "a node out of quota says nothing about the contract");
  // A silent majority, one real balance or a recent one: never set aside.
  assert.deepEqual(await read([revert, timeout, timeout]), { skipped: false, degraded: true, raw: 0n, marked: false });
  assert.deepEqual(await read([revert, timeout]), { skipped: false, degraded: true, raw: 0n, marked: false });
  assert.deepEqual(await read([revert, revert, five]), { skipped: false, degraded: false, raw: 5n, marked: false });
  assert.deepEqual(
    await read([revert, revert, timeout], { balance: "7", ts: Date.now(), source: "rpc", confidence: 0.9 }),
    { skipped: false, degraded: true, raw: 7n, marked: false },
  );
});

test("readErc20Balance: custom balanceSelector reads from non-standard contract", async () => {
  const CONTRACT = "0x521b4c065bbdbe3e20b3727340730936912dfa46";
  // locks(address) returns (uint128,uint64) — ABI encodes the first 32 bytes
  // with the uint128 amount, second 32 bytes with the unlock time.
  // For 71.20 WCT the first word is 0x3dc1e8a73f0fd0962.
  const AMOUNT_HEX = "0x000000000000000000000000000000000000000000000003dc1e8a73f0fd0962";

  const discovery: TokenDiscovery = {
    async discoverTokensForWallet(): Promise<DiscoveredToken[]> {
      return [
        {
          contract: CONTRACT,
          symbol: "WCT Stake",
          name: "WCT Stake Weight",
          decimals: 18,
          balanceSelector: "0x5de9a137", // locks(address)
        },
      ];
    },
  };

  const dispatcher = mockDispatcherWithAttempts([
    { endpoint: "https://rpc1.example", ok: true },
    { endpoint: "https://rpc2.example", ok: true },
  ]);

  let receivedData: string | null = null;
  const rpc = {
    async getBalance(): Promise<bigint> { return 0n; },
    async blockNumber(): Promise<number> { return 20_000_000; },
    async call(): Promise<string> { return "0x"; },
    async ethCall(_e: string, _t: string, data: string, _b: string): Promise<string> {
      receivedData = data;
      return AMOUNT_HEX;
    },
  };

  const store = new Map<string, unknown>();
  const result = await getEvmWalletAssets(OWNER, "optimism", {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources: makeNativeSources(null),
    sharedPriceCache: new MemoryPricingCache(),
    tokenDiscovery: discovery,
    cache: makeCacheStore(store),
    fxRate: 1,
  });

  // The custom selector must have been used (locks(address) starts with 0x5de9a137).
  assert.ok(receivedData, "ethCall must have been called");
  assert.ok(receivedData!.startsWith("0x5de9a137"), `expected custom selector 0x5de9a137, got ${receivedData}`);
  assert.equal(result.tokens.length, 1, "expected one token via custom selector");
  const stake = result.tokens[0] as { symbol: string; balance: number };
  assert.equal(stake.symbol, "WCT Stake");
  assert.ok(Math.abs(stake.balance - 71.2) < 0.01, `expected ~71.2 WCT, got ${stake.balance}`);
});

// ÔöÇÔöÇÔöÇ getEvmWalletsAssets (multi-wallet batch) tests ÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇ

const WALLET_A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const WALLET_B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

test("getEvmWalletsAssets: negative cache hit uses native liveness before serving cached empty", async () => {
  const store = new Map<string, unknown>([
    [`empty:base:${WALLET_A.toLowerCase()}`, { chain: "base", chainName: "Base", nativeSymbol: "ETH" }],
  ]);
  const cache = makeCacheStore(store);

  let blockNumberCalls = 0;
  let discoveryCalls = 0;
  let nativeCalls = 0;
  const dispatcher = mockDispatcherWithAttempts([
    { endpoint: "https://rpc.example", ok: true },
  ]);
  const rpc = {
    async blockNumber(): Promise<number> { blockNumberCalls++; return 20_000_000; },
    async getBalance(): Promise<bigint> { nativeCalls++; return 0n; },
    async getLogs(): Promise<any[]> { discoveryCalls++; return []; },
    async call(): Promise<string> { return "0x"; },
    async ethCall(): Promise<string> { return "0x"; },
    async batch(): Promise<any[]> { return []; },
  };

  const result = await getEvmWalletsAssets([WALLET_A], "base", {
    cache,
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    fxRate: 1,
  });

  assert.equal(result.wallets.length, 1);
  assert.equal(result.wallets[0]!.address, WALLET_A);
  assert.ok(result.wallets[0]!.assets.errors.some((e: string) => e.includes("CACHED_EMPTY")), "should have CACHED_EMPTY error");
  assert.equal(result.wallets[0]!.assets.tokens.length, 0, "no tokens for empty wallet");
  assert.equal(result.wallets[0]!.assets.native.balance, 0);
  assert.equal(result.wallets[0]!.assets.totalValueEur, 0);
  assert.equal(result.cacheStats.hits, 1, "cacheStats should count the hit");
  assert.equal(nativeCalls, 1, "negative cache must verify native liveness once");
  // blockNumber is called once for getRecentLogRange (before discovery loop)
  assert.equal(blockNumberCalls, 1);
  // discovery should NOT run for the negative-cache wallet
  assert.equal(discoveryCalls, 0, "discovery should be skipped for cached-empty wallet");
});

test("getEvmWalletsAssets writes empty cache with a 10 minute TTL", async () => {
  const store = new Map<string, unknown>();
  const ttls = new Map<string, number>();
  const cache = {
    async get<T>(key: string): Promise<T | undefined> { return store.get(key) as T | undefined; },
    async set<T>(key: string, value: T, ttlMs: number): Promise<void> { store.set(key, value); ttls.set(key, ttlMs); },
    async delete(key: string): Promise<void> { store.delete(key); },
    async clear(): Promise<void> { store.clear(); },
    async mget<T>(keys: string[]): Promise<(T | undefined)[]> { return keys.map((key) => store.get(key) as T | undefined); },
    async add<T>(key: string, value: T, ttlMs: number): Promise<boolean> { if (store.has(key)) return false; store.set(key, value); ttls.set(key, ttlMs); return true; },
  };
  const dispatcher = mockDispatcherWithAttempts([
    { endpoint: "https://rpc-1.example", ok: true },
    { endpoint: "https://rpc-2.example", ok: true },
  ]);
  const rpc = {
    async blockNumber(): Promise<number> { return 20_000_000; },
    async getBalance(): Promise<bigint> { return 0n; },
    async getLogs(): Promise<any[]> { return []; },
    async call(): Promise<string> { return "0x"; },
    async ethCall(): Promise<string> { return "0x"; },
    async batch(): Promise<any[]> { return []; },
  };

  const result = await getEvmWalletsAssets([WALLET_A], "base", {
    cache,
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources: makeNativeSources(3000),
    tokenDiscovery: { async discoverTokensForWallet(): Promise<DiscoveredToken[]> { return []; } },
    fxRate: 1,
  });

  assert.equal(result.wallets[0]!.assets.errors.length, 0);
  assert.equal(ttls.get(`empty:base:${WALLET_A.toLowerCase()}`), 10 * 60 * 1000);
});

test("getEvmWalletsAssets: negative cache is bypassed when native liveness detects funds", async () => {
  const store = new Map<string, unknown>([
    [`empty:base:${WALLET_A.toLowerCase()}`, { chain: "base", chainName: "Base", nativeSymbol: "ETH" }],
  ]);
  const cache = makeCacheStore(store);

  let nativeCalls = 0;
  let discoveryCalls = 0;
  const dispatcher = mockDispatcherWithAttempts([
    { endpoint: "https://rpc.example", ok: true },
  ]);
  const rpc = {
    async blockNumber(): Promise<number> { return 20_000_000; },
    async getBalance(): Promise<bigint> { nativeCalls++; return 1_000_000_000_000_000_000n; },
    async getLogs(): Promise<any[]> { discoveryCalls++; return []; },
    async call(): Promise<string> { return "0x"; },
    async ethCall(): Promise<string> { return "0x"; },
    async batch(): Promise<any[]> { return []; },
  };

  const result = await getEvmWalletsAssets([WALLET_A], "base", {
    cache,
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources: makeNativeSources(3000),
    sharedPriceCache: new MemoryPricingCache(),
    tokenDiscovery: { async discoverTokensForWallet(): Promise<DiscoveredToken[]> { discoveryCalls++; return []; } },
    fxRate: 1,
  });

  const wallet = result.wallets[0]!;
  assert.equal(wallet.assets.native.balance, 1);
  assert.equal(wallet.assets.native.valueEur, 3000);
  assert.ok(!wallet.assets.errors.some((e: string) => e.includes("CACHED_EMPTY")), "funded wallet must not be served from empty cache");
  assert.ok(nativeCalls >= 1, "native liveness must hit RPC");
  assert.equal(discoveryCalls, 1, "discovery should run after empty cache is bypassed");
});

test("getEvmWalletsAssets: multiple wallets ÔÇö negative cache + active discovery mixed", async () => {
  // Wallet A: negative cache hit ÔåÆ skips RPC
  // Wallet B: no cache ÔåÆ runs discovery (mock returns empty)
  const store = new Map<string, unknown>([
    [`empty:base:${WALLET_A.toLowerCase()}`, { chain: "base", chainName: "Base", nativeSymbol: "ETH" }],
  ]);
  const cache = makeCacheStore(store);

  const dispatcher = mockDispatcherWithAttempts([
    { endpoint: "https://rpc.example", ok: true },
  ]);
  const rpc = {
    async blockNumber(): Promise<number> { return 20_000_000; },
    async getBalance(): Promise<bigint> { return 0n; },
    async getLogs(): Promise<any[]> { return []; },
    async call(): Promise<string> { return "0x"; },
    async ethCall(): Promise<string> { return "0x"; },
    async batch(): Promise<any[]> { return []; },
  };

  const result = await getEvmWalletsAssets([WALLET_A, WALLET_B], "base", {
    cache,
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    fxRate: 1,
  });

  assert.equal(result.wallets.length, 2);

  // Wallet A: negative cache hit
  const walletA = result.wallets.find((w) => w.address === WALLET_A)!;
  assert.ok(walletA, "wallet A should be present");
  assert.ok(walletA.assets.errors.some((e: string) => e.includes("CACHED_EMPTY")), "wallet A should be CACHED_EMPTY");
  assert.equal(walletA.assets.tokens.length, 0);
  assert.equal(walletA.assets.totalValueEur, 0);

  // Wallet B: active scan (discovery returned empty ÔåÆ no tokens, native=0)
  const walletB = result.wallets.find((w) => w.address === WALLET_B)!;
  assert.ok(walletB, "wallet B should be present");
  assert.equal(walletB.assets.tokens.length, 0);
  assert.equal(walletB.assets.native.balance, 0);

  // Both wallets should have different error arrays (not shared)
  assert.ok(walletA.assets.errors.length > 0, "wallet A should have errors");
  // Wallet B errors should NOT contain CACHED_EMPTY
  assert.ok(!walletB.assets.errors.some((e: string) => e.includes("CACHED_EMPTY")), "wallet B should not have CACHED_EMPTY");

  assert.equal(result.cacheStats.hits, 1, "one cache hit from wallet A");
});

test("getEvmWalletsAssets: custom tokens added to results even when discovery is empty", async () => {
  // No cached tokens, but customTokens are provided ÔåÆ they go into activeTokenMap
  // Discovery mock returns empty, but custom token should still appear in results
  const CUSTOM = "0x9999999999999999999999999999999999999999";
  const store = new Map<string, unknown>();
  const cache = makeCacheStore(store);

  const dispatcher = mockDispatcherWithAttempts([
    { endpoint: "https://rpc-1.example", ok: true },
    { endpoint: "https://rpc-2.example", ok: true },
  ]);
  const rpc = {
    async blockNumber(): Promise<number> { return 20_000_000; },
    async getBalance(): Promise<bigint> { return 0n; },
    async getLogs(): Promise<any[]> { return []; },
    // Multicall3 returns 0 balance for the custom token ÔåÆ falls through to ethCall
    async call(): Promise<string> { return "0x"; },
    // Per-token ethCall returns 1 token balance for the custom contract
    async ethCall(_endpoint: string, to: string, data = ""): Promise<string> {
      if (to.toLowerCase() === CUSTOM.toLowerCase()) {
        if (data.startsWith("0x95d89b41")) return encodeAbiString("MOCK");
        if (data.startsWith("0x06fdde03")) return encodeAbiString("Mock Token");
        if (data.startsWith("0x313ce567")) return "0x" + 18n.toString(16).padStart(64, "0");
        return "0x" + 1_000_000_000_000_000_000n.toString(16).padStart(64, "0");
      }
      return "0x";
    },
    async batch(): Promise<any[]> { return []; },
  };

  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => 42, getNativePriceUsd: async () => null },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };

  const result = await getEvmWalletsAssets([WALLET_A], "base", {
    cache,
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    customTokens: [CUSTOM],
    sources,
    sharedPriceCache: new MemoryPricingCache(), // fresh cache ÔÇö isolate from other tests
    fxRate: 1,
  });

  assert.equal(result.wallets.length, 1);
  // Custom token should appear in results even though discovery returned empty
  const wallet = result.wallets[0]!;
  const customToken = wallet.assets.tokens.find((t) => t.contract.toLowerCase() === CUSTOM.toLowerCase());
  assert.ok(customToken, "custom token should be in results");
  assert.equal(customToken!.symbol, "MOCK");
  assert.equal(customToken!.name, "Mock Token");
  assert.equal(customToken!.balance, 1);
  // Price comes from DefiLlama mock (42 USD * 1 fxRate = 42 EUR)
  assert.equal(customToken!.priceEur, 42);
  assert.equal(customToken!.valueEur, 42);
});

for (const found of [{}, { balanceSelector: "0x70a08231" }]) test(`getEvmWalletsAssets: a custom token the wallet search already found is counted once ${JSON.stringify(found)}`, async () => {
  // No cached tokens, but customTokens are provided ÔåÆ they go into activeTokenMap
  // Discovery mock returns empty, but custom token should still appear in results
  const CUSTOM = "0x9999999999999999999999999999999999999999";
  const store = new Map<string, unknown>();
  const cache = makeCacheStore(store);

  const dispatcher = mockDispatcherWithAttempts([
    { endpoint: "https://rpc-1.example", ok: true },
    { endpoint: "https://rpc-2.example", ok: true },
  ]);
  const rpc = {
    async blockNumber(): Promise<number> { return 20_000_000; },
    async getBalance(): Promise<bigint> { return 0n; },
    async getLogs(): Promise<any[]> { return []; },
    // Multicall3 returns 0 balance for the custom token ÔåÆ falls through to ethCall
    async call(): Promise<string> { return "0x"; },
    // Per-token ethCall returns 1 token balance for the custom contract
    async ethCall(_endpoint: string, to: string, data = ""): Promise<string> {
      if (to.toLowerCase() === CUSTOM.toLowerCase()) {
        if (data.startsWith("0x95d89b41")) return encodeAbiString("MOCK");
        if (data.startsWith("0x06fdde03")) return encodeAbiString("Mock Token");
        if (data.startsWith("0x313ce567")) return "0x" + 18n.toString(16).padStart(64, "0");
        return "0x" + 1_000_000_000_000_000_000n.toString(16).padStart(64, "0");
      }
      return "0x";
    },
    async batch(): Promise<any[]> { return []; },
  };

  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => 42, getNativePriceUsd: async () => null },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };

  const result = await getEvmWalletsAssets([WALLET_A], "base", {
    cache,
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    customTokens: [CUSTOM],
    tokenDiscovery: { discoverTokensForWallet: async () => [{ contract: CUSTOM, symbol: "MOCK", name: "Mock Token", decimals: 18, ...found }] } as never,
    sources,
    sharedPriceCache: new MemoryPricingCache(), // fresh cache ÔÇö isolate from other tests
    fxRate: 1,
  });

  assert.equal(result.wallets.length, 1);
  const wallet = result.wallets[0]!;
  assert.equal(wallet.assets.tokens.filter((t) => t.contract.toLowerCase() === CUSTOM).length, 1);
  assert.equal(wallet.assets.totalValueEur, 42);
});

test("normalizeBalanceSelectorExtraArgs upgrades cached address args to ABI words", () => {
  assert.deepEqual(
    normalizeBalanceSelectorExtraArgs(["0x87eee96d50fb761ad85b1c982d28a042169d61b1"]),
    ["0x00000000000000000000000087eee96d50fb761ad85b1c982d28a042169d61b1"],
  );
  assert.equal(normalizeBalanceSelectorExtraArgs(["0xnot-a-word"]), null);
});

test("normalizeCachedDiscoveryTokens drops persisted Compound positions for fresh dynamic discovery", () => {
  const errors: string[] = [];
  const cached = normalizeCachedDiscoveryTokens([
    {
      contract: "0x87eee96d50fb761ad85b1c982d28a042169d61b1",
      symbol: "Comp wrsETH",
      name: "Compound V3 wrsETH Collateral",
      decimals: 18,
      source: "registry",
      balanceSelector: "0x5c2549ee",
      balanceSelectorExtraArgs: ["0x00000000000000000000000087eee96d50fb761ad85b1c982d28a042169d61b1"],
      defi: { protocol: "compound-v3", type: "lending_collateral", liquidityStatus: "flex", confidence: "high" },
    },
    { contract: CUSTOM, symbol: "KEEP", name: "Keep", decimals: 18, source: "logs" },
  ] satisfies DiscoveredToken[], errors);

  assert.deepEqual(cached?.map((token) => token.symbol), ["KEEP"]);
});

test("discoveredTokenVariantKey treats selector extra args case-insensitively", () => {
  const lower = discoveredTokenVariantKey({
    contract: "0xE36A30D249f7761327fd973001A32010b521b6Fd",
    balanceSelector: "0x5c2549ee",
    balanceSelectorExtraArgs: ["0x00000000000000000000000087eee96d50fb761ad85b1c982d28a042169d61b1"],
  });
  const mixed = discoveredTokenVariantKey({
    contract: "0xe36a30d249f7761327fd973001a32010b521b6fd",
    balanceSelector: "0x5C2549EE",
    balanceSelectorExtraArgs: ["0x00000000000000000000000087eEE96D50Fb761AD85B1c982d28A042169d61B1"],
  });

  assert.equal(lower, mixed);
});

test("getEvmWalletsAssets: preserves custom selector variants on the same contract", async () => {
  const COMET = "0xE36A30D249f7761327fd973001A32010b521b6Fd";
  const WRSETH_COLLATERAL = "0x87eEE96D50Fb761AD85B1c982d28A042169d61b1";
  const COLLATERAL_ARG = `0x000000000000000000000000${WRSETH_COLLATERAL.slice(2)}`;
  const borrowRaw = 2_000_000_000_000_000_000n;
  const collateralRaw = 3_000_000_000_000_000_000n;
  const ethCalls: string[] = [];
  const expectedCollateralCall = `0x5c2549ee${WALLET_A.toLowerCase().replace(/^0x/, "").padStart(64, "0")}${COLLATERAL_ARG.toLowerCase().replace(/^0x/, "")}`;

  const discovery: TokenDiscovery = {
    async discoverTokensForWallet(): Promise<DiscoveredToken[]> {
      return [
        {
          contract: COMET,
          symbol: "Comp WETH Borrow",
          name: "Compound V3 cWETHv3 Borrowed",
          decimals: 18,
          balanceSelector: "0x374c49b4",
          defi: {
            protocol: "compound-v3",
            type: "lending_debt",
            underlying: "native",
            liquidityStatus: "flex",
            confidence: "high",
            pricing: { mode: "mirror_native", sign: "debt" },
          },
        },
        {
          contract: COMET,
          pricingContract: WRSETH_COLLATERAL,
          symbol: "Comp wrsETH",
          name: "Compound V3 cWETHv3 Collateral",
          decimals: 18,
          balanceSelector: "0x5c2549ee",
          balanceSelectorExtraArgs: [COLLATERAL_ARG],
          defi: {
            protocol: "compound-v3",
            type: "lending_collateral",
            underlying: WRSETH_COLLATERAL,
            liquidityStatus: "flex",
            confidence: "high",
            pricing: { mode: "direct", sign: "asset" },
          },
        },
      ];
    },
  };

  const dispatcher = mockDispatcherWithAttempts([
    { endpoint: "https://rpc-1.example", ok: true },
    { endpoint: "https://rpc-2.example", ok: true },
  ]);
  const rpc = {
    async blockNumber(): Promise<number> { return 20_000_000; },
    async getBalance(): Promise<bigint> { return 0n; },
    async getLogs(): Promise<any[]> { return []; },
    async call(): Promise<string> { return "0x"; },
    async ethCall(_endpoint: string, _to: string, data = ""): Promise<string> {
      ethCalls.push(data);
      if (data.startsWith("0x374c49b4")) return "0x" + borrowRaw.toString(16).padStart(64, "0");
      if (data.toLowerCase() === expectedCollateralCall) return "0x" + collateralRaw.toString(16).padStart(64, "0");
      return "0x";
    },
    async batch(): Promise<any[]> { return []; },
  };

  const result = await getEvmWalletsAssets([WALLET_A], "optimism", {
    cache: makeCacheStore(new Map<string, unknown>()),
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    tokenDiscovery: discovery,
    sources: makeNativeSources(null),
    sharedPriceCache: new MemoryPricingCache(),
    fxRate: 1,
  });

  const wallet = result.wallets[0]!;
  assert.deepEqual(wallet.assets.tokens.map((t) => t.symbol).sort(), ["Comp WETH Borrow", "Comp wrsETH"]);
  assert.equal(wallet.assets.tokens.find((t) => t.symbol === "Comp WETH Borrow")?.balance, 2);
  assert.equal(wallet.assets.tokens.find((t) => t.symbol === "Comp wrsETH")?.balance, 3);
  assert.equal(wallet.assets.tokens.find((t) => t.symbol === "Comp wrsETH")?.contract.toLowerCase(), WRSETH_COLLATERAL.toLowerCase());
  assert.equal((wallet.assets.tokens.find((t) => t.symbol === "Comp WETH Borrow")?.defi as { pricing?: { sign?: string } } | undefined)?.pricing?.sign, "debt");
  assert.ok(ethCalls.some((data) => data.startsWith("0x374c49b4")), "borrow selector should be called");
  assert.ok(
    ethCalls.some((data) => data.toLowerCase() === expectedCollateralCall),
    "collateral selector should encode wallet before the extra collateral argument",
  );
});

test("getEvmWalletAssets bulk pre-fetches GT prices before per-token cascade", async () => {
  const contracts = [
    "0x1111111111111111111111111111111111111111",
    "0x2222222222222222222222222222222222222222",
  ];
  const discovery: TokenDiscovery = {
    async discoverTokensForWallet(): Promise<DiscoveredToken[]> {
      return contracts.map((contract, index) => ({
        contract,
        symbol: `T${index}`,
        name: `Token ${index}`,
        decimals: 18,
      }));
    },
  };

  let batchCalled = false;
  let batchContracts: string[] = [];
  let gtPerTokenCalls = 0;
  const dispatcher = {
    async run<T>(
      _endpoints: ReadonlyArray<string>,
      call: (endpoint: string, opts: RpcCallOptions) => Promise<T>,
    ) {
      const value = await call("https://rpc.example", {});
      return { consensus: true, value, votes: 1, total: 1, attempts: [] };
    },
  };
  const rpc = {
    async getBalance(): Promise<bigint> { return 0n; },
    async call(): Promise<string> { return "0x"; },
    async ethCall(): Promise<string> {
      return "0x" + 1_000_000_000_000_000_000n.toString(16).padStart(64, "0");
    },
  };
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: {
      async batchTokenPrices(_network: string, c: string[]): Promise<Map<string, number>> {
        batchCalled = true;
        batchContracts = c;
        const map = new Map<string, number>();
        for (const addr of c) map.set(addr.toLowerCase(), 2);
        return map;
      },
      async getTokenPriceUsd(): Promise<null> {
        gtPerTokenCalls++;
        return null;
      },
    },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  } as PricingSourceSet;

  // Bulk GT prices are served only once confirmed (GT_OK marker from the per-token path).
  const priceCache = new MemoryPricingCache();
  for (const contract of contracts) priceCache.setMarker(gtConfirmMarkerKey("base", contract), "GT_OK");
  const result = await getEvmWalletAssets(OWNER, "base", {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources,
    tokenDiscovery: discovery,
    sharedPriceCache: priceCache,
    fxRate: 1,
  });

  assert.equal(batchCalled, true, "batchTokenPrices should be called");
  assert.equal(batchContracts.length, 2);
  assert.equal(result.tokens.length, 2);
  // Per-token GT calls should be skipped thanks to bulk pre-fetch cache population
  assert.equal(gtPerTokenCalls, 0, "per-token GT should not be called after bulk pre-fetch");
});

test("getEvmWalletsAssets: forceRefresh keeps current-run GT bulk prices", async () => {
  const discovery: TokenDiscovery = {
    async discoverTokensForWallet(): Promise<DiscoveredToken[]> {
      return [{ contract: CUSTOM, symbol: "MICRO", name: "Micro Token", decimals: 6 }];
    },
  };
  const dispatcher = mockDispatcherWithAttempts([
    { endpoint: "https://rpc.example", ok: true },
  ]);
  const rpc = {
    async blockNumber(): Promise<number> { return 20_000_000; },
    async getBalance(): Promise<bigint> { return 0n; },
    async getLogs(): Promise<any[]> { return []; },
    async call(): Promise<string> { return "0x"; },
    async ethCall(): Promise<string> {
      return "0x" + 1_000_000n.toString(16).padStart(64, "0");
    },
    async batch(): Promise<any[]> { return []; },
  };
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null, batchTokenPrices: async () => new Map() },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: {
      getTokenPriceUsd: async () => { throw new Error("must use current-run bulk price"); },
      batchTokenPrices: async () => new Map([[CUSTOM, 0.0000075]]),
    },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => 0.1 },
  };
  const priceCache = new MemoryPricingCache();
  priceCache.setMarker(gtConfirmMarkerKey("base", CUSTOM), "GT_OK");
  await priceCache.setPrice(`base:${CUSTOM}`, { priceEur: 9, ts: Date.now(), source: "poisoned-cache" });

  const result = await getEvmWalletsAssets([WALLET_A], "base", {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources,
    tokenDiscovery: discovery,
    sharedPriceCache: priceCache,
    fxRate: 1,
    forceRefresh: true,
  });

  assert.equal(result.wallets[0]?.assets.tokens[0]?.priceEur, 0.0000075);
});

test("getEvmWalletsAssets: forceRefresh native price falls back to stale cache", async () => {
  const dispatcher = mockDispatcherWithAttempts([
    { endpoint: "https://rpc.example", ok: true },
  ]);
  const rpc = {
    async blockNumber(): Promise<number> { return 20_000_000; },
    async getBalance(): Promise<bigint> { return 1_000_000_000_000_000_000n; },
    async getLogs(): Promise<any[]> { return []; },
    async call(): Promise<string> { return "0x"; },
    async ethCall(): Promise<string> { return "0x"; },
    async batch(): Promise<any[]> { return []; },
  };
  const priceCache = new MemoryPricingCache();
  priceCache.setPrice("native@base", { priceEur: 1500, ts: Date.now() - 2 * 60 * 60 * 1000, source: "llama-native" });

  const result = await getEvmWalletsAssets([WALLET_A], "base", {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources: makeNativeSources(null),
    tokenDiscovery: { async discoverTokensForWallet(): Promise<DiscoveredToken[]> { return []; } },
    sharedPriceCache: priceCache,
    fxRate: 1,
    forceRefresh: true,
  });

  assert.equal(result.wallets[0]?.assets.native.priceEur, 1500);
  assert.equal(result.wallets[0]?.assets.native.valueEur, 1500);
});

test("getEvmWalletsAssets: skips native precompile tokens", async () => {
  const nativePrecompiles = [
    { chain: "polygon", contract: "0x0000000000000000000000000000000000001010" },
    { chain: "celo", contract: "0x471ece3750da237f93b8e339c536989b8978a438" },
  ];
  const dispatcher = mockDispatcherWithAttempts([
    { endpoint: "https://rpc.example", ok: true },
  ]);
  for (const item of nativePrecompiles) {
    const rpc = {
      async blockNumber(): Promise<number> { return 20_000_000; },
      async getBalance(): Promise<bigint> { return 59_000_000_000_000_000_000n; },
      async getLogs(): Promise<any[]> { return []; },
      async call(): Promise<string> { return "0x"; },
      async ethCall(_endpoint: string, to: string): Promise<string> {
        if (to.toLowerCase() === item.contract) {
          return "0x" + 59_000_000_000_000_000_000n.toString(16).padStart(64, "0");
        }
        return "0x";
      },
      async batch(): Promise<any[]> { return []; },
    };

    const result = await getEvmWalletsAssets([WALLET_A], item.chain, {
      dispatcher: dispatcher as never,
      rpc: rpc as never,
      sources: makeNativeSources(0.07),
      tokenDiscovery: {
        async discoverTokensForWallet(): Promise<DiscoveredToken[]> {
          return [{ contract: item.contract, symbol: "NATIVE", name: "Native", decimals: 18 }];
        },
      },
      sharedPriceCache: new MemoryPricingCache(),
      fxRate: 1,
    });

    assert.equal(result.wallets[0]?.assets.native.balance, 59);
    assert.equal(result.wallets[0]?.assets.tokens.some((t) => t.contract.toLowerCase() === item.contract), false);
  }
});

test("getEvmWalletAssets: skips chain-declared native aliases (Arc ERC-20 USDC / EIP-7708 emitter)", async () => {
  // Arc's native gas token is USDC (18 dec). The 6-dec ERC-20 USDC interface
  // shares the same balance and the EIP-7708 system emitter logs native
  // transfers: shown as tokens, both would double-count the native USDC row.
  const arcUsdcErc20 = "0x3600000000000000000000000000000000000000";
  const arcSystemEmitter = "0xfffffffffffffffffffffffffffffffffffffffe";
  const legit = CUSTOM;
  const discovery: TokenDiscovery = {
    async discoverTokensForWallet(): Promise<DiscoveredToken[]> {
      return [
        { contract: arcUsdcErc20, symbol: "USDC", name: "USDC", decimals: 6 },
        { contract: arcSystemEmitter, symbol: "USDC", name: "USDC", decimals: 18 },
        { contract: legit, symbol: "EURC", name: "EURC", decimals: 6 },
      ];
    },
  };
  const dispatcher = {
    async run<T>(_endpoints: ReadonlyArray<string>, call: (endpoint: string, opts: RpcCallOptions) => Promise<T>) {
      const value = await call("https://rpc.example", {});
      return { consensus: true, value, votes: 1, total: 1, attempts: [] };
    },
  };
  const rpc = {
    async getBalance(): Promise<bigint> { return 0n; },
    async ethCall(): Promise<string> { return "0x" + 5_000_000n.toString(16).padStart(64, "0"); },
  };
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null },
    dexscreener: { getTokenPriceUsd: async () => 2 },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };

  const result = await getEvmWalletAssets(OWNER, "arc", {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources,
    tokenDiscovery: discovery,
    fxRate: 1,
  });

  const contracts = result.tokens.map((t) => t.contract.toLowerCase());
  assert.equal(contracts.includes(arcUsdcErc20), false, "the ERC-20 USDC interface must not duplicate the native USDC row");
  assert.equal(contracts.includes(arcSystemEmitter), false, "the EIP-7708 system emitter is not an ERC-20");
  assert.ok(contracts.includes(legit), "non-alias tokens must still surface");
});

// ÔöÇÔöÇÔöÇ P0-4/P0-5 regression tests ÔÇö batch native-only + bal_cache v2 ÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇÔöÇ

test("getEvmWalletsAssets: batch EVM native-only ÔÇö wallet without tokens still reads native balance", async () => {
  const store = new Map<string, unknown>();
  const cache = makeCacheStore(store);
  // Fresh pricing cache to avoid pollution from other tests (module-level sharedPriceCache)
  const pricingCache = new MemoryPricingCache();

  const dispatcher = mockDispatcherWithAttempts([
    { endpoint: "https://rpc1.example", ok: true },
    { endpoint: "https://rpc2.example", ok: true },
  ]);

  let ethCallCount = 0;
  const rpc = {
    async blockNumber(): Promise<number> { return 20_000_000; },
    async getBalance(): Promise<bigint> { return 1_000_000_000_000_000_000n; },
    async getLogs(): Promise<any[]> { return []; },
    async call(): Promise<string> { ethCallCount++; return "0x"; },
    async ethCall(): Promise<string> { ethCallCount++; return "0x"; },
    async batch(): Promise<any[]> { return []; },
  };

  const result = await getEvmWalletsAssets([WALLET_A], "base", {
    cache,
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources: makeNativeSources(3000),
    sharedPriceCache: pricingCache,
    tokenDiscovery: { async discoverTokensForWallet(): Promise<DiscoveredToken[]> { return []; } },
    fxRate: 1,
  });

  assert.equal(result.wallets.length, 1);
  const wallet = result.wallets[0]!;
  assert.equal(wallet.assets.native.balance, 1);
  assert.equal(wallet.assets.native.valueEur, 3000);
  assert.equal(wallet.assets.tokens.length, 0);
  assert.ok(!wallet.assets.errors.some((e: string) => e.includes("[DEGRADED]")), "should not be degraded");
  assert.equal(ethCallCount, 0, "should not call ethCall for empty token list");
});

test("getEvmWalletsAssets: batch EVM respects DISABLE_NATIVE_BALANCE", async () => {
  const store = new Map<string, unknown>();
  const cache = makeCacheStore(store);
  const dispatcher = mockDispatcherWithAttempts([
    { endpoint: "https://rpc1.example", ok: true },
    { endpoint: "https://rpc2.example", ok: true },
  ]);

  let nativeCalls = 0;
  const rpc = {
    async blockNumber(): Promise<number> { return 20_000_000; },
    async getBalance(): Promise<bigint> { nativeCalls++; return 424242424242424242424242424242n; },
    async getLogs(): Promise<any[]> { return []; },
    async call(): Promise<string> { return "0x"; },
    async ethCall(): Promise<string> { return "0x"; },
    async batch(): Promise<any[]> { return []; },
  };

  const result = await getEvmWalletsAssets([WALLET_A], "TEMPO", {
    cache,
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources: makeNativeSources(null),
    sharedPriceCache: new MemoryPricingCache(),
    tokenDiscovery: { async discoverTokensForWallet(): Promise<DiscoveredToken[]> { return []; } },
    fxRate: 1,
  });

  const wallet = result.wallets[0]!;
  assert.equal(nativeCalls, 0, "native balance RPC must not run when disabled by chain flag");
  assert.equal(wallet.assets.native.balance, 0);
  assert.equal(wallet.assets.tokens.length, 0);
  assert.ok(!wallet.assets.errors.some((error) => error.includes("balance unavailable")));
});

test("getEvmWalletAssets: disabled native balance is not reported as unavailable", async () => {
  let nativeCalls = 0;
  const dispatcher = mockDispatcherWithAttempts([
    { endpoint: "https://rpc1.example", ok: true },
    { endpoint: "https://rpc2.example", ok: true },
  ]);
  const rpc = {
    async getBalance(): Promise<bigint> { nativeCalls++; return 1n; },
    async call(): Promise<string> { return "0x"; },
    async ethCall(): Promise<string> { return "0x"; },
  };

  const result = await getEvmWalletAssets(OWNER, "TEMPO", {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources: makeNativeSources(null),
    sharedPriceCache: new MemoryPricingCache(),
    tokenDiscovery: { async discoverTokensForWallet(): Promise<DiscoveredToken[]> { return []; } },
    fxRate: 1,
  });

  assert.equal(nativeCalls, 0, "native balance RPC must not run when disabled by chain flag");
  assert.ok(!result.errors.some((error) => error.includes("balance unavailable")));
});

test("getEvmWalletsAssets: unavailable native balance is explicit when all RPCs fail", async () => {
  const dispatcher = mockDispatcherWithAttempts([
    { endpoint: "https://rpc1.example", ok: false, error: "connection-refused" },
    { endpoint: "https://rpc2.example", ok: false, error: "timeout" },
  ]);
  const rpc = {
    async blockNumber(): Promise<number> { throw new Error("unreachable"); },
    async getBalance(): Promise<bigint> { throw new Error("unreachable"); },
    async getLogs(): Promise<unknown[]> { return []; },
    async call(): Promise<string> { return "0x"; },
    async ethCall(): Promise<string> { return "0x"; },
    async batch(): Promise<unknown[]> { return []; },
  };

  const result = await getEvmWalletsAssets([WALLET_A], "base", {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources: makeNativeSources(3000),
    sharedPriceCache: new MemoryPricingCache(),
    tokenDiscovery: { async discoverTokensForWallet(): Promise<DiscoveredToken[]> { return []; } },
    fxRate: 1,
  });

  assert.ok(result.wallets[0]?.assets.errors.includes("[DEGRADED] native balance unavailable: no_votes"));
});

test("getEvmWalletsAssets: unexpected native read exception is reported as unavailable", async () => {
  let dispatcherRuns = 0;
  const dispatcher = {
    async run<T>(
      _endpoints: ReadonlyArray<string>,
      call: (endpoint: string, opts: RpcCallOptions) => Promise<T>,
    ) {
      dispatcherRuns++;
      if (dispatcherRuns === 2) throw new Error("dispatcher_crashed");
      const value = await call("https://rpc.example", {} as RpcCallOptions);
      return { consensus: true, value, votes: 1, total: 1, attempts: [] };
    },
  };
  const rpc = {
    async blockNumber(): Promise<number> { return 20_000_000; },
    async getBalance(): Promise<bigint> { return 0n; },
    async getLogs(): Promise<unknown[]> { return []; },
    async call(): Promise<string> { return "0x"; },
    async ethCall(): Promise<string> { return "0x"; },
    async batch(): Promise<unknown[]> { return []; },
  };

  const result = await getEvmWalletsAssets([WALLET_A], "B2", {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources: makeNativeSources(1),
    sharedPriceCache: new MemoryPricingCache(),
    tokenDiscovery: { async discoverTokensForWallet(): Promise<DiscoveredToken[]> { return []; } },
    fxRate: 1,
  });

  assert.ok(result.wallets[0]?.assets.errors.includes("[DEGRADED] native balance unavailable: error"));
});

test("getEvmWalletAssets (single): bal_cache v2 ÔÇö cross-read from batch written cache", async () => {
  const CONTRACT = "0x1111111111111111111111111111111111111111";
  const NATIVE_WEI = 500_000_000_000_000_000n;  // 0.5 ETH (18 decimals)

  const discovery: TokenDiscovery = {
    async discoverTokensForWallet(): Promise<DiscoveredToken[]> {
      return []; // bal_cache v2 provides all data ÔÇö no new tokens needed
    },
  };

  // Simulate batch-written bal_cache in the format the single-wallet path expects:
  // nativeBalance = wei string, tokens[].balance = formatted number string.
  // The single path reads nativeBalance as BigInt and formats with chain's NATIVE_DECIMALS.
  const store = new Map<string, unknown>([[
    `bal_cache:base:${OWNER}`,
    {
      nativeBalance: NATIVE_WEI.toString(),
      nativePriceEur: null,
      tokens: [
        { contract: CONTRACT, balance: "1", decimals: 6, symbol: "TST", name: "Test", priceEur: null },
      ],
      block: 20_000_000,
      ts: Date.now() - 30_000,
    },
  ]]);
  const cache = makeCacheStore(store);

  const dispatcher = mockDispatcherWithAttempts([
    { endpoint: "https://rpc1.example", ok: true },
    { endpoint: "https://rpc2.example", ok: true },
  ]);
  const rpc = {
    async getBalance(): Promise<bigint> { return 0n; },
    async call(): Promise<string> { return "0x"; },
    async ethCall(): Promise<string> { return "0x"; },
  };

  const result = await getEvmWalletAssets(OWNER, "base", {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources: makeNativeSources(3000),
    tokenDiscovery: discovery,
    cache,
    fxRate: 1,
  });

  // bal_cache v2 should provide native balance from nativeBalance string (wei) + chain NATIVE_DECIMALS
  assert.equal(result.native.balance, 0.5, "0.5 ETH from cached nativeBalance");
  // Token should have 1.0 balance (formatted string "1" from cache)
  assert.equal(result.tokens.length, 1);
  assert.equal(result.tokens[0]?.balance, 1);
  // bal_cache shortcut activated (native RPC runs in parallel ÔÇö unavoidable)
  assert.ok(result.errors.some((e: string) => e.includes("[BAL_CACHE]")), "should have BAL_CACHE marker");
});

test("getEvmWalletAssets: forceRefresh bypasses the balance cache", async () => {
  const store = new Map<string, unknown>([[
    `bal_cache:base:${OWNER}`,
    {
      nativeBalance: "500000000000000000",
      nativePriceEur: 1,
      tokens: [],
      block: 20_000_000,
      ts: Date.now() - 30_000,
    },
  ]]);
  const dispatcher = mockDispatcherWithAttempts([
    { endpoint: "https://rpc1.example", ok: true },
    { endpoint: "https://rpc2.example", ok: true },
  ]);
  const rpc = {
    async getBalance(): Promise<bigint> { return 1_000_000_000_000_000_000n; },
    async call(): Promise<string> { return "0x"; },
    async ethCall(): Promise<string> { return "0x"; },
  };

  const result = await getEvmWalletAssets(OWNER, "base", {
    cache: makeCacheStore(store),
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources: makeNativeSources(1),
    sharedPriceCache: new MemoryPricingCache(),
    tokenDiscovery: { async discoverTokensForWallet(): Promise<DiscoveredToken[]> { return []; } },
    forceRefresh: true,
    fxRate: 1,
  });

  assert.equal(result.native.balance, 1);
  assert.ok(!result.errors.some((error) => error.includes("[BAL_CACHE]")));
});

test("getEvmWalletsAssets: forceRefresh bypasses the balance cache", async () => {
  const store = new Map<string, unknown>([[
    `bal_cache:base:${WALLET_A}`,
    {
      nativeBalance: "500000000000000000",
      nativePriceEur: 1,
      tokens: [],
      block: 20_000_000,
      ts: Date.now() - 30_000,
    },
  ]]);
  const dispatcher = mockDispatcherWithAttempts([
    { endpoint: "https://rpc1.example", ok: true },
    { endpoint: "https://rpc2.example", ok: true },
  ]);
  const rpc = {
    async blockNumber(): Promise<number> { return 20_000_000; },
    async getBalance(): Promise<bigint> { return 1_000_000_000_000_000_000n; },
    async getLogs(): Promise<unknown[]> { return []; },
    async call(): Promise<string> { return "0x"; },
    async ethCall(): Promise<string> { return "0x"; },
    async batch(): Promise<unknown[]> { return []; },
  };

  const result = await getEvmWalletsAssets([WALLET_A], "base", {
    cache: makeCacheStore(store),
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources: makeNativeSources(1),
    sharedPriceCache: new MemoryPricingCache(),
    tokenDiscovery: { async discoverTokensForWallet(): Promise<DiscoveredToken[]> { return []; } },
    forceRefresh: true,
    fxRate: 1,
  });

  assert.equal(result.wallets[0]?.assets.native.balance, 1);
  assert.ok(!result.wallets[0]?.assets.errors.some((error) => error.includes("[BAL_CACHE]")));
});

test("getEvmWalletAssets: a failed forceRefresh invalidates the balance cache", async () => {
  const balanceCacheKey = `bal_cache:base:${OWNER}`;
  const store = new Map<string, unknown>([[balanceCacheKey, {
    nativeBalance: "0",
    nativePriceEur: 1,
    tokens: [],
    block: 20_000_000,
    ts: Date.now() - 30_000,
  }]]);
  let balanceCacheDeleted = false;
  let discoverySawDeletion = false;
  const cache = makeCacheStore(store);
  const originalDelete = cache.delete;
  cache.delete = async (key: string): Promise<void> => {
    if (key === balanceCacheKey) balanceCacheDeleted = true;
    await originalDelete(key);
  };
  const dispatcher = mockDispatcherWithAttempts([
    { endpoint: "https://rpc1.example", ok: false, error: "timeout" },
    { endpoint: "https://rpc2.example", ok: false, error: "HTTP 502" },
  ]);
  const rpc = {
    async getBalance(): Promise<bigint> { throw new Error("unreachable"); },
    async call(): Promise<string> { return "0x"; },
    async ethCall(): Promise<string> { return "0x"; },
  };

  const result = await getEvmWalletAssets(OWNER, "base", {
    cache,
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources: makeNativeSources(1),
    sharedPriceCache: new MemoryPricingCache(),
    tokenDiscovery: { async discoverTokensForWallet(): Promise<DiscoveredToken[]> { discoverySawDeletion = balanceCacheDeleted; return []; } },
    forceRefresh: true,
    fxRate: 1,
  });

  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(result.errors.some((error) => error.includes("balance unavailable")));
  assert.equal(discoverySawDeletion, true, "forceRefresh must invalidate bal_cache before discovery starts");
  assert.equal(store.has(balanceCacheKey), false);
});

test("getEvmWalletsAssets: a failed forceRefresh invalidates the balance cache", async () => {
  const balanceCacheKey = `bal_cache:base:${WALLET_A}`;
  const store = new Map<string, unknown>([[balanceCacheKey, {
    nativeBalance: "0",
    nativePriceEur: 1,
    tokens: [],
    block: 20_000_000,
    ts: Date.now() - 30_000,
  }]]);
  let balanceCacheDeleted = false;
  let discoverySawDeletion = false;
  const cache = makeCacheStore(store);
  const originalDelete = cache.delete;
  cache.delete = async (key: string): Promise<void> => {
    if (key === balanceCacheKey) balanceCacheDeleted = true;
    await originalDelete(key);
  };
  const dispatcher = mockDispatcherWithAttempts([
    { endpoint: "https://rpc1.example", ok: false, error: "timeout" },
    { endpoint: "https://rpc2.example", ok: false, error: "HTTP 502" },
  ]);
  const rpc = {
    async blockNumber(): Promise<number> { throw new Error("unreachable"); },
    async getBalance(): Promise<bigint> { throw new Error("unreachable"); },
    async getLogs(): Promise<unknown[]> { return []; },
    async call(): Promise<string> { return "0x"; },
    async ethCall(): Promise<string> { return "0x"; },
    async batch(): Promise<unknown[]> { return []; },
  };

  const result = await getEvmWalletsAssets([WALLET_A], "base", {
    cache,
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources: makeNativeSources(1),
    sharedPriceCache: new MemoryPricingCache(),
    tokenDiscovery: { async discoverTokensForWallet(): Promise<DiscoveredToken[]> { discoverySawDeletion = balanceCacheDeleted; return []; } },
    forceRefresh: true,
    fxRate: 1,
  });

  assert.ok(result.wallets[0]?.assets.errors.some((error) => error.includes("balance unavailable")));
  assert.equal(discoverySawDeletion, true, "forceRefresh must invalidate bal_cache before batch discovery starts");
  assert.equal(store.has(balanceCacheKey), false);
});

test("getEvmWalletAssets: forceRefresh surfaces balance cache invalidation failures", async () => {
  const cache = makeCacheStore(new Map<string, unknown>());
  cache.delete = async (): Promise<void> => { throw new Error("cache delete unavailable"); };

  await assert.rejects(
    getEvmWalletAssets(OWNER, "base", {
      cache,
      dispatcher: mockDispatcherWithAttempts([{ endpoint: "https://rpc.example", ok: true }]) as never,
      rpc: { async getBalance(): Promise<bigint> { return 1n; } } as never,
      sources: makeNativeSources(1),
      sharedPriceCache: new MemoryPricingCache(),
      tokenDiscovery: { async discoverTokensForWallet(): Promise<DiscoveredToken[]> { return []; } },
      forceRefresh: true,
      fxRate: 1,
    }),
    /cache delete unavailable/,
  );
});

test("getEvmWalletsAssets: forceRefresh surfaces balance cache invalidation failures", async () => {
  const cache = makeCacheStore(new Map<string, unknown>());
  cache.delete = async (): Promise<void> => { throw new Error("cache delete unavailable"); };

  await assert.rejects(
    getEvmWalletsAssets([WALLET_A], "base", {
      cache,
      dispatcher: mockDispatcherWithAttempts([{ endpoint: "https://rpc.example", ok: true }]) as never,
      rpc: { async blockNumber(): Promise<number> { return 20_000_000; } } as never,
      sources: makeNativeSources(1),
      sharedPriceCache: new MemoryPricingCache(),
      tokenDiscovery: { async discoverTokensForWallet(): Promise<DiscoveredToken[]> { return []; } },
      forceRefresh: true,
      fxRate: 1,
    }),
    /cache delete unavailable/,
  );
});

test("getEvmWalletsAssets: batch path resolves a logoUrl for tokens discovered without one", async () => {
  // Regression: the batch engine (multi-wallet scan, used by the wallet results
  // table) passed token.logoUrl straight through without resolving a fallback,
  // unlike the single-wallet path. Tokens discovered via log scanning (no logoUrl)
  // reached the frontend with logoUrl=undefined ÔåÆ blank colored circle even for
  // well-known tokens. The batch path must resolve a fallback logo like the
  // single-wallet path does.
  const USDC_BASE = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"; // real USDC on Base (TrustWallet-indexed)
  const store = new Map<string, unknown>();
  const cache = makeCacheStore(store);

  const dispatcher = mockDispatcherWithAttempts([
    { endpoint: "https://rpc.example", ok: true },
  ]);
  const rpc = {
    async blockNumber(): Promise<number> { return 20_000_000; },
    async getBalance(): Promise<bigint> { return 0n; },
    async getLogs(): Promise<any[]> { return []; },
    async call(): Promise<string> { return "0x"; },
    async ethCall(_endpoint: string, to: string): Promise<string> {
      if (to.toLowerCase() === USDC_BASE.toLowerCase()) {
        return "0x" + 1_000_000_000_000_000_000n.toString(16).padStart(64, "0");
      }
      return "0x";
    },
    async batch(): Promise<any[]> { return []; },
  };

  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => 1, getNativePriceUsd: async () => null },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };

  // Discovery returns a token WITHOUT a logoUrl (simulates log-scan discovery).
  const discovery: TokenDiscovery = {
    async discoverTokensForWallet(): Promise<DiscoveredToken[]> {
      return [{ contract: USDC_BASE, symbol: "USDC", name: "USD Coin", decimals: 18 }];
    },
  };

  const result = await getEvmWalletsAssets([WALLET_A], "base", {
    cache,
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    tokenDiscovery: discovery,
    sources,
    sharedPriceCache: new MemoryPricingCache(),
    fxRate: 1,
  });

  const wallet = result.wallets[0]!;
  const token = wallet.assets.tokens.find((t) => t.contract.toLowerCase() === USDC_BASE.toLowerCase());
  assert.ok(token, "USDC token should be in results");
  assert.ok(
    token!.logoUrl && token!.logoUrl.length > 0,
    `batch path must resolve a fallback logoUrl, got: ${JSON.stringify(token!.logoUrl)}`,
  );
});

test("registry tokens do not use broken spothq SVG logos for major assets", async () => {
  // Regression: registry LOGO() pointed at spothq cryptocurrency-icons SVGs which
  // render naturalWidth=0 in browsers for USDC/USDT/WETH/WBTC/ARB ÔåÆ blank circle.
  // Registry entries for major tokens must either omit logoUrl (so the resolver
  // falls back to CMC/TrustWallet) or use a non-spothq URL.
  const { TOKEN_REGISTRY } = await import("../tokens/registry.js");
  const offenders: string[] = [];
  for (const [chain, tokens] of Object.entries(TOKEN_REGISTRY)) {
    for (const t of tokens) {
      if (t.logoUrl && t.logoUrl.includes("spothq/cryptocurrency-icons")) {
        offenders.push(`${chain}:${t.symbol}`);
      }
    }
  }
  assert.deepEqual(offenders, [], `registry tokens still using broken spothq SVG logos: ${offenders.join(", ")}`);
});

test("getEvmWalletsAssets: an added token of another chain takes no part in the grouped read", async () => {
  const targets: string[] = [];
  const word = "0x" + 0n.toString(16).padStart(64, "0");
  const rpc = {
    async blockNumber() { return 20_000_000; },
    async getBalance() { return 1n; },
    async call() { return word; },
    async ethCall(_endpoint: string, to: string) { targets.push(to); return word; },
    async batch() { return []; },
  };
  await getEvmWalletsAssets([WALLET_A], "base", {
    dispatcher: mockDispatcherWithAttempts([{ endpoint: "https://rpc.example", ok: true }]) as never,
    rpc: rpc as never,
    tokenDiscovery: { async discoverTokensForWallet() { return []; } },
    sources: { defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null }, dexscreener: { getTokenPriceUsd: async () => null }, geckoterminal: { getTokenPriceUsd: async () => null }, coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null }, jupiter: { getTokenPriceUsd: async () => null }, onchainV3: { getTokenPriceUsd: async () => null } },
    sharedPriceCache: new MemoryPricingCache(),
    fxRate: 1,
    customTokens: ["JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", "0x1234"],
  });
  assert.deepEqual(targets.filter((to) => !/^0x[0-9a-f]{40}$/i.test(to)), []);
});
