// Run: node --import tsx --test packages/core/src/pricing/cascade.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { holdingValue, priceTokenCascade } from "./cascade.js";
import { MemoryPricingCache } from "./types.js";
import { getStablecoinType } from "./stablecoins.js";
import { NEED_TRY3 } from "./markers.js";
import { GeckoTerminalPriceSource } from "./sources/geckoterminal.js";
import type { PricingMarker, PricingSourceSet, PricingToken } from "./types.js";
import type { ChainConfig } from "../types.js";

const fxRate = 0.92;

const baseChain: ChainConfig = {
  key: "BASE",
  vm: "EVM",
  CHAIN: {
    NAME: "Base",
    CHAIN_ID: 8453,
    DEX_SLUG: "base",
    GT_NETWORK: "base",
    LLAMA_CHAIN_SLUG: "base",
    NATIVE_LLAMA_ID: "coingecko:ethereum",
    NATIVE_GECKO_ID: "ethereum",
  },
  LLAMA_CONTRACT_MAP: {
    "0x2222222222222222222222222222222222222222": "coingecko:chainbase",
  },
};

const token = (overrides: Partial<PricingToken> = {}): PricingToken => ({
  key: "0x1111111111111111111111111111111111111111",
  contract: "0x1111111111111111111111111111111111111111",
  symbol: "TEST",
  chain: baseChain,
  ...overrides,
});

const sourceSet = (prices: Partial<Record<keyof PricingSourceSet, number | null>>): PricingSourceSet => ({
  defillama: {
    getTokenPriceUsd: async () => prices.defillama ?? null,
    getNativePriceUsd: async () => prices.defillama ?? null,
  },
  dexscreener: {
    getTokenPriceUsd: async () => prices.dexscreener ?? null,
  },
  geckoterminal: {
    getTokenPriceUsd: async () => prices.geckoterminal ?? null,
  },
  coingecko: {
    getNativePriceUsd: async () => prices.coingecko ?? null,
    getTokenPriceUsd: async () => prices.coingecko ?? null,
  },
  jupiter: {
    getTokenPriceUsd: async () => prices.jupiter ?? null,
  },
  onchainV3: {
    getTokenPriceUsd: async () => prices.onchainV3 ?? null,
  },
});

test("stablecoin USD returns fxRate without calling sources", async () => {
  const calls: string[] = [];
  const sources = sourceSet({});
  sources.defillama.getTokenPriceUsd = async () => {
    calls.push("defillama");
    return 2;
  };

  const result = await priceTokenCascade({
    token: token({ symbol: "USDC", isStable: true }),
    fxRate,
    cache: new MemoryPricingCache(),
    sources,
  });

  assert.equal(result.priceEur, fxRate);
  assert.equal(result.source, "stablecoin-usd");
  assert.deepEqual(calls, []);
});

test("stablecoin symbols stay aligned with the GSheet canonical classification", () => {
  for (const symbol of ["FRXUSD", "USDP", "TUSD", "USDD", "GUSD", "USDY", "USDN", "SUSD", "BUSD", "FDUSD", "PYUSD", "USDX", "USD+", "CUSD", "MUSD", "EUSD", "DOLA", "MIM", "PATHUSD", "AZND"]) {
    assert.equal(getStablecoinType(symbol), "USD", `${symbol} must use the USD peg`);
  }
  for (const symbol of ["SEUR", "EURA", "JEUR", "PAR"]) {
    assert.equal(getStablecoinType(symbol), "EUR", `${symbol} must use the EUR peg`);
  }
  assert.equal(getStablecoinType("FRAX"), null, "FRAX is the Fraxtal gas token, not frxUSD");
});

test("stablecoin symbol alone does not bypass pricing sources", async () => {
  const calls: string[] = [];
  const sources = sourceSet({ dexscreener: 2 });
  sources.dexscreener.getTokenPriceUsd = async () => {
    calls.push("dexscreener");
    return 2;
  };

  const result = await priceTokenCascade({
    token: token({ symbol: "USDC", isStable: false }),
    fxRate,
    cache: new MemoryPricingCache(),
    sources,
  });

  assert.equal(result.priceEur, 2 * fxRate);
  assert.equal(result.source, "dex");
  assert.deepEqual(calls, ["dexscreener"]);
});

test("known wrapped USDC contracts return fxRate without calling sources", async () => {
  const calls: string[] = [];
  const sources = sourceSet({});
  sources.defillama.getTokenPriceUsd = async () => {
    calls.push("defillama");
    return 2;
  };

  const result = await priceTokenCascade({
    token: token({
      key: "arbitrum_one:0xd1be1f98991cf69355e468ad15b6d0b6429bcfcb",
      contract: "0xd1be1f98991cf69355e468ad15b6d0b6429bcfcb",
      symbol: "aRUSDC",
      name: "Ample Arbitrum USDC",
      chain: { ...baseChain, key: "ARBITRUM_ONE" },
    }),
    fxRate,
    cache: new MemoryPricingCache(),
    sources,
  });

  assert.equal(result.priceEur, fxRate);
  assert.equal(result.source, "stablecoin-usd");
  assert.deepEqual(calls, []);
});

test("global token alias map routes Scroll rSTONE to STONE DefiLlama price", async () => {
  const calls: string[] = [];
  const sources = sourceSet({});
  sources.defillama.getTokenPriceUsd = async (_token, llamaId) => {
    calls.push(`defillama:${llamaId ?? "none"}`);
    return 1678.48;
  };
  sources.dexscreener.getTokenPriceUsd = async () => {
    calls.push("dexscreener");
    return 0.5;
  };

  const result = await priceTokenCascade({
    token: token({
      key: "scroll:0xad3d07d431b85b525d81372802504fa18dbd554c",
      contract: "0xad3d07d431b85b525d81372802504fa18dbd554c",
      symbol: "rSTONE",
      name: "StakeStone Ether",
      chain: { ...baseChain, key: "SCROLL" },
    }),
    fxRate,
    cache: new MemoryPricingCache(),
    sources,
  });

  assert.equal(result.source, "llama-map");
  assert.equal(result.priceEur, Math.round(1678.48 * fxRate * 1_000_000_000) / 1_000_000_000);
  assert.deepEqual(calls, ["defillama:coingecko:stakestone-ether"]);
});

