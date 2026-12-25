// Run: node --import tsx --test packages/core/src/engines/svm.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { getSvmWalletAssets, resetSvmMetaCacheForTests, resolveSvmTokenIdentity } from "./svm.js";
import { MemoryCacheStore } from "../cache/memory-cache.js";
import { MemoryPricingCache, type PricingSourceSet } from "../pricing/index.js";

const OWNER = "AxU68jEGjXMj3YGRPSPVXg4qpYmUWhoBUfsbuhrFyDe4";
const MOCK_MINT = "So11111111111111111111111111111111111111112";
const FOGO_USDC_MINT = "uSd2czE61Evaf76RNbq4KPpXnkiL3irdzgLFUMe3NoG";

test("resolveSvmTokenIdentity replaces placeholder identity with market metadata", () => {
  const mint = "7atgF8KQo4wJrD5ATGX7t1V2zVvykPJbFfNeVf1icFv1";

  assert.deepEqual(resolveSvmTokenIdentity({
    mint,
    symbol: "7atgF8KQ",
    name: "7atgF8KQ",
    metadata: undefined,
    market: { symbol: "CWIF", name: "catwifhat" },
  }), { symbol: "CWIF", name: "catwifhat", improved: true });
});

test("resolveSvmTokenIdentity preserves canonical metadata", () => {
  const mint = "7atgF8KQo4wJrD5ATGX7t1V2zVvykPJbFfNeVf1icFv1";

  assert.deepEqual(resolveSvmTokenIdentity({
    mint,
    symbol: "CANON",
    name: "Canonical Token",
    metadata: { symbol: "CANON", name: "Canonical Token" },
    market: { symbol: "CWIF", name: "catwifhat" },
  }), { symbol: "CANON", name: "Canonical Token", improved: false });
});

test("resolveSvmTokenIdentity ignores malformed runtime market metadata", () => {
  const mint = "7atgF8KQo4wJrD5ATGX7t1V2zVvykPJbFfNeVf1icFv1";

  assert.deepEqual(resolveSvmTokenIdentity({
    mint,
    symbol: "7atgF8KQ",
    name: "7atgF8KQ",
    market: { symbol: 123, name: { value: "catwifhat" } } as never,
  }), { symbol: "7atgF8KQ", name: "7atgF8KQ", improved: false });
});

test("resolveSvmTokenIdentity safely replaces malformed current and canonical metadata", () => {
  const mint = "7atgF8KQo4wJrD5ATGX7t1V2zVvykPJbFfNeVf1icFv1";

  assert.deepEqual(resolveSvmTokenIdentity({
    mint,
    symbol: 123,
    name: { value: "unsafe" },
    metadata: { symbol: 456, name: ["unsafe"] },
    market: { symbol: " CWIF ", name: " catwifhat " },
  } as never), { symbol: "CWIF", name: "catwifhat", improved: true });
});

// Minimal mock for RpcClient with call<T>() method
function mockRpc(handlers: Record<string, unknown>) {
  return {
    async call<T>(endpoint: string, method: string, params?: unknown[]): Promise<T> {
      const fn = handlers[method] as ((endpoint: string, params?: unknown[]) => T | Promise<T>) | undefined;
      if (fn) return fn(endpoint, params);
      throw new Error(`Unmocked RPC method: ${method}`);
    },
  };
}

test("getSvmWalletAssets returns native SOL balance", async () => {
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => 20 },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };

  const rpc = mockRpc({
    getBalance: () => ({ value: 5_000_000_000 }),
    getTokenAccountsByOwner: () => ({ value: [] }),
  });

  const result = await getSvmWalletAssets(OWNER, "solana", {
    rpc: rpc as never,
    sources,
    fxRate: 1,
  });

  assert.equal(result.native.symbol, "SOL");
  assert.equal(result.native.balance, 5);
  assert.equal(result.native.priceEur, 20);
  assert.equal(result.tokens.length, 0);
});

test("getSvmWalletAssets returns SPL token balances", async () => {
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => 20 },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => 1.5 },
    onchainV3: { getTokenPriceUsd: async () => null },
  };

  const rpc = mockRpc({
    getBalance: () => ({ value: 1_000_000_000 }),
    getTokenAccountsByOwner: () => ({
      value: [{
        pubkey: "AToken123",
        account: {
          data: {
            parsed: {
              info: {
                mint: MOCK_MINT,
                tokenAmount: { amount: "1000000", decimals: 9, uiAmount: 1 },
              },
            },
          },
        },
      }],
    }),
  });

  const result = await getSvmWalletAssets(OWNER, "solana", {
    rpc: rpc as never,
    sources,
    fxRate: 1,
  });

  assert.equal(result.native.balance, 1);
  assert.ok(result.tokens.length >= 1);
  const token = result.tokens.find((t: { mint: string }) => t.mint === MOCK_MINT);
  assert.ok(token);
});

test("getSvmWalletAssets prices configured USD-stable SVM tokens at the FX rate", async () => {
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };
  const rpc = mockRpc({
    getBalance: () => ({ value: 0 }),
    getTokenAccountsByOwner: () => ({
      value: [{
        pubkey: "FogoUsdcTokenAccount",
        account: { data: { parsed: { info: { mint: FOGO_USDC_MINT, tokenAmount: { amount: "1000000", decimals: 6 } } } } },
      }],
    }),
  });

  const result = await getSvmWalletAssets(OWNER, "fogo", { rpc: rpc as never, sources, fxRate: 0.9237 });

  const token = result.tokens.find((t) => t.mint === FOGO_USDC_MINT);
  assert.ok(token);
  assert.equal(token.symbol, "USDC");
  assert.equal(token.name, "USD Coin (Wormhole)");
  assert.equal(token.decimals, 6);
  assert.equal(token.balance, 1);
  assert.equal(token.priceEur, 0.9237);
  assert.ok(!result.errors.includes("USDC price: NO_PRICE"));
});

test("getSvmWalletAssets native balance uses successful RPC responses even when some fail", async () => {
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => 20 },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };

  let balanceCalls = 0;
  const rpc = mockRpc({
    getBalance: () => {
      balanceCalls++;
      if (balanceCalls === 1) return { value: 5_000_000_000 };
      throw new Error("RPC unavailable");
    },
    getTokenAccountsByOwner: () => ({ value: [] }),
  });

  const result = await getSvmWalletAssets(OWNER, "solana", {
    rpc: rpc as never,
    sources,
    fxRate: 1,
  });

  assert.equal(result.native.balance, 5);
  assert.ok(result.errors.some((e) => e.includes("using the lowest reported balance")));
});

