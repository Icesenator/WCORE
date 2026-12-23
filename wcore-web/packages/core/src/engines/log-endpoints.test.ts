// Run: node --import tsx --test packages/core/src/engines/log-endpoints.test.ts
// P1-DATA-DISCOVERY-DEGRADED (2026-12-22) : nœuds réservés à eth_getLogs (RPC.LOG_ENDPOINTS), pour les
// chaînes dont les nœuds refusent la recherche de jetons, ou dont un seul l'accepte. Ils passent avant ceux
// de la chaîne pour cette recherche et ne servent à rien d'autre. Plusieurs répondent une liste vide, sans
// erreur, pour un bloc qu'ils n'ont pas encore : un nœud en retard ne doit jamais faire sauter un jeton.
import { test } from "node:test";
import assert from "node:assert/strict";
import { getEvmWalletAssets, getEvmWalletsAssets } from "./evm.js";
import { _blockCache } from "./evm-balances.js";
import { effectiveLogScanWindow } from "./evm-types.js";
import { MemoryCacheStore } from "../cache/memory-cache.js";
import { chainList, getChain } from "../chains/index.js";
import { MemoryPricingCache, type PricingSourceSet } from "../pricing/index.js";
import { EvmRpc, getLogScanEndpoints, LOG_HEAD_MARGIN_BLOCKS } from "../rpc/index.js";
import { getDiscoveryCacheKey } from "../tokens/discovery.js";
import { LOG_PAGINATION_MAX_CHUNKS_PER_DIRECTION, resolveLogPagination } from "../tokens/log-pagination.js";

const OWNER = "0x00000000000000000000000000000000000000a1";
const TOKEN = "0x1111111111111111111111111111111111111111";
const HEAD = 140_000_000;
const OWN = getChain("BSC")!.RPC!.ENDPOINTS as string[];
const [FIRST = "https://absent-1", SECOND = "https://absent-2"] = (getChain("BSC")!.RPC!.LOG_ENDPOINTS ?? []) as string[];
const hex = (n: number) => `0x${n.toString(16)}`;

interface Node { head: number; chainId?: number; refusesLogs?: boolean; down?: boolean }
interface Call { endpoint: string; method: string; to?: string }

/** Faux réseau : chaque nœud a sa propre tête et répond sans erreur, avec ce qu'il connaît, au-delà. */
function fakeNet(nodes: Record<string, Node>, transferBlock = 0) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: { body: string }) => {
    const node = nodes[url];
    const reply = (req: { id: number; method: string; params: unknown[] }) => {
      const p = req.params[0] as Record<string, string>;
      calls.push({ endpoint: url, method: req.method, to: p?.to?.toLowerCase() });
      const ok = (result: unknown) => ({ jsonrpc: "2.0", id: req.id, result });
      const fail = (message: string) => ({ jsonrpc: "2.0", id: req.id, error: { code: -32005, message } });
      if (req.method === "eth_chainId") return ok(hex(node!.chainId ?? 56));
      if (req.method === "eth_blockNumber") return ok(hex(node!.head));
      if (req.method === "eth_getBalance") return ok("0x0");
      if (req.method !== "eth_getLogs") return fail("execution reverted");
      if (node!.refusesLogs) return fail("limit exceeded");
      const known = transferBlock <= node!.head && transferBlock >= parseInt(p.fromBlock!, 16) && transferBlock <= parseInt(p.toBlock!, 16);
      return ok(known ? [{ address: TOKEN, topics: [] }] : []);
    };
    if (!node || node.down) throw new Error("fetch failed");
    const body = JSON.parse(init.body);
    return new Response(JSON.stringify(Array.isArray(body) ? body.map(reply) : reply(body)), { status: 200 });
  }) as unknown as typeof fetch;
  return { rpc: new EvmRpc(fetchImpl), calls };
}

const sources: PricingSourceSet = {
  defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null },
  dexscreener: { getTokenPriceUsd: async () => null },
  geckoterminal: { getTokenPriceUsd: async () => null },
  coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => null },
  jupiter: { getTokenPriceUsd: async () => null },
  onchainV3: { getTokenPriceUsd: async () => null },
};
const refusing = (head: number) => Object.fromEntries(OWN.map((url) => [url, { head, refusesLogs: true }]));
const readsToken = (calls: Call[]) => calls.some((c) => c.method === "eth_call" && c.to === TOKEN);

type Read = (net: ReturnType<typeof fakeNet>, cache: MemoryCacheStore, logBlockRange?: number) => Promise<string[]>;
const options = (net: ReturnType<typeof fakeNet>, cache: MemoryCacheStore, logBlockRange?: number) => {
  _blockCache.clear();
  // forceRefresh : sans le raccourci « adresse vide » de dix minutes entre deux lectures du test.
  return { rpc: net.rpc, cache, sources, sharedPriceCache: new MemoryPricingCache(), fxRate: 1, forceRefresh: true, logBlockRange };
};
const engines: Record<string, Read> = {
  "une adresse": async (net, cache, range) => (await getEvmWalletAssets(OWNER, "BSC", options(net, cache, range))).errors,
  "lot": async (net, cache, range) => (await getEvmWalletsAssets([OWNER], "BSC", options(net, cache, range))).wallets[0]!.assets.errors,
};