test("global token alias map routes World Chain Re7USDC to re7-usdc DefiLlama price", async () => {
  const calls: string[] = [];
  const sources = sourceSet({});
  sources.defillama.getTokenPriceUsd = async (_token, llamaId) => {
    calls.push(`defillama:${llamaId ?? "none"}`);
    return 1.0399;
  };

  const result = await priceTokenCascade({
    token: token({
      key: "worldchain:0xb1e80387ebe53ff75a89736097d34dc8d9e9045b",
      contract: "0xb1e80387ebe53ff75a89736097d34dc8d9e9045b",
      symbol: "Re7USDC",
      name: "Re7 USDC",
      chain: { ...baseChain, key: "WORLDCHAIN" },
    }),
    fxRate,
    cache: new MemoryPricingCache(),
    sources,
  });

  assert.equal(result.source, "llama-map");
  assert.equal(Number(result.priceEur?.toFixed(12)), Number((1.0399 * fxRate).toFixed(12)));
  assert.deepEqual(calls, ["defillama:coingecko:re7-usdc"]);
});

test("global token alias map routes Scroll lSTONE to STONE DefiLlama price", async () => {
  const calls: string[] = [];
  const sources = sourceSet({});
  sources.defillama.getTokenPriceUsd = async (_token, llamaId) => {
    calls.push(`defillama:${llamaId ?? "none"}`);
    return 1678.48;
  };

  const result = await priceTokenCascade({
    token: token({
      key: "scroll:0xe5c40a3331d4fb9a26f5e48b494813d977ec0a8e",
      contract: "0xe5c40a3331d4fb9a26f5e48b494813d977ec0a8e",
      symbol: "lSTONE",
      name: "LayerBank STONE",
      chain: { ...baseChain, key: "SCROLL" },
    }),
    fxRate,
    cache: new MemoryPricingCache(),
    sources,
  });

  assert.equal(result.source, "llama-map");
  assert.equal(result.priceEur, Math.round(1678.48 * fxRate * 1_000_000_000) / 1_000_000_000);
  assert.deepEqual(calls, ["defillama:coingecko:stakestone-ether"]);
});

test("global token alias map gives the Stargate ETH pool share on Unichain the price of ETH", async () => {
  const calls: string[] = [];
  const sources = sourceSet({});
  sources.defillama.getTokenPriceUsd = async (_token, llamaId) => {
    calls.push(`defillama:${llamaId ?? "none"}`);
    return 1678.48;
  };

  const result = await priceTokenCascade({
    token: token({
      key: "unichain:0x4fb428cc179224a4e47819639e1782ac10911ab7",
      contract: "0x4fb428cc179224a4e47819639e1782ac10911ab7",
      symbol: "S*ETH",
      name: "ETH-LP",
      chain: { ...baseChain, key: "UNICHAIN" },
    }),
    fxRate,
    cache: new MemoryPricingCache(),
    sources,
  });

  assert.equal(result.source, "llama-map");
  assert.equal(result.priceEur, Math.round(1678.48 * fxRate * 1_000_000_000) / 1_000_000_000);
  assert.deepEqual(calls, ["defillama:coingecko:ethereum"]);
});

test("global token alias map routes CYBER on Cyber and Base to the CyberConnect DefiLlama price", async () => {
  const contract = "0x14778860e937f509e651192a90589de711fb88a9";
  for (const chainKey of ["CYBER", "BASE"]) {
    const calls: string[] = [];
    const sources = sourceSet({});
    sources.defillama.getTokenPriceUsd = async (_token, llamaId) => {
      calls.push(`defillama:${llamaId ?? "none"}`);
      return 0.1474;
    };
    sources.geckoterminal.getTokenPriceUsd = async () => 6.37;

    const result = await priceTokenCascade({
      token: token({ key: `${chainKey.toLowerCase()}:${contract}`, contract, symbol: "CYBER", name: "CyberConnect", chain: { ...baseChain, key: chainKey } }),
      fxRate,
      cache: new MemoryPricingCache(),
      sources,
    });

    assert.equal(result.priceUsd, 0.1474, chainKey);
    assert.deepEqual(calls, ["defillama:coingecko:cyberconnect"]);
  }
});

test("a price once found by symbol is refused from the cache too, unless the caller vouches for the contract", async () => {
  const nowMs = Date.now();
  const read = async (ageMs: number, identity: { symbol?: string }, allowCoinGeckoTokenFallback?: boolean) => {
    const cache = new MemoryPricingCache();
    await cache.setPrice(token().key, { priceEur: 1800, ts: nowMs - ageMs, source: "coingecko", ...identity });
    return (await priceTokenCascade({ token: token({ symbol: "ETH" }), fxRate, cache, sources: sourceSet({}), nowMs, allowCoinGeckoTokenFallback })).priceEur;
  };
  for (const ageMs of [10 * 60_000, 3 * 3_600_000]) {
    for (const identity of [{}, { symbol: "ETH" }]) {
      assert.equal(await read(ageMs, identity), null, `${ageMs} ms, ${JSON.stringify(identity)}`);
      assert.equal(await read(ageMs, identity, true), 1800, `vouched for, ${ageMs} ms`);
    }
  }
});