test("getSvmWalletAssets falls back to RPC decimals when metadata cache has zero decimals", async () => {
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => 2 },
    onchainV3: { getTokenPriceUsd: async () => null },
  };
  const rpc = mockRpc({
    getBalance: () => ({ value: 0 }),
    getTokenAccountsByOwner: () => ({
      value: [{
        pubkey: "AToken123",
        account: { data: { parsed: { info: { mint: "UnknownMint111111111111111111111111111111111", tokenAmount: { amount: "1000000" } } } } },
      }],
    }),
    getAsset: () => ({ result: { content: { metadata: { name: "Unknown Token", symbol: "UNK" } } } }),
    getAccountInfo: () => ({ value: { data: { parsed: { info: { decimals: 6 } } } } }),
  });

  const result = await getSvmWalletAssets(OWNER, "solana", { rpc: rpc as never, sources, fxRate: 1 });

  const token = result.tokens.find((t) => t.mint === "UnknownMint111111111111111111111111111111111");
  assert.ok(token);
  assert.equal(token.balance, 1);
  assert.equal(token.valueEur, 2);
});

test("getSvmWalletAssets formats SPL raw amounts without unsafe integer rounding", async () => {
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => 1 },
    onchainV3: { getTokenPriceUsd: async () => null },
  };
  const mint = "LargeMint1111111111111111111111111111111111";
  const rpc = mockRpc({
    getBalance: () => ({ value: 0 }),
    getTokenAccountsByOwner: () => ({
      value: [{
        pubkey: "LargeTokenAccount",
        account: { data: { parsed: { info: { mint, tokenAmount: { amount: "9007199254740993", decimals: 6 } } } } },
      }],
    }),
    getAsset: () => ({ result: { content: { metadata: { name: "Large Token", symbol: "LARGE" } } } }),
  });

  const result = await getSvmWalletAssets(OWNER, "solana", { rpc: rpc as never, sources, fxRate: 1 });

  const token = result.tokens.find((t) => t.mint === mint);
  assert.ok(token);
  assert.equal(token.balance, 9007199254.740993);
});

test("getSvmWalletAssets never prices a mint that only borrows a coin's symbol", async () => {
  const miss = async () => null;
  let asked = 0;
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: miss, getNativePriceUsd: miss },
    dexscreener: { getTokenPriceUsd: miss },
    geckoterminal: { getTokenPriceUsd: miss },
    coingecko: { getNativePriceUsd: miss, getTokenPriceUsd: async () => { asked += 1; return { priceUsd: 5, source: "coingecko" }; } },
    jupiter: { getTokenPriceUsd: miss },
    onchainV3: { getTokenPriceUsd: miss },
  };
  const mint = "FakeLayer1111111111111111111111111111111111";
  const rpc = mockRpc({
    getBalance: () => ({ value: 0 }),
    getAsset: () => ({ content: { metadata: { name: "Solayer", symbol: "LAYER" } } }),
    getTokenAccountsByOwner: () => ({
      value: [{ pubkey: "FakeLayerAccount", account: { data: { parsed: { info: { mint, tokenAmount: { amount: "1000000", decimals: 6 } } } } } }],
    }),
  });
  resetSvmMetaCacheForTests();
  try {
    const result = await getSvmWalletAssets(OWNER, "solana", { rpc: rpc as never, sources, fxRate: 1 });

    const token = result.tokens.find((t) => t.mint === mint);
    assert.deepEqual([token?.symbol, token?.priceEur, asked], ["LAYER", null, 0]);
  } finally {
    resetSvmMetaCacheForTests();
  }
});

// ─── Cache tests ───

test("getSvmWalletAssets negative cache returns [CACHED_EMPTY] on second empty scan", async () => {
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => 20 },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };
  const cache = new MemoryCacheStore();

  // First call: empty wallet
  const rpc1 = mockRpc({
    getBalance: () => ({ value: 0 }),
    getTokenAccountsByOwner: () => ({ value: [] }),
  });
  const result1 = await getSvmWalletAssets(OWNER, "solana", { rpc: rpc1 as never, sources, fxRate: 1, cache });
  assert.equal(result1.native.balance, 0);
  assert.equal(result1.tokens.length, 0);
  assert.ok(!result1.errors.some(e => e.includes("[CACHED_EMPTY]")), "first scan should not hit cache");

  // Second call: liveness check verifies wallet is still empty via getBalance.
  // The liveness check is the long-term fix — it prevents stale empty cache
  // from blocking real assets. No prefix bumps needed.
  const rpc2 = mockRpc({
    getBalance: () => ({ value: 0 }), // liveness check confirms empty
    getTokenAccountsByOwner: () => { throw new Error("should not be called"); },
  });
  const result2 = await getSvmWalletAssets(OWNER, "solana", { rpc: rpc2 as never, sources, fxRate: 1, cache });
  assert.ok(result2.errors.some(e => e.includes("[CACHED_EMPTY]")), "second scan should hit negative cache");
  assert.equal(result2.native.balance, 0);
  assert.equal(result2.tokens.length, 0);
});

test("getSvmWalletAssets reports token accounts left unread by an abort, and never caches them as empty", async () => {
  const cache = new MemoryCacheStore();
  const ctl = new AbortController();
  const aborting = mockRpc({
    getBalance: () => ({ value: 0 }),
    getTokenAccountsByOwner: () => { ctl.abort(); throw new Error("This operation was aborted"); },
  });
  const cut = await getSvmWalletAssets(OWNER, "solana", { rpc: aborting as never, sources: nullSources, fxRate: 1, cache, signal: ctl.signal });
  assert.ok(cut.errors.some((e) => e.startsWith("token accounts: no data")), "the unread accounts are reported");

  const live = mockRpc({
    getBalance: () => ({ value: 0 }),
    getTokenAccountsByOwner: () => ({
      value: [{ pubkey: "acct", account: { data: { parsed: { info: { mint: "9zDVnLvyHeldMintMintMintMintMintMintMintMin1", tokenAmount: { amount: "5000000", decimals: 6 } } } } } }],
    }),
  });
  const next = await getSvmWalletAssets(OWNER, "solana", { rpc: live as never, sources: nullSources, fxRate: 1, cache });
  assert.equal(next.tokens.some((t) => t.balance > 0), true, "the next read sees the token");
});

const HELD_MINT = "9zDVnLvyHeldMintMintMintMintMintMintMintMin1";
const SOLD_MINT = "9zDVnLvySoLdMintMintMintMintMintMintMintMin1";
const heldAccounts = () => ({
  value: [
    { pubkey: "a", account: { data: { parsed: { info: { mint: HELD_MINT, tokenAmount: { amount: "5000000", decimals: 6 } } } } } },
    { pubkey: "b", account: { data: { parsed: { info: { mint: SOLD_MINT, tokenAmount: { amount: "0", decimals: 6 } } } } } },
  ],
});
const statusesOf = (assets: { requestedTokens?: Array<{ contract: string; status: string }> }) =>
  Object.fromEntries((assets.requestedTokens ?? []).map((t) => [t.contract, t.status]));

