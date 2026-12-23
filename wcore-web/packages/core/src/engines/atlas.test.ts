import { test } from "node:test";
import assert from "node:assert/strict";
import { WEB_ONLY_CHAIN_KEYS, isAtlasBalanceChain, isRetiredChain } from "@wcore/shared";
import { chainList, getChain } from "../chains/index.js";
import { MemoryPricingCache, type PricingSourceSet } from "../pricing/index.js";
import { getAtlasWalletAssets, sumByAsset } from "./atlas.js";
import { getWalletAssets } from "./dispatch.js";
import { getEvmWalletAssets } from "./evm.js";
import { refreshDynamicRpcEndpoints } from "../rpc/endpoints.js";

// Adresse fictive : aucun compte réel dans les tests.
const ACCOUNT = "0x00000000000000000000000000000000000000a7";
const FX = 0.9; // 1 USD = 0.9 EUR

function rpcFetch(body: unknown, status = 200) {
  const calls: { url: string; body: unknown }[] = [];
  const impl: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  return { impl, calls };
}

// Prix fixés par identifiant DefiLlama : la cascade ne sort jamais sur le réseau.
function stubSources(prices: Record<string, number>): PricingSourceSet {
  const none = async () => null;
  return {
    defillama: { getNativePriceUsd: async (_t, id) => (id && prices[id] != null ? { priceUsd: prices[id]!, source: "llama-native" } : null), getTokenPriceUsd: none },
    coingecko: { getNativePriceUsd: none, getTokenPriceUsd: none },
    dexscreener: { getTokenPriceUsd: none },
    geckoterminal: { getTokenPriceUsd: none },
    jupiter: { getTokenPriceUsd: none },
    onchainV3: { getTokenPriceUsd: none },
  } as unknown as PricingSourceSet;
}

test("Zero ATLAS (33003) est une chaîne propre au site, hors du ZERO Network retiré", () => {
  const chain = getChain("ZERO_ATLAS");
  assert.ok(chain);
  assert.equal(chain.vm, "EVM");
  assert.equal(chain.CHAIN?.CHAIN_ID, 33003);
  assert.equal(chain.CHAIN?.NATIVE_SYMBOL, "ZRO");
  assert.equal(chain.CHAIN?.NATIVE_LLAMA_ID, "coingecko:layerzero");
  assert.equal(isAtlasBalanceChain(chain), true);
  // Aucun RPC : celui de la zone ne renvoie aucun solde.
  assert.equal(chain.RPC?.ENDPOINTS, undefined);
  assert.deepEqual([...WEB_ONLY_CHAIN_KEYS], ["ZERO_ATLAS"]);
  for (const id of ["ZERO_ATLAS", "zero_atlas", "33003"]) assert.equal(isRetiredChain(id), false, id);
  assert.equal(getChain("ZERO"), undefined);
  assert.equal(chainList.filter((c) => Number(c.CHAIN?.CHAIN_ID) === 33003).length, 1);
  assert.equal(chainList.filter((c) => isAtlasBalanceChain(c)).map((c) => c.key).join(), "ZERO_ATLAS");
});

test("les soldes sont sommés exactement, toutes places confondues", () => {
  const totals = sumByAsset([
    { place: "cross", asset: "USDT", total: "0.609011929843" },
    { place: "isolated", asset: "USDT", total: "1.662293527657" },
    { place: "staked", asset: "ZRO", total: "1500" },
    { place: "cross", asset: "ZRO", total: "0.000000000001" },
  ]);
  assert.equal(totals.get("USDT"), 2.2713054575);
  assert.equal(totals.get("ZRO"), 1500.000000000001);
});

