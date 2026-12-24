// Run: node --import tsx --test packages/core/src/engines/failed-search.test.ts
// P1-DATA-BALCACHE-ERREURS (2026-12-22): a token search that every node refused was forgotten by the next reading,
// in two ways. The one-hour shortcut (no new token: serve the last balances) dropped the errors of the search it
// relied on, and the cursor moved past blocks nobody had searched. Both made an incomplete reading look clean.
// A cursor that stays behind must not widen the search beyond what the nodes accept either: it would never catch up.
// P1-DATA-REPRISE-RECHERCHE (2026-12-23): blocks older than the usual window were skipped without a word whenever two
// readings were further apart than that window. The search now starts again right after the cursor, in pieces.
import { test } from "node:test";
import assert from "node:assert/strict";
import { getEvmWalletAssets, getEvmWalletsAssets } from "./evm.js";
import { _blockCache } from "./evm-balances.js";
import { MemoryCacheStore } from "../cache/memory-cache.js";
import { getDiscoveryCacheKey } from "../tokens/discovery.js";
import { getChain } from "../chains/index.js";
import { MemoryPricingCache, type PricingSourceSet } from "../pricing/index.js";
import { EvmRpc } from "../rpc/index.js";

const OWNER = "0x00000000000000000000000000000000000000a1";
const OTHER = "0x00000000000000000000000000000000000000a2";
const TOKEN = "0x1111111111111111111111111111111111111111";
// No explorer: the logs are the only search. The nodes of CAPPED bound it (RPC.MAX_LOG_RANGE), and it has no watchlist
// (CHAIN has one: a node that refuses every contract makes its readings partial, and those are not kept).
const CHAIN = "SONIC";
const CAPPED = "CITREA";
const MAX_RANGE = Number(getChain(CAPPED)!.RPC!.MAX_LOG_RANGE);
const HEAD = 60_000_000;
const hex = (n: number) => `0x${n.toString(16)}`;

interface Net { head: number; refusesLogs?: boolean; refusedWallet?: string; refusedBlock?: number; transferBlock?: number; chain?: string; maxRange?: number }

/** Every node of the chain answers the same way, and knows one transfer of TOKEN to the wallet. */
function network({ head, refusesLogs = false, refusedWallet, refusedBlock = -1, transferBlock = 0, chain = CHAIN, maxRange = chain === CAPPED ? MAX_RANGE : Infinity }: Net) {
  const read = new Set<string>();
  const oldest = new Map<string, number>();
  const fetchImpl = (async (_url: string, init: { body: string }) => {
    const reply = (req: { id: number; method: string; params: unknown[] }) => {
      const p = req.params[0] as Record<string, string>;
      const ok = (result: unknown) => ({ jsonrpc: "2.0", id: req.id, result });
      const fail = (message: string) => ({ jsonrpc: "2.0", id: req.id, error: { code: -32005, message } });
      if (req.method === "eth_chainId") return ok(hex(Number(getChain(chain)!.CHAIN!.CHAIN_ID)));
      if (req.method === "eth_blockNumber") return ok(hex(head));
      if (req.method === "eth_getBalance") return ok(hex(1e18));
      if (req.method === "eth_call") { read.add(String(p.to).toLowerCase()); return fail("execution reverted"); }
      if (req.method !== "eth_getLogs" || refusesLogs) return fail("limit exceeded");
      const [from, to] = [parseInt(p.fromBlock!, 16), parseInt(p.toBlock!, 16)];
      const wallet = `0x${(p.topics as unknown as Array<string | null>).slice(1).find(Boolean)!.slice(-40)}`;
      oldest.set(wallet, Math.min(oldest.get(wallet) ?? Infinity, from));
      if (wallet === refusedWallet) return fail("limit exceeded");
      if (to - from + 1 > maxRange) return fail("block range too large");
      if (refusedBlock >= from && refusedBlock <= to) return fail("limit exceeded");
      const inside = transferBlock >= from && transferBlock <= to;
      return ok(inside ? [{ address: TOKEN, topics: [] }] : []);
    };
    const body = JSON.parse(init.body);
    return new Response(JSON.stringify(Array.isArray(body) ? body.map(reply) : reply(body)), { status: 200 });
  }) as unknown as typeof fetch;
  return { chain, rpc: new EvmRpc(fetchImpl), findsToken: () => read.has(TOKEN), oldestBlockAsked: (wallet: string) => oldest.get(wallet) };
}