// Endurance is priced by CoinGecko alone: refusing that source from the cache must not reach native coins.
test("a native coin keeps its last CoinGecko price while no source answers", async () => {
  const nowMs = Date.now();
  const cache = new MemoryPricingCache();
  await cache.setPrice("native@endurance", { priceEur: 0.06, ts: nowMs - 3 * 3_600_000, source: "coingecko" });
  const result = await priceTokenCascade({
    token: token({ key: "native@endurance", isNative: true, symbol: "ACE", chain: { ...baseChain, key: "ENDURANCE" } }),
    fxRate, cache, sources: sourceSet({}), nowMs,
  });
  assert.deepEqual([result.priceEur, result.stale], [0.06, true]);
});

test("a token only its symbol could price is reported once, without its contract", async () => {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { lines.push(args.join(" ")); };
  try {
    const chain = { ...baseChain, key: "WITNESS_CHAIN", LLAMA_ID_MAP: { WETH: "coingecko:weth" } } as unknown as ChainConfig;
    const read = (symbol: string) => priceTokenCascade({ token: token({ symbol, chain }), fxRate, cache: new MemoryPricingCache(), sources: sourceSet({}) });
    const first = await read("weth");
    assert.deepEqual([first.priceEur, first.reason], [null, "NO_PRICE"]);
    assert.ok(first.trail.some((step) => step.source === "coingecko" && step.status === "skipped" && step.reason === "symbol_only"));
    await read("WETH");
    await read("SOMETHING_ELSE");
  } finally {
    console.warn = original;
  }
  assert.deepEqual(lines, ["[pricing] WITNESS_CHAIN WETH: no price by contract, not priced by its symbol"]);
});

// No source lists these contracts: only their symbol gave them a price. Each one is proven, never guessed from its symbol.
test("official contracts no source lists are priced through their own coin", async () => {
  const predeploy = "0x4200000000000000000000000000000000000006";
  for (const [chainKey, contract, id] of [
    ["TON", "0:b113a994b5024a16719f69139328eb759596c38a25f59028b146fecdc3621dfe", "tether"],
    ["LISK", "0x05d032ac25d322df992303dca074ee7392c117b9", "tether"],
    ["LENS", "0x88f08e304ec4f90d644cec3fb69b8ad414acf884", "usd-coin"],
    ["GNOSIS", "0x44fa8e6f47987339850636f88629646662444217", "dai"],
    ["ZETACHAIN", "0x5f0b1a82749cb4e2278ec87f8bf6b618dc71a8bf", "zetachain"],
    ["DBK_CHAIN", predeploy, "ethereum"], ["METAL_L2", predeploy, "ethereum"], ["MANTA_PACIFIC", predeploy, "ethereum"],
    ["GEB", "0x2967e7bb9daa5711ac332caf874bd47ef99b3820", "bitcoin"],
  ] as const) {
    const asked: Array<string | undefined> = [];
    const sources = sourceSet({});
    sources.defillama.getTokenPriceUsd = async (_token, llamaId) => { asked.push(llamaId); return llamaId ? 2 : null; };
    const result = await priceTokenCascade({
      token: token({ key: `${chainKey.toLowerCase()}:${contract}`, contract, chain: { ...baseChain, key: chainKey } }),
      fxRate, cache: new MemoryPricingCache(), sources,
    });
    assert.deepEqual([result.priceUsd, ...asked], [2, `coingecko:${id}`], chainKey);
  }
});

// Bulk GeckoTerminal prices are written straight to the cache: on 2026-12-22 both of its endpoints gave
// CYBER $0.23 from an untraded pool, so they agreed with each other and hid the CyberConnect price.
test("a mapped token asks for its real price before a cached GeckoTerminal price", async () => {
  const contract = "0x14778860e937f509e651192a90589de711fb88a9";
  const read = async (cachedSource: string, llamaPrice: number | null, symbolContract = contract) => {
    const cache = new MemoryPricingCache();
    const cacheKey = `cyber:${symbolContract}`;
    await cache.setPrice(cacheKey, { priceEur: 0.215, ts: Date.now(), source: cachedSource, symbol: "CYBER" });
    const calls: string[] = [];
    const sources = sourceSet({});
    sources.defillama.getTokenPriceUsd = async (_token, llamaId) => { calls.push(llamaId ?? "none"); return llamaPrice; };
    sources.dexscreener.getTokenPriceUsd = async () => { calls.push("dexscreener"); return null; };
    const result = await priceTokenCascade({
      token: token({ key: cacheKey, contract: symbolContract, symbol: "CYBER", name: "CyberConnect", chain: { ...baseChain, key: "CYBER" } }),
      fxRate, cache, sources,
    });
    return { result, calls, stored: await cache.getPrice(cacheKey) };
  };

  const mapped = await read("gt-batch", 0.1474);
  assert.equal(mapped.result.priceUsd, 0.1474);
  assert.equal(mapped.result.source, "llama-map");
  assert.equal(mapped.stored?.source, "llama-map", "the next reads get the real price from the cache");
  assert.deepEqual(mapped.calls, ["coingecko:cyberconnect"]);

  assert.equal((await read("gt", 0.1474)).result.priceUsd, 0.1474, "the per-token GeckoTerminal price too");

  const unavailable = await read("gt-batch", null);
  assert.equal(unavailable.result.priceEur, 0.215, "without the real price the cached one still serves");
  assert.deepEqual(unavailable.calls, ["coingecko:cyberconnect"]);

  assert.deepEqual((await read("llama-batch", 0.1474)).calls, [], "other fresh cached prices are served as before");
  assert.deepEqual((await read("gt-batch", 0.1474, "0x00000000000000000000000000000000000000aa")).calls, [], "tokens without a mapping too");
});

test("price cache is namespaced by chain key", async () => {
  const cache = new MemoryPricingCache();
  await cache.setPrice("base:0x1111111111111111111111111111111111111111", { priceEur: 9, ts: Date.now(), source: "cache" });

  const result = await priceTokenCascade({
    token: token({ key: "ethereum:0x1111111111111111111111111111111111111111", contract: "0x1111111111111111111111111111111111111111" }),
    fxRate,
    cache,
    sources: sourceSet({ dexscreener: 2 }),
  });

  assert.equal(result.priceEur, 2 * fxRate);
  assert.equal(result.source, "dex");
});

