// Run: node --import tsx --test packages/core/src/engines/hosted-explorer.test.ts
// 2026-12-23 : un jeton reçu il y a longtemps n'est connu que de l'explorateur de la chaîne, un jeton reçu à
// l'instant que de la recherche dans les blocs récents. Une lecture doit rendre les deux.
import { test } from "node:test";
import assert from "node:assert/strict";
import { getEvmWalletAssets, getEvmWalletsAssets } from "./evm.js";
import { _blockCache } from "./evm-balances.js";
import { MemoryCacheStore } from "../cache/memory-cache.js";
import { getChain } from "../chains/index.js";
import { MemoryPricingCache, type PricingSourceSet } from "../pricing/index.js";
import { EvmRpc } from "../rpc/index.js";
import { getDiscoveryCacheKey } from "../tokens/discovery.js";
import { resetBlockscoutExplorerStateForTests } from "../tokens/explorer-discovery.js";

const OWNER = "0x00000000000000000000000000000000000000a1";
const OLD = "0x2222222222222222222222222222222222222222";
const RECENT = "0x3333333333333333333333333333333333333333";
const METIS_NATIVE = "0xdeaddeaddeaddeaddeaddeaddeaddeaddead0000";
const HEAD = 20_000_000;

const sources: PricingSourceSet = {
  defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null },
  dexscreener: { getTokenPriceUsd: async () => null },
  geckoterminal: { getTokenPriceUsd: async () => null },
  coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
  jupiter: { getTokenPriceUsd: async () => null },
  onchainV3: { getTokenPriceUsd: async () => null },
};

function fakeNode(logsFail = false) {
  const asked: string[] = [];
  const reply = (req: { id: number; method: string; params: unknown[] }) => {
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id: req.id, result });
    if (req.method === "eth_chainId") return ok(`0x${Number(getChain("METIS")!.CHAIN!.CHAIN_ID).toString(16)}`);
    if (req.method === "eth_blockNumber") return ok(`0x${HEAD.toString(16)}`);
    if (req.method === "eth_getBalance") return ok("0x0");
    if (req.method === "eth_getLogs" && !logsFail) return ok([{ address: RECENT, topics: [] }]);
    if (req.method === "eth_call") asked.push(JSON.stringify(req.params[0]).toLowerCase());
    return { jsonrpc: "2.0", id: req.id, error: { code: -32005, message: "limit exceeded" } };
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
const engines: Record<string, (rpc: EvmRpc, cache: MemoryCacheStore) => Promise<string[]>> = {
  "une adresse": async (rpc, cache) => (await getEvmWalletAssets(OWNER, "METIS", options(rpc, cache))).errors,
  "lot": async (rpc, cache) => (await getEvmWalletsAssets([OWNER], "METIS", options(rpc, cache))).wallets[0]!.assets.errors,
};

/** Remplace le réseau par l'explorateur de Metis, et par lui seul. */
async function withExplorer<T>(run: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  resetBlockscoutExplorerStateForTests();
  globalThis.fetch = (async (url: string | URL | Request) => {
    if (!String(url).startsWith("https://andromeda-explorer.metis.io/api?")) return new Response("{}", { status: 404 });
    const item = (contractAddress: string, symbol: string) => ({ contractAddress, symbol, name: `${symbol} token`, decimals: "18", type: "ERC-20" });
    return new Response(JSON.stringify({ status: "1", message: "OK", result: [item(OLD, "OLD"), item(METIS_NATIVE, "METIS")] }), { status: 200 });
  }) as typeof fetch;
  try { return await run(); } finally { globalThis.fetch = real; }
}

for (const [name, read] of Object.entries(engines)) {
  const cursor = (cache: MemoryCacheStore) => cache.get<number>(`${getDiscoveryCacheKey(OWNER, "METIS")}:block`);

  test(`${name} : le jeton ancien vient de l'explorateur, le récent des blocs, la monnaie de la chaîne n'est pas comptée deux fois`, async () => {
    const cache = new MemoryCacheStore(), node = fakeNode();
    await withExplorer(() => read(node.rpc, cache));
    assert.deepEqual([node.reads(OLD), node.reads(RECENT), node.reads(METIS_NATIVE)], [true, true, false]);
    assert.ok((await cursor(cache))! > 0, "la recherche dans les blocs est bien notée");
  });

  test(`${name} : la recherche dans les blocs échoue, l'explorateur ne la fait pas passer pour faite`, async () => {
    const cache = new MemoryCacheStore(), node = fakeNode(true);
    const errors = await withExplorer(() => read(node.rpc, cache));
    assert.ok(node.reads(OLD));
    assert.ok(errors.some((e) => e.includes("limit exceeded")), errors.join(" | "));
    assert.equal(await cursor(cache), undefined);
  });
}