test("getSvmWalletAssets gives every requested token a status: held, or zero after a complete read", async () => {
  const rpc = mockRpc({
    getBalance: () => ({ value: 0 }),
    getTokenAccountsByOwner: (_endpoint: string, params: unknown[]) => ("mint" in (params[1] as object) ? { value: [] } : heldAccounts()),
  });
  const absent = "9zDVnLvyAbsentMintMintMintMintMintMintMintM1";
  const result = await getSvmWalletAssets(OWNER, "solana", {
    rpc: rpc as never, sources: nullSources, fxRate: 1, customTokens: [HELD_MINT.toLowerCase(), SOLD_MINT, absent, SOLD_MINT],
  });
  assert.deepEqual(statusesOf(result), { [HELD_MINT.toLowerCase()]: "held", [SOLD_MINT]: "zero", [absent]: "zero" });

  const none = await getSvmWalletAssets(OWNER, "solana", { rpc: rpc as never, sources: nullSources, fxRate: 1 });
  assert.equal(none.requestedTokens, undefined, "nothing requested, nothing reported");
});

test("getSvmWalletAssets does not take one operator's word for a token missing from a list with others", async () => {
  // The list shows a token, and leaves out the one that was asked for.
  const read = async (second: () => unknown, chain = "solana") => {
    const asked: string[] = [];
    const rpc = mockRpc({
      getBalance: () => ({ value: 0 }),
      getTokenAccountsByOwner: (_endpoint: string, params: unknown[]) => {
        const { mint } = params[1] as { mint?: string };
        if (!mint) return heldAccounts();
        asked.push(mint);
        return second();
      },
    });
    const result = await getSvmWalletAssets(OWNER, chain, { rpc: rpc as never, sources: nullSources, fxRate: 1, customTokens: [HELD_MINT, USDC] });
    return [result.requestedTokens!.find((t) => t.contract === USDC), result.errors.some((e) => e.startsWith("[DEGRADED] token accounts:")), asked.includes(HELD_MINT)];
  };
  assert.deepEqual(await read(() => ({ value: [] })), [{ contract: USDC, status: "zero" }, false, false]);
  assert.deepEqual(await read(() => ({ value: [accountOf(USDC, "5000000")] })), [{ contract: USDC, status: "unknown", reason: "sources_disagree" }, true, false]);
  assert.deepEqual(await read(() => { throw new Error("RPC error -32010: refused"); }), [{ contract: USDC, status: "unknown", reason: "absence_uncorroborated" }, false, false]);
  // Fogo has a single operator: nobody else to ask, and its complete answer stands.
  assert.deepEqual(await read(() => { throw new Error("not asked"); }, "fogo"), [{ contract: USDC, status: "zero" }, false, false]);
});

test("getSvmWalletAssets does not always check the same missing tokens when there are too many for one scan", async (t) => {
  const missing = Array.from({ length: 50 }, (_, i) => `${USDC.slice(0, -2)}${"ABCDEFGHJK"[Math.floor(i / 10)]}${"123456789A"[i % 10]}`);
  const rpc = mockRpc({
    getBalance: () => ({ value: 0 }),
    getTokenAccountsByOwner: (_endpoint: string, params: unknown[]) => ((params[1] as { mint?: string }).mint ? { value: [] } : heldAccounts()),
  });
  const settled = new Set<string>();
  for (const draw of [0, 0.4, 0.8]) {
    t.mock.method(Math, "random", () => draw);
    const { requestedTokens } = await getSvmWalletAssets(OWNER, "solana", { rpc: rpc as never, sources: nullSources, fxRate: 1, customTokens: missing });
    const zero = requestedTokens!.filter((r) => r.status === "zero").map((r) => r.contract);
    assert.equal(zero.length, 20);
    for (const mint of zero) settled.add(mint);
  }
  assert.equal(settled.size, 50);
});

test("getSvmWalletAssets never says zero when one of the two token programs was not read", async () => {
  let calls = 0;
  const rpc = mockRpc({
    getBalance: () => ({ value: 0 }),
    getTokenAccountsByOwner: () => { if (++calls % 2 === 0) throw new Error("HTTP 429"); return heldAccounts(); },
  });
  const result = await getSvmWalletAssets(OWNER, "solana", { rpc: rpc as never, sources: nullSources, fxRate: 1, customTokens: [HELD_MINT, SOLD_MINT] });
  assert.ok(result.errors.some((e) => e.includes("TOKEN-2022 skipped")));
  assert.deepEqual(statusesOf(result), { [HELD_MINT]: "held", [SOLD_MINT]: "unknown" });
});

// A closed wallet: the list operator returns nothing, the other operators are asked mint by mint.
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const accountOf = (mint: string, amount: string) => ({ pubkey: "x", account: { data: { parsed: { info: { mint, tokenAmount: { amount, decimals: 6 } } } } } });
async function readClosedWallet(second: (mint: string, endpoint: string) => unknown, customTokens = [USDC], cache?: MemoryCacheStore) {
  const asked: Array<{ mint: string; host: string }> = [];
  const rpc = mockRpc({
    getBalance: () => ({ value: 0 }),
    getTokenAccountsByOwner: (endpoint: string, params: unknown[]) => {
      const { mint } = params[1] as { mint?: string };
      const host = new URL(endpoint).hostname;
      if (!mint) {
        if (!host.endsWith("solana.com")) throw new Error("HTTP 403"); // as the other operators do
        return { value: [] };
      }
      asked.push({ mint, host });
      return second(mint, endpoint);
    },
  });
  const result = await getSvmWalletAssets(OWNER, "solana", { rpc: rpc as never, sources: nullSources, fxRate: 1, customTokens, cache });
  return { result, asked };
}

test("getSvmWalletAssets says zero on an empty list once another operator finds no account for the mint", async () => {
  const { result, asked } = await readClosedWallet(() => ({ value: [] }));
  assert.deepEqual(result.requestedTokens, [{ contract: USDC, status: "zero" }]);
  assert.deepEqual(result.errors.filter((e) => e.startsWith("token accounts") || e.startsWith("[DEGRADED]")), []);
  assert.equal(asked.length, 1);
  assert.ok(!asked[0]!.host.endsWith("solana.com"), "the operator that served the list cannot confirm it");
  assert.deepEqual(statusesOf((await readClosedWallet(() => ({ value: [accountOf(USDC, "0")] }))).result), { [USDC]: "zero" });
});

test("getSvmWalletAssets keeps a token unknown when the confirmation is refused or cannot tell", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["refused by the node", () => { throw new Error("RPC error -32010: refused"); }],
    ["no list", () => ({})],
    ["account not decoded", () => ({ value: [{ pubkey: "x", account: { data: ["AAAA", "base64"] } }] })],
    ["account without an amount", () => ({ value: [{ pubkey: "x", account: { data: { parsed: { info: { mint: USDC } } } } }] })],
    ["account of another mint", () => ({ value: [accountOf(SOLD_MINT, "0")] })],
  ];
  for (const [label, second] of cases) {
    const { result } = await readClosedWallet(second);
    assert.deepEqual(result.requestedTokens, [{ contract: USDC, status: "unknown", reason: "empty_uncorroborated" }], label);
  }
});

test("getSvmWalletAssets leaves an operator alone once it limits, forbids or stalls", async () => {
  const mints = [USDC, HELD_MINT, SOLD_MINT, "HyU5k4ZKMkLNnbuZDAGvwxTXbxubAcdJNYcotAre2fBL", "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN"];
  for (const message of ["HTTP 429", "HTTP 403", "This operation was aborted"]) {
    const { result, asked } = await readClosedWallet(() => { throw new Error(message); }, mints);
    assert.ok(result.requestedTokens!.every((t) => t.status === "unknown"), message);
    for (const host of new Set(asked.map((a) => a.host))) {
      assert.ok(asked.filter((a) => a.host === host).length <= 4, `${message}: ${host} is not asked past the first group`);
    }
  }
});