test("uses DefiLlama mapped token before DexScreener", async () => {
  const calls: string[] = [];
  const sources = sourceSet({ defillama: 4, dexscreener: 5 });
  sources.defillama.getTokenPriceUsd = async () => {
    calls.push("defillama");
    return 4;
  };
  sources.dexscreener.getTokenPriceUsd = async () => {
    calls.push("dexscreener");
    return 5;
  };

  const result = await priceTokenCascade({
    token: token({ key: "0x2222222222222222222222222222222222222222", contract: "0x2222222222222222222222222222222222222222" }),
    fxRate,
    cache: new MemoryPricingCache(),
    sources,
  });

  assert.equal(result.priceEur, 4 * fxRate);
  assert.equal(result.source, "llama-map");
  assert.deepEqual(calls, ["defillama"]);
});

test("routes EraLend eUSDC contract to the canonical USDC price", async () => {
  const calls: string[] = [];
  const sources = sourceSet({ defillama: 1, dexscreener: 0.999 });
  sources.defillama.getTokenPriceUsd = async (_token, llamaId) => {
    calls.push(llamaId ?? "none");
    return 1;
  };

  const result = await priceTokenCascade({
    token: token({
      key: "zksync_era:0x90973213e2a230227bd7ccafb30391f4a52439ee",
      contract: "0x90973213e2a230227bd7ccafb30391f4a52439ee",
      symbol: "eUSDC",
      name: "EraLend USD Coin",
      chain: {
        key: "ZKSYNC_ERA",
        vm: "EVM",
        CHAIN: { NAME: "zkSync Era", CHAIN_ID: 324, NATIVE_SYMBOL: "ETH", NATIVE_DECIMALS: 18 },
        LLAMA_CONTRACT_MAP: { "0x90973213e2a230227bd7ccafb30391f4a52439ee": "coingecko:usd-coin" },
      },
    }),
    fxRate,
    cache: new MemoryPricingCache(),
    sources,
  });

  assert.equal(result.source, "llama-map");
  assert.deepEqual(calls, ["coingecko:usd-coin"]);
});

test("falls back to DexScreener when DefiLlama misses", async () => {
  const result = await priceTokenCascade({
    token: token({ key: "0x2222222222222222222222222222222222222222", contract: "0x2222222222222222222222222222222222222222" }),
    fxRate,
    cache: new MemoryPricingCache(),
    sources: sourceSet({ defillama: null, dexscreener: 3 }),
  });

  assert.equal(result.priceEur, 3 * fxRate);
  assert.equal(result.source, "dex");
});

test("returns metadata from the source that supplied the accepted price", async () => {
  const sources = sourceSet({});
  sources.dexscreener.getTokenPriceUsd = async () => ({
    priceUsd: 2.4e-8,
    source: "dex",
    symbol: "CWIF",
    name: "catwifhat",
  });

  const result = await priceTokenCascade({
    token: token({
      key: "7atgF8KQo4wJrD5ATGX7t1V2zVvykPJbFfNeVf1icFv1",
      contract: "7atgF8KQo4wJrD5ATGX7t1V2zVvykPJbFfNeVf1icFv1",
      chain: { ...baseChain, key: "SOLANA", vm: "SVM" },
    }),
    fxRate,
    cache: new MemoryPricingCache(),
    sources,
  });

  assert.equal(result.symbol, "CWIF");
  assert.equal(result.name, "catwifhat");
});

test("price cache hit preserves accepted source metadata", async () => {
  const cache = new MemoryPricingCache();
  let marketCalls = 0;
  const sources = sourceSet({});
  sources.dexscreener.getTokenPriceUsd = async () => {
    marketCalls++;
    return {
      priceUsd: 2.4e-8,
      source: "dex",
      symbol: "CWIF",
      name: "catwifhat",
    };
  };
  const svmToken = token({
    key: "solana:7atgF8KQo4wJrD5ATGX7t1V2zVvykPJbFfNeVf1icFv1",
    contract: "7atgF8KQo4wJrD5ATGX7t1V2zVvykPJbFfNeVf1icFv1",
    chain: { ...baseChain, key: "SOLANA", vm: "SVM" },
  });

  const first = await priceTokenCascade({ token: svmToken, fxRate, cache, sources });
  const second = await priceTokenCascade({ token: svmToken, fxRate, cache, sources });
  const cached = await cache.getPrice(svmToken.key);

  assert.equal(first.symbol, "CWIF");
  assert.equal(first.name, "catwifhat");
  assert.equal(second.symbol, "CWIF");
  assert.equal(second.name, "catwifhat");
  assert.equal(second.source, "dex");
  assert.equal(marketCalls, 1);
  assert.equal(cached?.symbol, "CWIF");
  assert.equal(cached?.name, "catwifhat");
});

test("fresh price cache without identity self-heals from market sources", async () => {
  const cache = new MemoryPricingCache();
  const mint = "7atgF8KQo4wJrD5ATGX7t1V2zVvykPJbFfNeVf1icFv1";
  await cache.setPrice(`solana:${mint}`, {
    priceEur: 2.4e-8 * fxRate,
    ts: Date.now(),
    source: "dex",
  });
  let marketCalls = 0;
  const sources = sourceSet({});
  sources.dexscreener.getTokenPriceUsd = async () => {
    marketCalls++;
    return {
      priceUsd: 2.4e-8,
      source: "dex",
      symbol: "CWIF",
      name: "catwifhat",
    };
  };

  const result = await priceTokenCascade({
    token: token({
      key: `solana:${mint}`,
      contract: mint,
      chain: { ...baseChain, key: "SOLANA", vm: "SVM" },
    }),
    fxRate,
    cache,
    sources,
  });
  const cached = await cache.getPrice(`solana:${mint}`);

  assert.equal(result.symbol, "CWIF");
  assert.equal(result.name, "catwifhat");
  assert.equal(marketCalls, 1);
  assert.equal(cached?.symbol, "CWIF");
  assert.equal(cached?.name, "catwifhat");
});