const none = { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => 1 };
const sources = { defillama: none, dexscreener: none, geckoterminal: none, coingecko: none, jupiter: none, onchainV3: none } as PricingSourceSet;

type Read = (net: ReturnType<typeof network>, cache: MemoryCacheStore, forceRefresh?: boolean) => Promise<string[]>;
const options = (net: ReturnType<typeof network>, cache: MemoryCacheStore, forceRefresh = false) => {
  _blockCache.clear();
  return { rpc: net.rpc, cache, sources, sharedPriceCache: new MemoryPricingCache(), fxRate: 1, forceRefresh };
};
const ENGINES: Array<[string, Read]> = [
  ["one address", async (net, ...rest) => (await getEvmWalletAssets(OWNER, net.chain, options(net, ...rest))).errors],
  ["batch", async (net, ...rest) => (await getEvmWalletsAssets([OWNER], net.chain, options(net, ...rest))).wallets[0]!.assets.errors],
];
const refused = (errors: string[]) => errors.some((e) => e.includes("limit exceeded"));
const shortcut = (errors: string[]) => errors.some((e) => e.startsWith("[BAL_CACHE]"));

for (const [name, read] of ENGINES) {
  test(`${name}: the one-hour shortcut keeps the errors of the search it relies on`, async () => {
    const cache = new MemoryCacheStore();
    assert.ok(refused(await read(network({ chain: CAPPED, head: HEAD, refusesLogs: true }), cache)), "first reading");

    const second = await read(network({ chain: CAPPED, head: HEAD, refusesLogs: true }), cache);
    assert.ok(shortcut(second), "the shortcut is used");
    assert.ok(refused(second), `an incomplete search must not look clean: ${second.join(" | ")}`);

    const third = await read(network({ chain: CAPPED, head: HEAD }), cache);
    assert.ok(shortcut(third) && !refused(third), "a search that succeeds clears it");
  });

  test(`${name}: blocks that no node searched are searched by the next reading`, async () => {
    const cache = new MemoryCacheStore();
    await read(network({ head: HEAD, refusesLogs: true, transferBlock: HEAD - 50 }), cache, true);

    const next = network({ head: HEAD + 1_000, transferBlock: HEAD - 50 });
    await read(next, cache, true);
    assert.ok(next.findsToken(), "the token received in the refused window is found");
  });

  test(`${name}: blocks already searched are not searched again`, async () => {
    const cache = new MemoryCacheStore();
    await read(network({ head: HEAD }), cache, true);

    // Only the last 102 blocks are read twice: a node behind the others knows nothing about them yet.
    const next = network({ head: HEAD + 1_000, transferBlock: HEAD - 103 });
    await read(next, cache, true);
    assert.equal(next.findsToken(), false, "the cursor moved");
  });

  // Until 2026-12-24 the search went up to the head itself, and an explorer reading left its cursor there: read that far.
  test(`${name}: a cursor above the end of the search loses no block`, async () => {
    for (const cursor of [HEAD - 1, HEAD, HEAD + 1]) {
      const cache = new MemoryCacheStore();
      const key = getDiscoveryCacheKey(OWNER, CHAIN);
      await cache.set(key, [], 3_600_000);
      await cache.set(`${key}:block`, cursor, 3_600_000);
      const errors = await read(network({ head: HEAD }), cache, true);
      assert.deepEqual(errors.filter((e) => e.startsWith("[logs]") || e.includes("limit exceeded")), [], "a valid range");

      // The first block nobody has read yet.
      const next = network({ head: HEAD + 10, transferBlock: cursor + 1 });
      await read(next, cache, true);
      assert.ok(next.findsToken(), `cursor at head ${cursor - HEAD}`);
    }
  });

  test(`${name}: a cursor left behind never asks for more blocks than the nodes accept`, async () => {
    const cache = new MemoryCacheStore();
    await read(network({ head: HEAD, chain: CAPPED }), cache, true);

    const next = network({ head: HEAD + 5 * MAX_RANGE, chain: CAPPED, transferBlock: HEAD + 5 * MAX_RANGE - 50 });
    const errors = await read(next, cache, true);
    assert.ok(!errors.some((e) => e.includes("block range too large")), errors.join(" | "));
    assert.ok(next.findsToken(), "the token received in the last blocks is found");
  });

  test(`${name}: every block since the last reading is searched, even older than the usual window`, async () => {
    // Several chains accept the usual 5,000 blocks but refuse 10,000 (Beam, Celo, Immutable...). CAPPED accepts far fewer.
    for (const [chain, maxRange] of [[CHAIN, 5_000], [CAPPED, MAX_RANGE]] as const) {
      const cache = new MemoryCacheStore();
      await read(network({ head: HEAD, chain, maxRange }), cache, true);

      const next = network({ head: HEAD + 12_000, chain, maxRange, transferBlock: HEAD + 100 });
      const errors = await read(next, cache, true);
      assert.deepEqual(errors.filter((e) => e.includes("block range too large") || e.startsWith("[logs]")), [], chain);
      assert.ok(next.findsToken(), `${chain}: the token received just after the last reading is found`);
    }
  });

  test(`${name}: a refusal on the way hides neither the last blocks now, nor the others from the next reading`, async () => {
    const head = HEAD + 5 * MAX_RANGE;
    const refusedBlock = HEAD + MAX_RANGE;
    const cache = new MemoryCacheStore();
    await read(network({ head: HEAD, chain: CAPPED }), cache, true);
    const last = network({ head, chain: CAPPED, refusedBlock, transferBlock: head - 50 });
    assert.ok(refused(await read(last, cache, true)), "the reading says it is incomplete");
    assert.ok(last.findsToken(), "the token received in the last blocks is found");

    const other = new MemoryCacheStore();
    await read(network({ head: HEAD, chain: CAPPED }), other, true);
    const transferBlock = HEAD + 3 * MAX_RANGE;
    const first = network({ head, chain: CAPPED, refusedBlock, transferBlock });
    await read(first, other, true);
    assert.equal(first.findsToken(), false, "nobody searched past the refusal");
    const next = network({ head, chain: CAPPED, transferBlock });
    await read(next, other, true);
    assert.ok(next.findsToken(), "the next reading starts again where the search stopped");
  });

  test(`${name}: a gap too deep to be searched keeps the most recent blocks, and the reading counts the others`, async (t) => {
    const cache = new MemoryCacheStore();
    await read(network({ head: HEAD, chain: CAPPED }), cache, true);

    const lines: string[] = [];
    t.mock.method(console, "log", (line: unknown) => { lines.push(String(line)); });
    const head = HEAD + 100 * MAX_RANGE;
    const next = network({ head, chain: CAPPED, transferBlock: head - 50 });
    const errors = await read(next, cache, true);
    assert.ok(next.findsToken(), "the token received in the last blocks is found");
    // The cursor was 100 blocks behind HEAD, and one reading goes back 40 pieces.
    const skipped = `[logs] SKIPPED ${60 * MAX_RANGE + 100} blocks since the last reading: too old to be searched`;
    assert.deepEqual(errors.filter((e) => e.startsWith("[logs]")), [skipped], "said by the reading itself");
    assert.deepEqual(lines.filter((line) => line.includes("[logs]")), [`${CAPPED}: ${skipped}`], "and counted per chain in the server log");

    const later = await read(network({ head: head + 1_000, chain: CAPPED }), cache, true);
    assert.deepEqual(later.filter((e) => e.startsWith("[logs]")), [], "the next reading has nothing left to skip");
  });
}