test("getSvmWalletAssets reports a disagreement when another operator still sees the token in any account", async () => {
  const { result } = await readClosedWallet(() => ({ value: [accountOf(USDC, "0"), accountOf(USDC, "5000000")] }));
  assert.deepEqual(result.requestedTokens, [{ contract: USDC, status: "unknown", reason: "sources_disagree" }]);
  assert.ok(result.errors.some((e) => e.startsWith("[DEGRADED] token accounts:")), "the read is degraded");
});

test("getSvmWalletAssets asks again at every read: an earlier confirmation proves nothing about a token received since", async () => {
  const cache = new MemoryCacheStore();
  assert.deepEqual(statusesOf((await readClosedWallet(() => ({ value: [] }), [USDC], cache)).result), { [USDC]: "zero" });
  const received = await readClosedWallet(() => ({ value: [accountOf(USDC, "5000000")] }), [USDC], cache);
  assert.deepEqual(received.result.requestedTokens, [{ contract: USDC, status: "unknown", reason: "sources_disagree" }]);
  const refused = await readClosedWallet(() => { throw new Error("RPC error -32010: refused"); }, [USDC], cache);
  assert.deepEqual(refused.result.requestedTokens, [{ contract: USDC, status: "unknown", reason: "empty_uncorroborated" }]);
});

test("getSvmWalletAssets asks a refused mint again within the same read, so an emptied wallet is confirmed as a whole", async () => {
  const mints = [USDC, HELD_MINT, SOLD_MINT];
  const tries = new Map<string, number>();
  const { result } = await readClosedWallet((mint, endpoint) => {
    const n = (tries.get(endpoint + mint) ?? 0) + 1;
    tries.set(endpoint + mint, n);
    if (n < 5) throw new Error("RPC error -32010: refused");
    return { value: [] };
  }, mints);
  assert.deepEqual(statusesOf(result), Object.fromEntries(mints.map((mint) => [mint, "zero"])));

  const { asked } = await readClosedWallet(() => { throw new Error("RPC error -32010: refused"); }, mints);
  const perOperator = asked.filter((a) => a.mint === USDC && a.host === asked[0]!.host).length;
  assert.equal(perOperator, 6, "the number of tries is bounded");
});

test("getSvmWalletAssets says zero only for the mints confirmed in this read", async () => {
  const { result } = await readClosedWallet((mint) => { if (mint === SOLD_MINT) throw new Error("RPC error -32010: refused"); return { value: [] }; }, [USDC, SOLD_MINT]);
  assert.deepEqual(statusesOf(result), { [USDC]: "zero", [SOLD_MINT]: "unknown" });
});

test("getSvmWalletAssets keeps the empty cache for requests that hold no Solana mint", async () => {
  const cache = new MemoryCacheStore();
  let accountReads = 0;
  const rpc = mockRpc({ getBalance: () => ({ value: 0 }), getTokenAccountsByOwner: () => { accountReads++; return { value: [] }; } });
  const opts = { rpc: rpc as never, sources: nullSources, fxRate: 1, cache, customTokens: ["0x0000000000000000000000000000000000000001"] };
  await getSvmWalletAssets(OWNER, "solana", opts);
  const readsBefore = accountReads;
  const second = await getSvmWalletAssets(OWNER, "solana", opts);
  assert.equal(accountReads, readsBefore, "the second read is served from the empty cache");
  assert.ok(second.errors.some((e) => e.startsWith("[CACHED_EMPTY]")));
});

test("getSvmWalletAssets reads a wallet live when tokens are requested, even right after an empty read", async () => {
  const cache = new MemoryCacheStore();
  let accounts: () => unknown = () => ({ value: [] });
  const rpc = mockRpc({ getBalance: () => ({ value: 0 }), getTokenAccountsByOwner: () => accounts() });
  await getSvmWalletAssets(OWNER, "solana", { rpc: rpc as never, sources: nullSources, fxRate: 1, cache });
  accounts = heldAccounts;
  const result = await getSvmWalletAssets(OWNER, "solana", { rpc: rpc as never, sources: nullSources, fxRate: 1, cache, customTokens: [HELD_MINT] });
  assert.deepEqual(statusesOf(result), { [HELD_MINT]: "held" });
});

test("getSvmWalletAssets reports an answer without a list, or an account it cannot decode", async () => {
  const answers: Array<[string, unknown]> = [
    ["no list", {}],
    ["undecoded account", { value: [{ pubkey: "acct", account: { data: ["AAAA", "base64"] } }] }],
    ["account without an amount", { value: [{ pubkey: "acct", account: { data: { parsed: { info: { mint: "9zDVnLvyHeldMintMintMintMintMintMintMintMin1" } } } } }] }],
    ["account with a null amount", { value: [{ pubkey: "acct", account: { data: { parsed: { info: { mint: "9zDVnLvyHeldMintMintMintMintMintMintMintMin1", tokenAmount: { amount: null } } } } } }] }],
    ["account with an empty amount", { value: [{ pubkey: "acct", account: { data: { parsed: { info: { mint: "9zDVnLvyHeldMintMintMintMintMintMintMintMin1", tokenAmount: { amount: "" } } } } } }] }],
  ];
  for (const [label, answer] of answers) {
    const rpc = mockRpc({ getBalance: () => ({ value: 0 }), getTokenAccountsByOwner: () => answer });
    const result = await getSvmWalletAssets(OWNER, "solana", { rpc: rpc as never, sources: nullSources, fxRate: 1 });
    assert.ok(result.errors.some((e) => e.startsWith("token accounts:")), label);
  }
});

test("getSvmWalletAssets never caches as empty a wallet whose only token could not be read", async () => {
  const MINT = "8yDVnLvyUnreadableMintMintMintMintMintMint12";
  resetSvmMetaCacheForTests();
  const cache = new MemoryCacheStore();
  const rpc = mockRpc({
    getAccountInfo: () => { throw new Error("RPC error"); },
    getBalance: () => ({ value: 0 }),
    getTokenAccountsByOwner: () => ({
      value: [{ pubkey: "acct", account: { data: { parsed: { info: { mint: MINT, tokenAmount: { amount: "25" } } } } } }],
    }),
  });
  for (const read of ["first", "second"]) {
    const result = await getSvmWalletAssets(OWNER, "solana", { rpc: rpc as never, sources: nullSources, fxRate: 1, cache });
    assert.ok(result.errors.some((e) => e.includes("decimals unavailable")), `${read} read reports the unreadable token`);
    assert.ok(!result.errors.some((e) => e.includes("[CACHED_EMPTY]")), `${read} read is a live one`);
  }
});