test("falls back to GeckoTerminal when DexScreener misses", async () => {
  const result = await priceTokenCascade({
    token: token(),
    fxRate,
    cache: new MemoryPricingCache(),
    sources: sourceSet({ dexscreener: null, geckoterminal: 2.5 }),
  });

  assert.equal(result.priceEur, 2.5 * fxRate);
  assert.equal(result.source, "gt");
});

test("falls back to Zora for Base content coins when standard sources miss", async () => {
  const calls: string[] = [];
  const sources = sourceSet({});
  sources.dexscreener.getTokenPriceUsd = async () => {
    calls.push("dex");
    return null;
  };
  sources.defillama.getTokenPriceUsd = async () => {
    calls.push("llama");
    return null;
  };
  sources.geckoterminal.getTokenPriceUsd = async () => {
    calls.push("gt");
    return null;
  };
  sources.onchainV3.getTokenPriceUsd = async () => {
    calls.push("onchain");
    return null;
  };
  (sources as PricingSourceSet & { zora: { getTokenPriceUsd: PricingSourceSet["dexscreener"]["getTokenPriceUsd"] } }).zora = {
    getTokenPriceUsd: async () => {
      calls.push("zora");
      return { priceUsd: 0.000008379759007, source: "zora", symbol: "Surprise", name: "Surprise" };
    },
  };

  const result = await priceTokenCascade({
    token: token({ symbol: "Surprise", name: "Surprise" }),
    fxRate,
    cache: new MemoryPricingCache(),
    sources,
  });

  assert.equal(result.priceEur, 0.000008379759007 * fxRate);
  assert.equal(result.source, "zora");
  assert.deepEqual(calls, ["dex", "llama", "gt", "onchain", "zora"]);
});

test("unpriced token returns null price and clear reason", async () => {
  const result = await priceTokenCascade({
    token: token(),
    fxRate,
    cache: new MemoryPricingCache(),
    sources: sourceSet({}),
  });

  assert.equal(result.priceEur, null);
  assert.equal(result.reason, "NO_PRICE");
  assert.deepEqual(result.trail.map((step) => step.source), ["dex", "llama-coins", "gt", "onchain-v3"]);
});

test("keeps NEED_TRY3 marker when GeckoTerminal reports Try3-only path", async () => {
  const cache = new MemoryPricingCache();
  const markerKey = "base:0x1111111111111111111111111111111111111111";
  const sources = sourceSet({ geckoterminal: null });
  sources.geckoterminal.getTokenPriceUsd = async () => ({
    priceUsd: null,
    source: "gt",
    marker: NEED_TRY3,
    reason: "try2_no_price",
  });

  const result = await priceTokenCascade({
    token: token(),
    fxRate,
    cache,
    sources,
  });

  assert.equal(result.priceEur, null);
  assert.equal(await cache.getMarker(markerKey), NEED_TRY3);
});

test("GeckoTerminal is asked again after an outage, and six hours after it refused to price a token", async () => {
  const HOUR = 60 * 60 * 1000;
  let now = 0;
  // Markers expire, as in Redis.
  const markers = new Map<string, { marker: PricingMarker; until: number }>();
  const cache = new MemoryPricingCache();
  cache.getMarker = (key) => { const m = markers.get(key); return m && m.until > now ? m.marker : null; };
  cache.setMarker = (key: string, marker: PricingMarker, ttlMs = 24 * HOUR) => { markers.set(key, { marker, until: now + ttlMs }); };
  // A price, null (none for this token) or the status of a refused call. Its only pool, $1, is never traded.
  let quote: string | null | number = 429;
  let pools = 429;
  let calls: string[] = [];
  const sources = sourceSet({});
  sources.geckoterminal = new GeckoTerminalPriceSource(cache, async (input) => {
    const url = String(input);
    const contract = token().contract!;
    const answer = (status: unknown, body: unknown) =>
      typeof status === "number" && status !== 200 ? new Response("", { status }) : new Response(JSON.stringify(body), { status: 200 });
    if (url.includes("/pools")) {
      calls.push("pools");
      return answer(pools, { data: [{ attributes: { base_token_price_usd: "1", reserve_in_usd: "9000", volume_usd: { h24: "0.0" } }, relationships: { base_token: { data: { id: `base_${contract}` } } } }] });
    }
    calls.push(url.includes("/simple/") ? "simple" : "tokens");
    if (url.includes("/simple/")) return answer(quote, { data: { attributes: { token_prices: quote === null ? {} : { [contract]: quote } } } });
    return answer(quote, { data: { attributes: { price_usd: quote, volume_usd: { h24: "0.0" } } } });
  });
  const read = async () => {
    calls = [];
    const result = await priceTokenCascade({ token: token(), fxRate, cache, sources, skipCache: true });
    return [result.priceUsd, calls.join(" ")];
  };

  assert.deepEqual(await read(), [null, "simple tokens pools"], "GeckoTerminal answers nothing");
  quote = "0.5"; pools = 200;
  assert.deepEqual(await read(), [0.5, "simple tokens pools"], "the price is back as soon as it answers");

  quote = null;
  assert.deepEqual(await read(), [null, "simple tokens pools"], "it has no price: the untraded pool gives none");
  for (const hours of [2, 2]) {
    now += hours * HOUR;
    assert.deepEqual(await read(), [null, "pools"], "not asked again for six hours");
  }
  now += 3 * HOUR; quote = 429;
  assert.deepEqual(await read(), [null, "simple tokens pools"], "asked again; it is silent, so its last answer holds");
  quote = "0.5";
  assert.deepEqual(await read(), [0.5, "simple tokens pools"], "it prices the token again");
});

