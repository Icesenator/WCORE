// Run: node --import tsx --test packages/core/src/engines/known-tokens-cache.test.ts
// 2026-12-23 : la liste des jetons d'une adresse est gardée 24 h, et chaque lecture la réécrit. L'ancienne adresse de
// BRETT sur Base, sans aucun code, y restait donc sans fin : son solde illisible marquait toute lecture « incomplète ».
// Seules les adresses déclarées erronées sont oubliées : tout le reste peut avoir été reçu et reste lu.
import { test } from "node:test";
import assert from "node:assert/strict";
import { getEvmWalletAssets, getEvmWalletsAssets } from "./evm.js";
import { _blockCache } from "./evm-balances.js";
import { MemoryCacheStore } from "../cache/memory-cache.js";
import { MemoryPricingCache, type PricingSourceSet } from "../pricing/index.js";
import { EvmRpc } from "../rpc/index.js";
import { getDiscoveryCacheKey } from "../tokens/discovery.js";
import { TOKEN_REGISTRY } from "../tokens/registry.js";
import type { DiscoveredToken } from "../tokens/types.js";

const OWNER = "0x00000000000000000000000000000000000000a1";
const WRONG = "0x768be13bab521ff9adee643c99617b40d9b3e76c";
const UNLISTED = "0x2222222222222222222222222222222222222222"; // connu autrefois, peut-être détenu
const RECEIVED = "0x3333333333333333333333333333333333333333";
const KNOWN = TOKEN_REGISTRY.BASE!.find((t) => t.symbol === "BRETT")!.contract.toLowerCase();
const HEAD = 40_000_000;
const DAY_MS = 86_400_000;

const sources: PricingSourceSet = {
  defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null },
  dexscreener: { getTokenPriceUsd: async () => null },
  geckoterminal: { getTokenPriceUsd: async () => null },
  coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
  jupiter: { getTokenPriceUsd: async () => null },
  onchainV3: { getTokenPriceUsd: async () => null },
};

/** Faux nœud : note chaque contrat interrogé, seul ou dans un appel groupé. */
function fakeNode() {
  const asked: string[] = [];
  const reply = (req: { id: number; method: string; params: unknown[] }) => {
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id: req.id, result });
    if (req.method === "eth_chainId") return ok("0x2105");
    if (req.method === "eth_blockNumber") return ok(`0x${HEAD.toString(16)}`);
    if (req.method === "eth_getBalance") return ok("0x0");
    if (req.method === "eth_getLogs") return ok([]);
    if (req.method === "eth_call") asked.push(JSON.stringify(req.params[0]).toLowerCase());
    return { jsonrpc: "2.0", id: req.id, error: { code: 3, message: "execution reverted" } };
  };
  const fetchImpl = (async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    return new Response(JSON.stringify(Array.isArray(body) ? body.map(reply) : reply(body)), { status: 200 });
  }) as unknown as typeof fetch;
  return { rpc: new EvmRpc(fetchImpl), reads: (contract: string) => asked.some((call) => call.includes(contract.slice(2))) };
}

const options = (rpc: EvmRpc, cache: MemoryCacheStore) => {
  _blockCache.clear();
  return { rpc, cache, sources, sharedPriceCache: new MemoryPricingCache(), fxRate: 1, forceRefresh: true };
};
const engines: Record<string, (rpc: EvmRpc, cache: MemoryCacheStore) => Promise<unknown>> = {
  "une adresse": (rpc, cache) => getEvmWalletAssets(OWNER, "BASE", options(rpc, cache)),
  "lot": (rpc, cache) => getEvmWalletsAssets([OWNER], "BASE", options(rpc, cache)),
};

for (const [name, read] of Object.entries(engines)) {
  test(`${name} : une adresse connue erronée n'est plus lue, tout le reste de la mémoire l'est encore`, async () => {
    const cache = new MemoryCacheStore();
    const key = getDiscoveryCacheKey(OWNER, "BASE");
    await cache.set(key, [
      { contract: WRONG, symbol: "BRETT", name: "Brett", decimals: 18, source: "registry" },
      { contract: UNLISTED, symbol: "OLD", name: "Once known", decimals: 18, source: "registry" },
      { contract: RECEIVED, symbol: "RCV", name: "Received", decimals: 18, source: "logs" },
    ] satisfies DiscoveredToken[], DAY_MS);
    await cache.set(`${key}:block`, HEAD - 10, DAY_MS);

    const node = fakeNode();
    await read(node.rpc, cache);
    assert.ok(node.reads(KNOWN), "le contrat connu d'aujourd'hui est lu");
    assert.ok(node.reads(RECEIVED), "le jeton trouvé par la recherche est lu");
    assert.ok(node.reads(UNLISTED), "un jeton sorti de la liste sans être déclaré erroné est lu");
    assert.ok(!node.reads(WRONG), "l'adresse erronée n'est plus lue");

    const kept = (await cache.get<DiscoveredToken[]>(key))!.map((t) => t.contract.toLowerCase());
    assert.ok([RECEIVED, KNOWN, UNLISTED].every((contract) => kept.includes(contract)));
    assert.ok(!kept.includes(WRONG), "ni gardé en mémoire pour la lecture suivante");
  });
}