test("getSvmWalletAssets native balance uses cached fallback when consensus fails", async () => {
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => 20 },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };
  const cache = new MemoryCacheStore();

  // First call: successful scan with 5 SOL
  const rpc1 = mockRpc({
    getBalance: () => ({ value: 5_000_000_000 }),
    getTokenAccountsByOwner: () => ({ value: [] }),
  });
  const result1 = await getSvmWalletAssets(OWNER, "solana", { rpc: rpc1 as never, sources, fxRate: 1, cache });
  assert.equal(result1.native.balance, 5);

  // Verify native balance was cached
  const cachedNative = await cache.get<{ balance: string }>(`native:solana:${OWNER}`);
  assert.ok(cachedNative, "native balance should be cached after successful scan");
  assert.equal(cachedNative.balance, "5000000000");

  // Second call: RPC consensus fails (all endpoints error)
  const rpc2 = mockRpc({
    getBalance: () => { throw new Error("RPC down"); },
    getTokenAccountsByOwner: () => ({ value: [] }),
  });
  const result2 = await getSvmWalletAssets(OWNER, "solana", { rpc: rpc2 as never, sources, fxRate: 1, cache });
  assert.ok(result2.errors.some(e => e.includes("[DEGRADED]") && e.includes("native balance")), "should use cached fallback");
  assert.equal(result2.native.balance, 5);
  assert.equal(result2.native.valueEur, 100);
});

test("getSvmWalletAssets token accounts use cached fallback when RPC fails", async () => {
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => 20 },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => 1.5 },
    onchainV3: { getTokenPriceUsd: async () => null },
  };
  const cache = new MemoryCacheStore();

  // First call: has 1 token account
  const rpc1 = mockRpc({
    getBalance: () => ({ value: 1_000_000_000 }),
    getTokenAccountsByOwner: () => ({
      value: [{
        pubkey: "AToken123",
        account: { data: { parsed: { info: { mint: MOCK_MINT, tokenAmount: { amount: "1000000", decimals: 9, uiAmount: 1 } } } } },
      }],
    }),
  });
  const result1 = await getSvmWalletAssets(OWNER, "solana", { rpc: rpc1 as never, sources, fxRate: 1, cache });
  assert.ok(result1.tokens.length >= 1);

  // Verify ta cache was written
  await new Promise(r => setTimeout(r, 0));
  const cachedTa = await cache.get(`ta:solana:${OWNER}`);
  assert.ok(cachedTa, "token accounts should be cached after successful scan");
  assert.ok((cachedTa as unknown[]).length >= 1);

  // Second call: RPC fails (throws error) for token accounts — triggers cache fallback
  const rpc2 = mockRpc({
    getBalance: () => ({ value: 1_000_000_000 }),
    getTokenAccountsByOwner: () => { throw new Error("RPC error"); },
  });
  const result2 = await getSvmWalletAssets(OWNER, "solana", { rpc: rpc2 as never, sources, fxRate: 1, cache });
  assert.ok(result2.errors.some(e => e.includes("[DEGRADED]") && e.includes("token accounts")), "should use cached fallback");
  assert.ok(result2.tokens.length >= 1);
});

test("getSvmWalletAssets preserves positive token cache when one live endpoint returns empty", async () => {
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => 20 },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => 1.5 },
    onchainV3: { getTokenPriceUsd: async () => null },
  };
  const cache = new MemoryCacheStore();
  const positiveAccount = {
    pubkey: "AToken123",
    account: { data: { parsed: { info: { mint: MOCK_MINT, tokenAmount: { amount: "1000000", decimals: 9 } } } } },
  };
  await getSvmWalletAssets(OWNER, "solana", {
    rpc: mockRpc({
      getBalance: () => ({ value: 0 }),
      getTokenAccountsByOwner: () => ({ value: [positiveAccount] }),
    }) as never,
    sources,
    fxRate: 1,
    cache,
  });

  const primary = "https://api.mainnet-beta.solana.com";
  const result = await getSvmWalletAssets(OWNER, "solana", {
    rpc: mockRpc({
      getBalance: () => ({ value: 0 }),
      getTokenAccountsByOwner: (endpoint: string) => {
        if (endpoint === primary) return { value: [] };
        throw new Error("alternate unavailable");
      },
    }) as never,
    sources,
    fxRate: 1,
    cache,
  });

  assert.ok(result.tokens.some((token) => token.mint === MOCK_MINT));
  assert.ok(result.errors.some((error) => error.includes("empty live response uncorroborated")));
  const cached = await cache.get<Array<{ amount: string }>>(`ta:solana:${OWNER}`);
  assert.equal(cached?.[0]?.amount, "1000000");
});

test("getSvmWalletAssets writes per-token cache after pricing", async () => {
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => 20 },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => 1.5 },
    onchainV3: { getTokenPriceUsd: async () => null },
  };
  const cache = new MemoryCacheStore();

  const rpc = mockRpc({
    getBalance: () => ({ value: 1_000_000_000 }),
    getTokenAccountsByOwner: () => ({
      value: [{
        pubkey: "AToken123",
        account: { data: { parsed: { info: { mint: MOCK_MINT, tokenAmount: { amount: "1000000", decimals: 9, uiAmount: 1 } } } } },
      }],
    }),
  });

  await getSvmWalletAssets(OWNER, "solana", { rpc: rpc as never, sources, fxRate: 1, cache });
  await new Promise(r => setTimeout(r, 0));

  // Verify per-token cache entry
  const cached = await cache.get<{ balance: string; decimals: number; symbol: string }>(`token:solana:${MOCK_MINT}:${OWNER}`);
  assert.ok(cached, "per-token cache entry should exist");
  assert.equal(cached.balance, "1000000");
  assert.equal(cached.decimals, 9);
  assert.ok(cached.symbol.length > 0);
});

test("getSvmWalletAssets forceRefresh bypasses the empty cache for a fresh re-scan", async () => {
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => 20 },
    dexscreener: { getTokenPriceUsd: async () => null },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };
  const cache = new MemoryCacheStore();

  // First scan: empty wallet, writes negative cache
  const rpc1 = mockRpc({
    getBalance: () => ({ value: 0 }),
    getTokenAccountsByOwner: () => ({ value: [] }),
  });
  const first = await getSvmWalletAssets(OWNER, "solana", { rpc: rpc1 as never, sources, fxRate: 1, cache });
  assert.equal(first.tokens.length, 0);
  assert.ok(!first.errors.some((e) => e.includes("[CACHED_EMPTY]")), "first scan should not hit cache");

  // Second scan with forceRefresh: must bypass negative cache and run a full scan
  let balanceCalls = 0;
  let tokenAccountCalls = 0;
  const rpc2 = mockRpc({
    getBalance: () => { balanceCalls++; return { value: 0 }; },
    getTokenAccountsByOwner: () => { tokenAccountCalls++; return { value: [] }; },
  });
  const second = await getSvmWalletAssets(OWNER, "solana", {
    rpc: rpc2 as never,
    sources,
    fxRate: 1,
    cache,
    forceRefresh: true,
  });
  assert.equal(second.tokens.length, 0);
  assert.ok(!second.errors.some((e) => e.includes("[CACHED_EMPTY]")), "forceRefresh must bypass the empty cache");
  assert.ok(balanceCalls >= 1, "forceRefresh must call getBalance for fresh scan");
  assert.ok(tokenAccountCalls >= 1, "forceRefresh must call getTokenAccountsByOwner for full scan");
});