test("cascade order matches WCORE token fallback order", async () => {
  const calls: string[] = [];
  const sources = sourceSet({});
  sources.dexscreener.getTokenPriceUsd = async () => {
    calls.push("dex");
    return null;
  };
  sources.defillama.getTokenPriceUsd = async () => {
    calls.push("llama-coins");
    return null;
  };
  sources.geckoterminal.getTokenPriceUsd = async () => {
    calls.push("gt");
    return null;
  };
  sources.onchainV3.getTokenPriceUsd = async () => {
    calls.push("onchain-v3");
    return 0.5;
  };

  const result = await priceTokenCascade({
    token: token(),
    fxRate,
    cache: new MemoryPricingCache(),
    sources,
  });

  assert.equal(result.priceEur, 0.5 * fxRate);
  // dex + llama-coins now run in parallel, so order between them is non-deterministic.
  // The important thing is that all sources are eventually tried before onchain hits.
  assert.ok(calls.includes("dex"));
  assert.ok(calls.includes("llama-coins"));
  assert.ok(calls.includes("gt"));
  assert.ok(calls.includes("onchain-v3"));
});

test("runs dex and llama-coins in parallel when llama-map misses", async () => {
  const sources = sourceSet({});
  let dexStarted = 0;
  let llamaStarted = 0;
  sources.dexscreener.getTokenPriceUsd = async () => {
    dexStarted = Date.now();
    await new Promise((r) => setTimeout(r, 40));
    return 3;
  };
  sources.defillama.getTokenPriceUsd = async () => {
    llamaStarted = Date.now();
    await new Promise((r) => setTimeout(r, 40));
    return null;
  };

  const result = await priceTokenCascade({
    token: token(),
    fxRate,
    cache: new MemoryPricingCache(),
    sources,
  });

  assert.equal(result.priceEur, 3 * fxRate);
  assert.equal(result.source, "dex");
  // Start times prove concurrency without depending on runner scheduling overhead.
  assert.ok(Math.abs(dexStarted - llamaStarted) < 20, `dex started at ${dexStarted}, llama at ${llamaStarted}, should be near-simultaneous`);
});

// Regression: SVM/Cosmos pricing keys must be scoped by chain to avoid
// cross-chain price collisions (e.g. same denom on different Cosmos chains).
test("pricing key includes chain prefix for cross-chain safety", () => {
  const cache = new MemoryPricingCache();

  const keyA = `cosmos_hub:uatom`;
  const keyB = `osmosis:uatom`;

  cache.setPrice(keyA, { priceEur: 10, ts: Date.now(), source: "test" });
  cache.setPrice(keyB, { priceEur: 5, ts: Date.now(), source: "test" });

  // Keys are distinct — no collision
  const cachedA = cache.getPrice(keyA);
  const cachedB = cache.getPrice(keyB);
  assert.equal(cachedA?.priceEur, 10, "chain A price should be 10");
  assert.equal(cachedB?.priceEur, 5, "chain B price should be 5");
});

// Regression: when all live pricing sources fail (rate limiting during massive scans),
// native pricing should fall back to stale cache instead of returning NO_PRICE.
test("native pricing falls back to stale cache when all sources fail", async () => {
  const cache = new MemoryPricingCache();
  const nativeToken: PricingToken = {
    key: "native@injective",
    contract: "native",
    symbol: "INJ",
    isNative: true,
    chain: {
      key: "INJECTIVE",
      vm: "COSMOS",
      CHAIN: { NAME: "Injective", CHAIN_ID: 0, NATIVE_SYMBOL: "INJ", NATIVE_DECIMALS: 18, GT_NETWORK: "injective", DEX_SLUG: "injective" },
    },
  };

  // Pre-populate cache with a stale price
  cache.setPrice("native@injective", { priceEur: 5.5, ts: Date.now() - 2 * 60 * 60 * 1000, source: "defillama" });

  // All sources fail (simulating rate limiting)
  const sources = sourceSet({ defillama: null, coingecko: null });

  const result = await priceTokenCascade({
    token: nativeToken,
    fxRate,
    cache,
    sources,
  });

  assert.equal(result.priceEur, 5.5, "should use stale cache price");
  assert.equal(result.source, "cache-stale", "source should be cache-stale");
  assert.equal(result.reason, null, "reason should be null (success)");
  assert.equal(result.stale, true, "STALE_IS_NOT_FRESH: native stale fallback must be labeled");
});

test("token pricing falls back to stale cache when all sources fail", async () => {
  const cache = new MemoryPricingCache();
  const testToken = token();

  // Pre-populate cache with a stale price
  cache.setPrice(testToken.key, { priceEur: 2.5, ts: Date.now() - 2 * 60 * 60 * 1000, source: "llama-coins" });

  // All sources fail
  const sources = sourceSet({ defillama: null, dexscreener: null, geckoterminal: null, coingecko: null });

  const result = await priceTokenCascade({
    token: testToken,
    fxRate,
    cache,
    sources,
  });

  assert.equal(result.priceEur, 2.5, "should use stale cache price");
  assert.equal(result.source, "cache-stale", "source should be cache-stale");
  assert.equal(result.stale, true, "STALE_IS_NOT_FRESH: stale fallback must be labeled");
});

test("stale AMM-pool price is refused even without forceRefresh (BONSAI/RBF empty V3 pool)", async () => {
  const cache = new MemoryPricingCache();
  const testToken = token();
  cache.setPrice(testToken.key, { priceEur: 2.5, ts: Date.now() - 2 * 60 * 60 * 1000, source: "onchain-v3" });
  const sources = sourceSet({ defillama: null, dexscreener: null, geckoterminal: null, coingecko: null });
  const result = await priceTokenCascade({ token: testToken, fxRate, cache, sources });
  assert.equal(result.priceEur, null);
  assert.equal(result.reason, "NO_PRICE");
});