test("le scan lit atlas.getBalances, valorise ZRO, USDT et XAUT, jamais par RPC", async () => {
  const { impl, calls } = rpcFetch({ jsonrpc: "2.0", id: 1, result: [
    { place: "staked", asset: "ZRO", assetId: 0, total: "1000", available: "1000", held: "0" },
    { place: "cross", asset: "ZRO", assetId: 0, total: "500", available: "500", held: "0" },
    { place: "cross", asset: "USDT", assetId: 1, total: "25000", available: "24850", held: "150" },
    { place: "isolated", symbol: "HYPEUSDT-PERP", asset: "USDT", assetId: 1, total: "500", available: "500", held: "0" },
    { place: "cross", asset: "XAUT", assetId: 2, total: "0.5", available: "0.5", held: "0" },
    { place: "cross", asset: "BTC", assetId: 3, total: "0.1", available: "0.1", held: "0" },
    { place: "cross", asset: "ETH", assetId: 4, total: "0", available: "0", held: "0" },
  ] });
  const assets = await getAtlasWalletAssets(ACCOUNT, "zero_atlas", {
    fetchImpl: impl,
    fxRate: FX,
    sources: stubSources({ "coingecko:layerzero": 0.6, "coingecko:tether": 1, "coingecko:tether-gold": 4000 }),
    sharedPriceCache: new MemoryPricingCache(),
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "https://api.atlas.layerzero.network/account/rpc");
  assert.deepEqual(calls[0]!.body, { jsonrpc: "2.0", id: 1, method: "atlas.getBalances", params: { accountAddress: ACCOUNT } });

  assert.equal(assets.chain, "zero_atlas");
  assert.equal(assets.native.symbol, "ZRO");
  assert.equal(assets.native.balance, 1500);
  assert.equal(assets.native.valueEur, 810); // 1500 × 0,6 USD × 0,9
  const bySymbol = Object.fromEntries(assets.tokens.map((t) => [t.symbol, t]));
  assert.equal(bySymbol.USDT?.balance, 25500);
  assert.equal(bySymbol.USDT?.valueEur, 22950);
  assert.equal(bySymbol.XAUT?.valueEur, 1800);
  assert.equal(bySymbol.BTC?.priceEur, null, "sous-jacent de perp sans encaisse : jamais valorisé");
  assert.equal(bySymbol.ETH, undefined, "solde nul : absent");
  assert.equal(bySymbol.USDT?.contract, "atlas:USDT");
  assert.equal(assets.totalValueEur, 810 + 22950 + 1800);
  assert.ok(assets.errors.some((e) => e.startsWith("BTC price:")));
});

test("un compte inconnu d'ATLAS (-12015) est un portefeuille vide, sans erreur", async () => {
  const { impl } = rpcFetch({ jsonrpc: "2.0", id: 1, error: { code: -12015, message: "Unknown account" } });
  const assets = await getAtlasWalletAssets(ACCOUNT, "ZERO_ATLAS", { fetchImpl: impl, fxRate: FX, sources: stubSources({ "coingecko:layerzero": 0.6 }), sharedPriceCache: new MemoryPricingCache() });
  assert.equal(assets.native.balance, 0);
  assert.equal(assets.tokens.length, 0);
  assert.equal(assets.totalValueEur, 0);
  assert.deepEqual(assets.errors, []);
});

test("une lecture ATLAS en échec est une erreur, jamais un solde nul", async () => {
  const opts = (impl: typeof fetch) => ({ fetchImpl: impl, fxRate: FX, sources: stubSources({}), sharedPriceCache: new MemoryPricingCache() });
  // Codes locaux seulement : le texte renvoyé par ATLAS (qui peut reprendre l'adresse) n'est jamais recopié.
  const echoed = rpcFetch({ jsonrpc: "2.0", id: 1, error: { code: -20003, message: `Service unavailable for ${ACCOUNT}` } }).impl;
  await assert.rejects(getAtlasWalletAssets(ACCOUNT, "ZERO_ATLAS", opts(echoed)), (error: Error) => error.message === "atlas.getBalances: error -20003");
  await assert.rejects(getAtlasWalletAssets(ACCOUNT, "ZERO_ATLAS", opts(rpcFetch({}, 503).impl)), /^Error: atlas\.getBalances: HTTP 503$/);
  await assert.rejects(getAtlasWalletAssets(ACCOUNT, "ZERO_ATLAS", opts(rpcFetch({ jsonrpc: "2.0", id: 1, error: { code: "x", message: "Invalid params" } }).impl)), /^Error: atlas\.getBalances: error unknown$/);
  const down: typeof fetch = async () => { throw new TypeError(`fetch failed ${ACCOUNT}`); };
  await assert.rejects(getAtlasWalletAssets(ACCOUNT, "ZERO_ATLAS", opts(down)), /^Error: atlas\.getBalances: network error$/);
  // Plus de 12 décimales : hors contrat, refusé plutôt que tronqué (un petit solde ne devient jamais 0).
  await assert.rejects(getAtlasWalletAssets(ACCOUNT, "ZERO_ATLAS", opts(rpcFetch({ jsonrpc: "2.0", id: 1, result: [{ place: "cross", asset: "USDT", total: "0.0000000000001" }] }).impl)), /invalid balance row/);
  await assert.rejects(getAtlasWalletAssets(ACCOUNT, "ZERO_ATLAS", opts(rpcFetch({ jsonrpc: "2.0", id: 1, result: { rows: [] } }).impl)), /invalid response/);
  await assert.rejects(getAtlasWalletAssets(ACCOUNT, "ZERO_ATLAS", opts(rpcFetch({ jsonrpc: "2.0", id: 1, result: [{ asset: "USDT", total: "1e3" }] }).impl)), /invalid balance row/);
  await assert.rejects(getAtlasWalletAssets("not-an-address", "ZERO_ATLAS", opts(rpcFetch({ jsonrpc: "2.0", id: 1, result: [] }).impl)), /invalid ATLAS account address/);
});

test("des contrats demandés restent « unknown » ; le mode strict ne rend aucun jeton ATLAS", async () => {
  const { impl } = rpcFetch({ jsonrpc: "2.0", id: 1, result: [{ place: "cross", asset: "USDT", assetId: 1, total: "10" }] });
  const contract = "0x00000000000000000000000000000000000000b2";
  const assets = await getAtlasWalletAssets(ACCOUNT, "ZERO_ATLAS", {
    fetchImpl: impl, fxRate: FX, sources: stubSources({}), sharedPriceCache: new MemoryPricingCache(),
    customTokens: [contract], strictTokens: true,
  });
  assert.deepEqual(assets.tokens, []);
  assert.equal(assets.totalValueEur, 0);
  assert.deepEqual(assets.requestedTokens, [{ contract, status: "unknown", reason: "ATLAS has no token contracts" }]);
});

test("dispatch envoie ZERO_ATLAS au moteur ATLAS ; les chemins RPC EVM la refusent", async () => {
  const previous = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    urls.push(u);
    if (u.endsWith("/account/rpc")) {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -12015, message: "Unknown account" } }), { status: 200 });
    }
    throw new Error(`réseau interdit : ${u} ${String(init?.body ?? "")}`);
  }) as typeof fetch;
  try {
    const assets = await getWalletAssets(ACCOUNT, "zero_atlas", { fxRate: FX, sharedPriceCache: new MemoryPricingCache() });
    assert.equal(assets.chain, "zero_atlas");
    assert.equal(assets.native.balance, 0);
    await assert.rejects(getEvmWalletAssets(ACCOUNT, "ZERO_ATLAS", { fxRate: FX }), /ATLAS chain is not scanned by RPC/);
    assert.deepEqual(await refreshDynamicRpcEndpoints("ZERO_ATLAS"), []);
    assert.deepEqual(urls, ["https://api.atlas.layerzero.network/account/rpc"], "un compte vide ne coûte qu'un appel, aucun RPC");
  } finally {
    globalThis.fetch = previous;
  }
});