test("getSvmWalletAssets learns accepted market identity for later price-cache hits", async () => {
  const mint = "7atgF8KQo4wJrD5ATGX7t1V2zVvykPJbFfNeVf1icFv1";
  let marketCalls = 0;
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null },
    dexscreener: {
      getTokenPriceUsd: async () => {
        marketCalls++;
        return { priceUsd: 1, source: "dex", symbol: "CWIF", name: "catwifhat" };
      },
    },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };
  const rpc = mockRpc({
    getBalance: () => ({ value: 0 }),
    getTokenAccountsByOwner: () => ({
      value: [{
        pubkey: "CatwifhatTokenAccount",
        account: { data: { parsed: { info: { mint, tokenAmount: { amount: "1000000", decimals: 6 } } } } },
      }],
    }),
  });
  const priceCache = new MemoryPricingCache();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ json: async () => ({}) }) as Response;
  resetSvmMetaCacheForTests();

  try {
    const first = await getSvmWalletAssets(OWNER, "solana", {
      rpc: rpc as never,
      sources,
      sharedPriceCache: priceCache,
      fxRate: 1,
    });
    const firstMarketCalls = marketCalls;
    resetSvmMetaCacheForTests();
    const second = await getSvmWalletAssets(OWNER, "solana", {
      rpc: rpc as never,
      sources,
      sharedPriceCache: priceCache,
      fxRate: 1,
    });

    assert.ok(first.tokens.length > 0);
    assert.ok(first.tokens.every((token) => token.symbol === "CWIF" && token.name === "catwifhat"));
    assert.ok(second.tokens.every((token) => token.symbol === "CWIF" && token.name === "catwifhat"));
    assert.equal(marketCalls, firstMarketCalls, "second scan should use the price cache");
  } finally {
    globalThis.fetch = originalFetch;
    resetSvmMetaCacheForTests();
  }
});