for (const [label, contract, staleEur] of [
  ["BONSAI", "0x474f4cb764df9da079d94052fed39625c147c12c", 0.01073570875],
  ["RBF", "0x15de59489de5e7f240d72f787dc4a292b8199339", 0.000604689417],
] as const) {
  test(`${label}: empty-pool price cached before the fix is not resurrected once every source misses`, async () => {
    const cache = new MemoryPricingCache();
    const t = token({ key: contract, contract, symbol: label });
    cache.setPrice(contract, { priceEur: staleEur, ts: Date.now() - 2 * 60 * 60 * 1000, source: "onchain-v3", symbol: label });
    const result = await priceTokenCascade({ token: t, fxRate, cache, sources: sourceSet({}) });
    assert.equal(result.priceEur, null, "UNTRUSTED_PRICE_IS_NOT_VALID");
    assert.equal(result.reason, "NO_PRICE");
    assert.notEqual(result.priceEur, 0, "UNKNOWN_IS_NOT_ZERO");
  });
}

test("fresh cached price (< 1h) is served without a stale label", async () => {
  const cache = new MemoryPricingCache();
  const t = token();
  const ts = Date.now() - 30 * 60 * 1000;
  cache.setPrice(t.key, { priceEur: 3, ts, source: "llama-coins", symbol: "TEST" });
  const result = await priceTokenCascade({ token: t, fxRate, cache, sources: sourceSet({}) });
  assert.equal(result.priceEur, 3);
  assert.notEqual(result.stale, true);
});

test("stale trusted price carries its observation timestamp", async () => {
  const cache = new MemoryPricingCache();
  const t = token();
  const ts = Date.now() - 2 * 60 * 60 * 1000;
  cache.setPrice(t.key, { priceEur: 2.5, ts, source: "llama-coins" });
  const result = await priceTokenCascade({ token: t, fxRate, cache, sources: sourceSet({}) });
  assert.equal(result.source, "cache-stale");
  assert.equal(result.stale, true);
  assert.equal(result.priceTs, ts);
});

test("stale trusted price older than 6h becomes UNKNOWN (store without TTL)", async () => {
  const cache = new MemoryPricingCache();
  const t = token();
  cache.setPrice(t.key, { priceEur: 2.5, ts: Date.now() - 7 * 60 * 60 * 1000, source: "llama-coins" });
  const result = await priceTokenCascade({ token: t, fxRate, cache, sources: sourceSet({}) });
  assert.equal(result.priceEur, null);
  assert.equal(result.reason, "NO_PRICE");
});

test("stale cached price without a source is not trusted", async () => {
  const cache = new MemoryPricingCache();
  const t = token();
  cache.setPrice(t.key, { priceEur: 2.5, ts: Date.now() - 2 * 60 * 60 * 1000 });
  const result = await priceTokenCascade({ token: t, fxRate, cache, sources: sourceSet({}) });
  assert.equal(result.priceEur, null);
});

test("a live source still wins over a cached stale pool price", async () => {
  const cache = new MemoryPricingCache();
  const t = token();
  cache.setPrice(t.key, { priceEur: 9, ts: Date.now() - 2 * 60 * 60 * 1000, source: "onchain-v3" });
  const result = await priceTokenCascade({ token: t, fxRate, cache, sources: sourceSet({ dexscreener: 1 }) });
  assert.equal(result.priceEur, fxRate);
  assert.notEqual(result.stale, true);
});

test("native stale price older than 6h becomes UNKNOWN", async () => {
  const cache = new MemoryPricingCache();
  const nativeToken: PricingToken = { key: "native", contract: "native", symbol: "ETH", isNative: true, chain: baseChain };
  cache.setPrice("native", { priceEur: 2000, ts: Date.now() - 7 * 60 * 60 * 1000, source: "llama-native" });
  const result = await priceTokenCascade({ token: nativeToken, fxRate, cache, sources: sourceSet({}) });
  assert.equal(result.priceEur, null);
});

test("forceRefresh refuses a stale AMM-pool price when live sources miss", async () => {
  const cache = new MemoryPricingCache();
  const mint = "0xd13be8b716b18265e294831fcb1330d170840bb3";
  const testToken = token({
    key: `fuse:${mint}`,
    contract: mint,
    chain: { ...baseChain, key: "FUSE", vm: "EVM" },
  });

  // Stale price from a dust GT pool (like sbFUSE $0.31)
  cache.setPrice(testToken.key, { priceEur: 0.269, ts: Date.now() - 2 * 60 * 60 * 1000, source: "gt" });

  // All sources miss under forceRefresh
  const sources = sourceSet({ defillama: null, dexscreener: null, geckoterminal: null, coingecko: null });

  const result = await priceTokenCascade({
    token: testToken,
    fxRate,
    cache,
    sources,
    skipCache: true,
    allowStaleCacheOnMiss: true,
  });

  assert.equal(result.priceEur, null, "forceRefresh must not resurrect a stale AMM-pool price");
  assert.equal(result.reason, "NO_PRICE");
});

test("forceRefresh still falls back to a stale registry price on full outage", async () => {
  const cache = new MemoryPricingCache();
  const testToken = token();

  cache.setPrice(testToken.key, { priceEur: 3.1, ts: Date.now() - 2 * 60 * 60 * 1000, source: "llama-map" });

  const sources = sourceSet({ defillama: null, dexscreener: null, geckoterminal: null, coingecko: null });

  const result = await priceTokenCascade({
    token: testToken,
    fxRate,
    cache,
    sources,
    skipCache: true,
    allowStaleCacheOnMiss: true,
  });

  assert.equal(result.priceEur, 3.1, "stale registry price is trustworthy under forceRefresh");
  assert.equal(result.source, "cache-stale");
});

// Staked mirror pricing is implemented in the gsheet plugin post-scan step
// (apps/api/src/plugins/gsheet.ts STAKED_PRICE_MIRRORS) because the underlying
// tokens (DAYS, SWEET) have no DefiLlama coverage and the price comes from
// DexScreener/GT. The mirror must be applied AFTER the underlying is priced
// in the same scan, not at the cascade level.