for (const [name, read] of Object.entries(engines)) {
  const cursor = (cache: MemoryCacheStore) => cache.get<number>(`${getDiscoveryCacheKey(OWNER, "BSC")}:block`);

  test(`${name} : les nœuds de la chaîne refusent, le nœud réservé répond, le jeton est trouvé sans erreur`, async () => {
    const net = fakeNet({ ...refusing(HEAD), [FIRST]: { head: HEAD }, [SECOND]: { head: HEAD } }, HEAD - 4_000);
    const errors = await read(net, new MemoryCacheStore());
    assert.deepEqual(errors.filter((e) => e.includes("limit exceeded") || e.startsWith("[logs]")), []);
    assert.ok(readsToken(net.calls), "le jeton est trouvé");
    assert.deepEqual([...new Set(net.calls.filter((c) => c.method === "eth_getLogs").map((c) => c.endpoint))], [FIRST], "un seul nœud est interrogé");
    const reserved = net.calls.filter((c) => c.endpoint === FIRST || c.endpoint === SECOND);
    assert.deepEqual(reserved.filter((c) => !["eth_blockNumber", "eth_chainId", "eth_getLogs"].includes(c.method)), [], "jamais un solde ni un contrat");
  });

  test(`${name} : un nœud en retard qui répond « rien » ne fait pas sauter le jeton`, async () => {
    const late = HEAD - 10;
    const transfer = HEAD - 5; // reçu dans les blocs que le nœud réservé n'a pas encore
    const cache = new MemoryCacheStore();
    const before = fakeNet({ ...refusing(HEAD), [FIRST]: { head: late } }, transfer);
    await read(before, cache);
    assert.ok(!readsToken(before.calls), "le nœud en retard ne pouvait pas le connaître");
    const saved = await cursor(cache);
    assert.ok(saved !== undefined && saved <= late, `curseur ${saved}, tête du nœud ${late}`);

    const after = fakeNet({ ...refusing(HEAD + 5_000), [FIRST]: { head: HEAD + 5_000 } }, transfer);
    await read(after, cache);
    assert.ok(readsToken(after.calls), "le jeton est trouvé à la lecture suivante");
  });

  test(`${name} : tous les nœuds refusent, l'erreur est visible et le curseur ne bouge pas`, async () => {
    const cache = new MemoryCacheStore();
    const errors = await read(fakeNet(refusing(HEAD)), cache);
    assert.ok(errors.some((e) => e.includes("limit exceeded")), errors.join(" | "));
    assert.equal(await cursor(cache), undefined);
  });

  test(`${name} : une recherche approfondie plus large que le budget lit les blocs récents, pas les plus anciens`, async () => {
    const net = fakeNet({ ...refusing(HEAD), [FIRST]: { head: HEAD } }, HEAD - 1_000);
    await read(net, new MemoryCacheStore(), 200_000);
    assert.ok(readsToken(net.calls));
  });
}

const scanEndpoints = (nodes: Record<string, Node>, chain = "BSC", toBlock = hex(HEAD)) => {
  const net = fakeNet(nodes);
  return getLogScanEndpoints(chain, OWN, toBlock, { rpc: net.rpc }).then((endpoints) => ({ endpoints, calls: net.calls }));
};

test("ordre : nœuds réservés à jour, puis ceux de la chaîne", async () => {
  const { endpoints } = await scanEndpoints({ [FIRST]: { head: HEAD }, [SECOND]: { head: HEAD - LOG_HEAD_MARGIN_BLOCKS } });
  assert.deepEqual(endpoints, [FIRST, SECOND, ...OWN]);
});

test("un nœud réservé trop en retard, muet ou d'une autre chaîne est écarté", async () => {
  const late = await scanEndpoints({ [FIRST]: { head: HEAD - LOG_HEAD_MARGIN_BLOCKS - 1 }, [SECOND]: { head: HEAD, down: true } });
  assert.deepEqual(late.endpoints, OWN);
  const [ronin] = getChain("RONIN")!.RPC!.LOG_ENDPOINTS as string[];
  assert.deepEqual((await scanEndpoints({ [ronin!]: { head: HEAD, chainId: 56 } }, "RONIN")).endpoints, OWN);
});

test("sans nœud réservé, ou sans tête connue, rien ne change et rien n'est demandé", async () => {
  for (const { endpoints, calls } of [await scanEndpoints({}, "OPTIMISM"), await scanEndpoints({}, "BSC", "latest")]) {
    assert.deepEqual([endpoints, calls.length], [OWN, 0]);
  }
});

test("configuration : nœuds en https, absents de la liste de la chaîne, fenêtre tenue en une lecture", () => {
  const reserved = chainList.filter((c) => c.RPC?.LOG_ENDPOINTS);
  assert.deepEqual(reserved.map((c) => c.key).sort(), ["AVALANCHE", "BSC", "CELO", "ETHEREUM", "FANTOM", "LINEA", "ROBINHOOD_CHAIN", "RONIN", "SCROLL", "UNICHAIN"]);
  for (const chain of reserved) {
    const urls = chain.RPC!.LOG_ENDPOINTS as string[];
    assert.ok(urls.length > 0 && urls.every((url) => url.startsWith("https://") && !chain.RPC!.ENDPOINTS!.includes(url)), chain.key);
    // Sans pagination, le curseur avancerait même après un refus, ou au-delà de la tête d'un nœud en retard.
    const { paginate, chunkSize } = resolveLogPagination(chain.key);
    assert.ok(paginate, chain.key);
    assert.ok(effectiveLogScanWindow(chain as never, undefined) <= LOG_PAGINATION_MAX_CHUNKS_PER_DIRECTION * chunkSize!, chain.key);
  }
});