test("getSvmWalletAssets can learn a market name after learning only the symbol", async () => {
  const mint = "9atgF8KQo4wJrD5ATGX7t1V2zVvykPJbFfNeVf1icFv1";
  let marketName: string | undefined;
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null },
    dexscreener: {
      getTokenPriceUsd: async () => ({
        priceUsd: 1,
        source: "dex",
        symbol: "CWIF",
        ...(marketName ? { name: marketName } : {}),
      }),
    },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };
  const rpc = mockRpc({
    getBalance: () => ({ value: 0 }),
    getTokenAccountsByOwner: () => ({
      value: [{
        pubkey: "PartialCatwifhatTokenAccount",
        account: { data: { parsed: { info: { mint, tokenAmount: { amount: "1000000", decimals: 6 } } } } },
      }],
    }),
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ json: async () => ({}) }) as Response;

  try {
    const first = await getSvmWalletAssets(OWNER, "solana", {
      rpc: rpc as never,
      sources,
      sharedPriceCache: new MemoryPricingCache(),
      fxRate: 1,
    });
    marketName = "catwifhat";
    const second = await getSvmWalletAssets(OWNER, "solana", {
      rpc: rpc as never,
      sources,
      sharedPriceCache: new MemoryPricingCache(),
      fxRate: 1,
    });

    assert.ok(first.tokens.length > 0);
    assert.ok(second.tokens.length > 0);
    assert.ok(first.tokens.every((token) => token.symbol === "CWIF" && token.name === ""));
    assert.ok(second.tokens.every((token) => token.symbol === "CWIF" && token.name === "catwifhat"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("getSvmWalletAssets normalizes malformed runtime identity before cache learning", async () => {
  const mint = "AatgF8KQo4wJrD5ATGX7t1V2zVvykPJbFfNeVf1icFv1";
  const sources: PricingSourceSet = {
    defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null },
    dexscreener: {
      getTokenPriceUsd: async () => ({
        priceUsd: 1,
        source: "dex",
        symbol: "CWIF",
        name: "catwifhat",
      }),
    },
    geckoterminal: { getTokenPriceUsd: async () => null },
    coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };
  const rpc = mockRpc({
    getBalance: () => ({ value: 0 }),
    getTokenAccountsByOwner: () => ({
      value: [{
        pubkey: "MalformedIdentityTokenAccount",
        account: {
          data: {
            parsed: {
              info: { mint, symbol: 123, tokenAmount: { amount: "1000000", decimals: 6 } },
            },
          },
        },
      }],
    }),
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ json: async () => ({}) }) as Response;

  try {
    const result = await getSvmWalletAssets(OWNER, "solana", {
      rpc: rpc as never,
      sources,
      sharedPriceCache: new MemoryPricingCache(),
      fxRate: 1,
    });

    assert.ok(result.tokens.length > 0);
    assert.ok(result.tokens.every((token) => token.symbol === "CWIF" && token.name === "catwifhat"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// Compte jsonParsed : decimals est toujours fourni. 0 est une valeur lue (NFT, jeton indivisible),
// pas une lecture manquee : elle ne doit pas degrader le scan.
function zeroDecimalsRpc(accounts: Array<{ mint: string; amount: string }>, supply?: string) {
  return mockRpc({
    getAccountInfo: () => { if (supply === undefined) throw new Error("RPC error"); return { value: { data: { parsed: { info: { decimals: 0, supply } } } } }; },
    getBalance: () => ({ value: 1_000_000_000 }),
    getTokenAccountsByOwner: () => ({
      value: accounts.map((a, i) => ({ pubkey: `acct${i}`, account: { data: { parsed: { info: { mint: a.mint, tokenAmount: { amount: a.amount, decimals: 0 } } } } } })),
    }),
  });
}

const nullSources: PricingSourceSet = {
  defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => 20 },
  dexscreener: { getTokenPriceUsd: async () => null },
  geckoterminal: { getTokenPriceUsd: async () => null },
  coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
  jupiter: { getTokenPriceUsd: async () => null },
  onchainV3: { getTokenPriceUsd: async () => null },
};

test("getSvmWalletAssets leaves an NFT (0 decimals, supply 1) out without an error", async () => {
  const NFT = "7cDVnLvyNftMintMintMintMintMintMintMintMint1";
  resetSvmMetaCacheForTests();
  const result = await getSvmWalletAssets(OWNER, "solana", { rpc: zeroDecimalsRpc([{ mint: NFT, amount: "1" }], "1") as never, sources: nullSources, fxRate: 1 });

  assert.equal(result.tokens.some((t) => t.mint === NFT), false);
  assert.equal(result.errors.some((e) => e.includes("decimals unavailable")), false);
});

test("getSvmWalletAssets keeps an indivisible token (0 decimals, amount above 1)", async () => {
  const MINT = "9zDVnLvyIndivisibleMintMintMintMintMintMint1";
  resetSvmMetaCacheForTests();
  const result = await getSvmWalletAssets(OWNER, "solana", { rpc: zeroDecimalsRpc([{ mint: MINT, amount: "25" }]) as never, sources: nullSources, fxRate: 1 });

  const token = result.tokens.find((t) => t.mint === MINT);
  assert.ok(token);
  assert.equal(token.decimals, 0);
  assert.equal(token.balance, 25);
  assert.equal(result.errors.some((e) => e.includes("decimals unavailable")), false);
});

test("getSvmWalletAssets still reports decimals that could not be read", async () => {
  const MINT = "8yDVnLvyUnreadableMintMintMintMintMintMint11";
  resetSvmMetaCacheForTests();
  const rpc = mockRpc({
    getBalance: () => ({ value: 1_000_000_000 }),
    getTokenAccountsByOwner: () => ({ value: [{ pubkey: "acct", account: { data: { parsed: { info: { mint: MINT, tokenAmount: { amount: "5" } } } } } }] }),
    getAccountInfo: () => { throw new Error("RPC error"); },
  });
  const result = await getSvmWalletAssets(OWNER, "solana", { rpc: rpc as never, sources: nullSources, fxRate: 1 });

  assert.equal(result.tokens.some((t) => t.mint === MINT), false);
  assert.ok(result.errors.some((e) => e.includes("decimals unavailable")));
});

test("getSvmWalletAssets keeps a single unit that is not proven to be an NFT", async () => {
  for (const supply of ["1000", undefined]) {
    const MINT = "6xDVnLvySingleUnitMintMintMintMintMintMint11";
    resetSvmMetaCacheForTests();
    const result = await getSvmWalletAssets(OWNER, "solana", { rpc: zeroDecimalsRpc([{ mint: MINT, amount: "1" }], supply) as never, sources: nullSources, fxRate: 1 });

    assert.ok(result.tokens.some((t) => t.mint === MINT), `kept with supply ${supply}`);
  }
});

const SOLANA_RPC = "https://api.mainnet.solana.com";
const SOLANA_RPC_ALIAS = "https://api.mainnet-beta.solana.com";
const NO_PRICE_SOURCES: PricingSourceSet = {
  defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => 20 },
  dexscreener: { getTokenPriceUsd: async () => null },
  geckoterminal: { getTokenPriceUsd: async () => null },
  coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
  jupiter: { getTokenPriceUsd: async () => 1.5 },
  onchainV3: { getTokenPriceUsd: async () => null },
};
const ONE_TOKEN = {
  value: [{
    pubkey: "AToken123",
    account: { data: { parsed: { info: { mint: MOCK_MINT, tokenAmount: { amount: "1000000", decimals: 9 } } } } },
  }],
};

test("Solana token accounts: a rate-limited host falls through to the second one, without the hosts that refuse the method", async () => {
  const asked: string[] = [];
  const result = await getSvmWalletAssets(OWNER, "solana", {
    rpc: mockRpc({
      getBalance: () => ({ value: 1_000_000_000 }),
      getTokenAccountsByOwner: (endpoint: string) => {
        asked.push(endpoint);
        if (endpoint === SOLANA_RPC) throw new Error("HTTP 429");
        if (endpoint === SOLANA_RPC_ALIAS) return ONE_TOKEN;
        throw new Error("HTTP 403");
      },
    }) as never,
    sources: NO_PRICE_SOURCES,
    fxRate: 1,
    cache: new MemoryCacheStore(),
  });

  assert.ok(result.tokens.some((token) => token.mint === MOCK_MINT));
  assert.ok(!result.errors.some((error) => error.includes("token accounts")), result.errors.join(" | "));
  assert.deepEqual([...new Set(asked)], [SOLANA_RPC, SOLANA_RPC_ALIAS]);
});

test("Solana native balance: the two hosts of the Solana Foundation are not a majority on their own", async () => {
  const result = await getSvmWalletAssets(OWNER, "solana", {
    rpc: mockRpc({
      getBalance: (endpoint: string) => {
        if (endpoint.endsWith(".solana.com")) return { value: 0 };
        throw new Error("HTTP 503");
      },
      getTokenAccountsByOwner: () => ({ value: [] }),
    }) as never,
    sources: NO_PRICE_SOURCES,
    fxRate: 1,
    cache: new MemoryCacheStore(),
  });

  assert.ok(result.errors.some((error) => error.includes("no consensus")), result.errors.join(" | "));
});

test("Solana token accounts: two empty answers from the same operator do not erase a positive cache", async () => {
  const cache = new MemoryCacheStore();
  const options = { sources: NO_PRICE_SOURCES, fxRate: 1, cache };
  await getSvmWalletAssets(OWNER, "solana", {
    ...options,
    rpc: mockRpc({ getBalance: () => ({ value: 0 }), getTokenAccountsByOwner: () => ONE_TOKEN }) as never,
  });

  const result = await getSvmWalletAssets(OWNER, "solana", {
    ...options,
    rpc: mockRpc({
      getBalance: () => ({ value: 0 }),
      getTokenAccountsByOwner: (endpoint: string) => {
        if (endpoint.endsWith(".solana.com")) return { value: [] };
        throw new Error("HTTP 403");
      },
    }) as never,
  });

  assert.ok(result.tokens.some((token) => token.mint === MOCK_MINT));
  assert.ok(result.errors.some((error) => error.includes("empty live response uncorroborated")));
});

test("Solana token accounts: a total failure says why each host failed, without naming it", async () => {
  const result = await getSvmWalletAssets(OWNER, "solana", {
    rpc: mockRpc({
      getBalance: () => ({ value: 1_000_000_000 }),
      getTokenAccountsByOwner: (endpoint: string) => {
        if (endpoint === SOLANA_RPC) throw new Error("HTTP 429");
        if (endpoint === SOLANA_RPC_ALIAS) throw new Error("This operation was aborted");
        throw new Error("RPC error -32010: secret-detail https://rpc.example/key");
      },
    }) as never,
    sources: NO_PRICE_SOURCES,
    fxRate: 1,
    cache: new MemoryCacheStore(),
  });

  const failure = result.errors.find((error) => error.startsWith("token accounts: no data from any RPC endpoint"));
  assert.equal(failure, "token accounts: no data from any RPC endpoint (429, timeout, error, error)");
});

test("Solana NFTs: mint facts do not spend the quota of the hosts that serve token accounts", async () => {
  const asked: string[] = [];
  const nfts = Array.from({ length: 60 }, (_, i) => ({
    pubkey: `Account${i}`,
    account: { data: { parsed: { info: { mint: `NftMint${i}`.padEnd(32, "x"), tokenAmount: { amount: "1", decimals: 0 } } } } },
  }));
  const result = await getSvmWalletAssets(OWNER, "solana", {
    rpc: mockRpc({
      getBalance: () => ({ value: 1_000_000_000 }),
      getTokenAccountsByOwner: () => ({ value: nfts }),
      getAccountInfo: (endpoint: string) => {
        asked.push(endpoint);
        if (endpoint === "https://solana.api.pocket.network") throw new Error("HTTP 503");
        return { value: { data: { parsed: { info: { decimals: 0, supply: "1" } } } } };
      },
    }) as never,
    sources: NO_PRICE_SOURCES,
    fxRate: 1,
    cache: new MemoryCacheStore(),
  });

  assert.equal(result.tokens.length, 0, "every NFT is left out, also when the first host asked is down");
  assert.equal(asked.filter((endpoint) => endpoint.endsWith(".solana.com")).length, 0);
});

test("getSvmWalletAssets prices no further token once the caller has left", async () => {
  const ctrl = new AbortController();
  let asked = 0;
  const none = { getTokenPriceUsd: async () => { if (ctrl.signal.aborted) asked += 1; ctrl.abort(); return null; }, getNativePriceUsd: async () => null };
  const sources = { defillama: none, dexscreener: none, geckoterminal: none, coingecko: none, jupiter: none, onchainV3: none } as never;
  const mint = (i: number) => `7atgF8KQo4wJrD5ATGX7t1V2zVvykPJbFfNeVf1i${String(i).padStart(4, "1").replace(/0/g, "z")}`;
  const value = Array.from({ length: 500 }, (_, i) => ({ pubkey: `acc${i}`, account: { data: { parsed: { info: { mint: mint(i), tokenAmount: { amount: "5000000", decimals: 6 } } } } } }));
  let served = false;
  const rpc = mockRpc({ getBalance: () => ({ value: 1 }), getTokenAccountsByOwner: () => { const first = !served; served = true; return { value: first ? value : [] }; } });
  const result = await getSvmWalletAssets(OWNER, "solana", { rpc: rpc as never, sources, fxRate: 1, signal: ctrl.signal, priceCache: new MemoryPricingCache() });
  assert.equal(asked, 0, "not even the next source of a search already begun");
  assert.ok(result.errors.some((e) => e.startsWith("[DEGRADED] solana pricing stopped")), result.errors.slice(0, 3).join(" | "));
});

test("Solana native balance: one node alone cannot raise it, nor is a balance without agreement kept", async () => {
  const cache = new MemoryCacheStore();
  const scan = (balances: number[]) => {
    const nodes: string[] = [];
    return getSvmWalletAssets(OWNER, "solana", {
      rpc: mockRpc({
        getBalance: (endpoint: string) => {
          if (!nodes.includes(endpoint)) nodes.push(endpoint);
          return { value: balances[Math.min(nodes.indexOf(endpoint), balances.length - 1)] };
        },
        getTokenAccountsByOwner: () => ({ value: [] }),
      }) as never,
      sources: NO_PRICE_SOURCES, fxRate: 1, cache,
    });
  };
  const first = await scan([900_000_000_000, 5_000_000_000, 7_000_000_000, 8_000_000_000, 9_000_000_000, 10_000_000_000, 11_000_000_000]);
  assert.equal(first.native.balance, 5, "the lowest");
  assert.ok(first.errors.some((e) => e.includes("no strict consensus")));
  assert.equal(await cache.get(`native:solana:${OWNER}`), undefined);
  assert.equal((await scan([6_000_000_000])).native.balance, 6);
  const later = await scan([900_000_000_000, 5_000_000_000, 7_000_000_000, 8_000_000_000, 9_000_000_000, 10_000_000_000, 11_000_000_000]);
  assert.equal(later.native.balance, 6, "the last one agreed on");
});

test("Solana: names are asked with the scan's signal, for held tokens, and a mint without a name is not asked again", async (t) => {
  resetSvmMetaCacheForTests();
  const asked: string[] = [];
  t.mock.method(globalThis, "fetch", async () => Response.json({ tokens: [] }));
  const account = (mint: string, amount: string) => ({ pubkey: mint, account: { data: { parsed: { info: { mint, tokenAmount: { amount, decimals: 6 } } } } } });
  const HELD = "HeldMint1111111111111111111111111111111111", EMPTY = "EmptyMint111111111111111111111111111111111", LONG = "LongMint1111111111111111111111111111111111";
  const PEEK = "PeekMint1111111111111111111111111111111111", SHARED = "SharMint1111111111111111111111111111111111";
  const options = {
    rpc: {
      async call(_endpoint: string, method: string, params: unknown[], opts?: { signal?: AbortSignal; timeoutMs?: number }) {
        if (method === "getBalance") return { value: 1 };
        if (method === "getTokenAccountsByOwner") return { value: [account(HELD, "5"), account(EMPTY, "0"), account(LONG, "5"), account(PEEK, "5"), account(SHARED, "5")] };
        if (method !== "getAsset") throw new Error(method);
        asked.push(String(params[0]));
        assert.ok(opts?.signal && opts.timeoutMs);
        return params[0] === LONG ? { content: { metadata: { name: "N".repeat(9_000), symbol: "S".repeat(9_000) }, links: { image: "javascript:alert(1)" } } }
          : params[0] === PEEK ? { content: { metadata: { name: "Peek", symbol: "PEEK" }, links: { image: "https://logs.example/holder.png" } } }
            : params[0] === SHARED ? { content: { metadata: { name: "Shared", symbol: "SHR" }, links: { image: "https://arweave.net/abc" } } } : { content: {} };
      },
    } as never,
    sources: NO_PRICE_SOURCES, fxRate: 1, signal: new AbortController().signal,
  };
  const result = await getSvmWalletAssets(OWNER, "solana", options);
  assert.deepEqual([...new Set(asked)].sort(), [HELD, LONG, PEEK, SHARED].sort());
  const long = result.tokens.find((token) => token.mint === LONG)!;
  assert.ok(long.name.length <= 100 && long.symbol.length <= 40, `${long.name.length} ${long.symbol.length}`);
  assert.equal(long.logoUrl, undefined);
  const logoOf = (mint: string) => result.tokens.find((token) => token.mint === mint)!.logoUrl;
  assert.equal(logoOf(PEEK), undefined, "an address its creator controls would learn who looks at the wallet");
  assert.equal(logoOf(SHARED), "https://arweave.net/abc");
  await getSvmWalletAssets(OWNER, "solana", options);
  assert.equal(asked.length, 4);
});

test("Solana: only the holdings the caller names keep a price a small pool gave", async () => {
  const read = async (lists: { customTokens?: string[]; ownedContracts?: string[] }) => {
    const rpc = mockRpc({ getBalance: () => ({ value: 0 }), getTokenAccountsByOwner: heldAccounts });
    const none = { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null };
    const sources = { defillama: none, geckoterminal: none, coingecko: none, jupiter: none, onchainV3: none, dexscreener: { ...none, getTokenPriceUsd: async () => ({ priceUsd: 9_000, source: "dex", depthUsd: 60 }) } } as never;
    const { tokens } = await getSvmWalletAssets(OWNER, "solana", { rpc: rpc as never, sources, fxRate: 1, priceCache: new MemoryPricingCache(), ...lists });
    return tokens[0]?.valueEur;
  };
  assert.equal(await read({}), null);
  assert.equal(await read({ customTokens: [HELD_MINT] }), 45_000, "no list of holdings: a requested token is one");
  assert.equal(await read({ customTokens: [HELD_MINT], ownedContracts: [] }), null);
  assert.equal(await read({ ownedContracts: [HELD_MINT] }), 45_000);
});