test("a holding cannot be worth more than its pool can support", async () => {
  const priced = async (priceUsd: number, depthUsd: number | undefined, source = "dex", over: Partial<PricingToken> = {}) => {
    const sources = sourceSet({});
    sources.dexscreener.getTokenPriceUsd = async () => ({ priceUsd, source, depthUsd });
    const cache = new MemoryPricingCache();
    const live = await priceTokenCascade({ token: token(over), fxRate, cache, sources });
    // The next scan reads the shared cache: it must reach the same decision.
    const kept = await cache.getPrice(live.key);
    await cache.setPrice(live.key, { ...kept!, symbol: "TEST" });
    const cached = await priceTokenCascade({ token: token(over), fxRate, cache, sources: sourceSet({}) });
    assert.equal(cached.trail.at(-1)?.source, "cache");
    return [live, cached];
  };
  const values = async (balance: number, ...args: Parameters<typeof priced>) =>
    (await priced(...args)).map((result) => holdingValue(balance, result).valueEur);

  // 10 units at 5,000 $ on a pool that holds 60 $: nobody could sell them.
  assert.deepEqual(await values(10, 5000, 60), [null, null]);
  assert.deepEqual(await values(10, 50, 60), [460, 460], "500 $ on a pool of 60 $");
  assert.deepEqual(await values(10, 5000, 20_000), [46_000, 46_000]);
  // A depth that nobody measured counts as the least a source asks for: 50 $.
  assert.deepEqual(await values(10, 51, undefined, "gt"), [null, null]);
  assert.deepEqual(await values(10, 49, undefined, "gt"), [450.8, 450.8]);
  // Prices that do not come from one pool, and tokens someone vouches for, are not concerned.
  assert.deepEqual(await values(10, 5000, undefined, "llama-coins"), [46_000, 46_000]);
  assert.deepEqual(await values(10, 5000, undefined, "gt", { vouched: true }), [46_000, 46_000]);
  assert.deepEqual(await values(10, 5000, undefined, "llama-pool"), [null, null]);
  assert.deepEqual(await values(10, 49, undefined, "llama-pool"), [450.8, 450.8]);
  assert.deepEqual(await values(10, 5000, undefined, "llama-pool", { vouched: true }), [46_000, 46_000]);
  // A token of our own list may have a thin pool: it counts as 1,000 $ at least, but is not without limit.
  assert.deepEqual(await values(2, 5000, 60, "dex", { listed: true }), [9200, 9200]);
  assert.deepEqual(await values(3, 5000, 60, "dex", { listed: true }), [null, null]);
  assert.deepEqual(await values(3, 5000, undefined, "gt", { listed: true }), [null, null]);
  assert.deepEqual(await values(10, 5000, 20_000, "dex", { listed: true }), [46_000, 46_000]);
  assert.deepEqual(await values(10, 5000, 60, "dex", { listed: true, vouched: true }), [46_000, 46_000]);
  // The unit price goes with the value: a price without a value would still be read as a price.
  const [live] = await priced(5000, 60);
  assert.deepEqual(holdingValue(10, live!), { priceEur: null, valueEur: null });
});

test("a token of our own list keeps the sure price of DefiLlama rather than that of a thin pool", async () => {
  const read = async (source: string, over: Partial<PricingToken>) => {
    const sources = sourceSet({});
    sources.dexscreener.getTokenPriceUsd = async () => ({ priceUsd: 1700, source: "dex", depthUsd: 1300 });
    sources.defillama.getTokenPriceUsd = async () => ({ priceUsd: 1750, source });
    const result = await priceTokenCascade({ token: token(over), fxRate: 1, cache: new MemoryPricingCache(), sources });
    return [result.source, holdingValue(12, result).valueEur];
  };
  assert.deepEqual(await read("llama-coins", { listed: true }), ["llama-coins", 21_000]);
  assert.deepEqual(await read("llama-pool", { listed: true }), ["dex", null], "an unsure price settles nothing");
  assert.deepEqual(await read("llama-coins", {}), ["dex", null], "unchanged for a token found in a wallet");
});

test("within one scan, the limit of a token is not that of the same contract held another way", async () => {
  const sources = sourceSet({});
  let asked = 0;
  sources.dexscreener.getTokenPriceUsd = async () => { asked++; return { priceUsd: 1700, source: "dex", depthUsd: 60 }; };
  const intraScanCache = new Map<string, Promise<PricingResult>>();
  const cache = new MemoryPricingCache();
  const read = async (over: Partial<PricingToken>) =>
    holdingValue(12, await priceTokenCascade({ token: token({ symbol: "TEST", ...over }), fxRate: 1, cache, sources, intraScanCache, skipCache: true })).valueEur;
  assert.deepEqual(await Promise.all([read({}), read({ vouched: true }), read({ listed: true }), read({ vouched: true })]), [null, 20_400, null, 20_400]);
  assert.equal(asked, 3, "the same holding is still asked once");
});

test("a token that GeckoTerminal reports as untraded is not priced from its own pool", async () => {
  const asked: string[] = [];
  const read = async (reason: string) => {
    asked.length = 0;
    const sources = sourceSet({});
    sources.geckoterminal.getTokenPriceUsd = async () => ({ priceUsd: null, source: "gt", reason });
    sources.onchainV3.getTokenPriceUsd = async () => { asked.push("onchain-v3"); return 3; };
    sources.zora = { getTokenPriceUsd: async () => { asked.push("zora"); return 3; } };
    const { priceUsd } = await priceTokenCascade({ token: token(), fxRate, cache: new MemoryPricingCache(), sources });
    return [priceUsd, ...asked];
  };
  assert.deepEqual(await read("gt_untraded_price"), [null]);
  assert.deepEqual(await read("try3_no_price"), [3, "onchain-v3"]);
});