test("batch: a wallet whose search is refused neither moves its own cursor nor holds back the others", async () => {
  const cache = new MemoryCacheStore();
  const readAll = async (wallets: string[], net: ReturnType<typeof network>) =>
    (await getEvmWalletsAssets(wallets, net.chain, options(net, cache, true))).wallets.map((w) => w.assets.errors);
  await readAll([OWNER], network({ head: HEAD, chain: CAPPED }));
  await readAll([OTHER], network({ head: HEAD + 3 * MAX_RANGE, chain: CAPPED }));
  // A cursor stays 102 blocks behind the head it was written at.
  const [owner, other] = [HEAD - 101, HEAD + 3 * MAX_RANGE - 101];

  const head = HEAD + 5 * MAX_RANGE;
  const first = network({ head, chain: CAPPED, refusedWallet: OWNER });
  const errors = await readAll([OWNER, OTHER], first);
  assert.deepEqual(errors.map(refused), [true, false], "only the refused wallet is incomplete");
  assert.deepEqual([OWNER, OTHER].map(first.oldestBlockAsked), [owner, other], "each wallet starts from its own cursor");

  const next = network({ head: head + 1_000, chain: CAPPED });
  assert.deepEqual((await readAll([OWNER, OTHER], next)).map(refused), [false, false]);
  assert.deepEqual([OWNER, OTHER].map(next.oldestBlockAsked), [owner, head - 101], "the refused blocks are asked again, the others are not");
});