test("un prix ATLAS repris du cache périmé reste marqué périmé (STALE_IS_NOT_FRESH)", async () => {
  const { impl } = rpcFetch({ jsonrpc: "2.0", id: 1, result: [{ place: "staked", asset: "ZRO", assetId: 0, total: "100" }] });
  const cache = new MemoryPricingCache();
  const observedAt = Date.now() - 2 * 60 * 60 * 1000; // 2 h : au-delà de la fraîcheur, en deçà du repli maximal
  cache.setPrice("native@zero_atlas:zro", { priceEur: 0.5, ts: observedAt, source: "llama-native", symbol: "ZRO" });
  const assets = await getAtlasWalletAssets(ACCOUNT, "ZERO_ATLAS", { fetchImpl: impl, fxRate: FX, sources: stubSources({}), sharedPriceCache: cache });
  assert.equal(assets.native.priceEur, 0.5);
  assert.equal(assets.native.valueEur, 50);
  assert.equal(assets.native.priceStale, true);
  assert.equal(assets.native.priceTs, observedAt);
});

test("un prix unitaire garde sa précision, il n'est pas arrondi au centime", async () => {
  const { impl } = rpcFetch({ jsonrpc: "2.0", id: 1, result: [
    { place: "staked", asset: "ZRO", assetId: 0, total: "1000", available: "1000", held: "0" },
    { place: "cross", asset: "USDT", assetId: 1, total: "1000", available: "1000", held: "0" },
  ] });
  const assets = await getAtlasWalletAssets(ACCOUNT, "zero_atlas", {
    fetchImpl: impl,
    fxRate: 1,
    sources: stubSources({ "coingecko:layerzero": 0.0043, "coingecko:tether": 0.9987 }),
    sharedPriceCache: new MemoryPricingCache(),
  });

  assert.equal(assets.native.priceEur, 0.0043);
  assert.equal(assets.native.valueEur, 4.3);
  assert.equal(assets.tokens[0]?.priceEur, 0.9987);
  assert.equal(assets.tokens[0]?.valueEur, 998.7);
});
