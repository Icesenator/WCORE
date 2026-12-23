// Run: node --import tsx --test packages/core/src/engines/chain-answered.test.ts
// Un moteur dit quand la chaîne a répondu, quoi qu'il arrive ensuite à la lecture d'un jeton.
import { test } from "node:test";
import assert from "node:assert/strict";
import { getEvmWalletAssets, getEvmWalletsAssets } from "./evm.js";
import { getSvmWalletAssets } from "./svm.js";
import { getCosmosWalletAssets } from "./cosmos.js";
import { getTonWalletAssets } from "./ton.js";
import { getAtlasWalletAssets } from "./atlas.js";
import { MemoryPricingCache, type PricingSourceSet } from "../pricing/index.js";
import type { TokenDiscovery } from "../tokens/index.js";

const none = { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null };
const sources: PricingSourceSet = { defillama: none, dexscreener: none, geckoterminal: none, coingecko: none, jupiter: none, onchainV3: none };
const counter = () => { const c = { n: 0, onChainAnswered: () => { c.n++; } }; return c; };

const OWNER = "0x00000000000000000000000000000000000000a1";
const evmOptions = (answers: boolean, onChainAnswered: () => void, head = true) => ({
  dispatcher: { run: async (_e: ReadonlyArray<string>, call: (endpoint: string, opts: object) => Promise<unknown>) => {
    try { const value = await call("https://rpc.example", {}); return { consensus: true, value, votes: 1, total: 1, attempts: [{ endpoint: "https://rpc.example", ok: true, value }] }; }
    catch (error) { return { consensus: false, value: null, votes: 0, total: 1, attempts: [{ endpoint: "https://rpc.example", ok: false, error: String(error) }] }; }
  } } as never,
  rpc: {
    blockNumber: async () => { if (!head) throw new Error("down"); return 20_000_000; },
    getBalance: async () => { if (!answers) throw new Error("down"); return 0n; },
    getLogs: async () => [], call: async () => "0x", batch: async () => [], ethCall: async () => "0x",
  } as never,
  sources, sharedPriceCache: new MemoryPricingCache(), fxRate: 1, onChainAnswered,
});
const noTokens = { discoverTokensForWallet: async () => [] } as TokenDiscovery;

test("EVM : la monnaie lue suffit, même quand le jeton demandé ne se lit pas", async () => {
  const up = counter();
  const read = await getEvmWalletAssets(OWNER, "BASE", { ...evmOptions(true, up.onChainAnswered), tokenDiscovery: noTokens, customTokens: ["0x2222222222222222222222222222222222222222"] });
  assert.ok(read.errors.length > 0, "le jeton demandé n'est pas lisible");
  assert.equal(up.n, 1);

  const down = counter();
  await getEvmWalletAssets(OWNER, "BASE", { ...evmOptions(false, down.onChainAnswered), tokenDiscovery: noTokens });
  assert.equal(down.n, 0);
});

test("EVM en lot : la monnaie lue suffit, pas un numéro de bloc seul", async () => {
  const down = counter();
  await getEvmWalletsAssets([OWNER], "OPBNB", evmOptions(false, down.onChainAnswered)).catch(() => {});
  assert.equal(down.n, 0);
  const up = counter();
  await getEvmWalletsAssets([OWNER], "ZORA", evmOptions(true, up.onChainAnswered));
  assert.equal(up.n, 1);
});

test("chaîne sans monnaie à lire (Tempo) : un bloc lu en direct, jamais celui gardé en cache", async () => {
  for (const scan of [
    (o: ReturnType<typeof evmOptions>) => getEvmWalletAssets(OWNER, "TEMPO", o),
    (o: ReturnType<typeof evmOptions>) => getEvmWalletsAssets([OWNER], "TEMPO", o),
  ]) {
    for (const [head, expected] of [[true, 1], [false, 0], [true, 1]] as const) {
      const c = counter();
      await scan(evmOptions(head, c.onChainAnswered, head)).catch(() => {});
      assert.equal(c.n > 0 ? 1 : 0, expected, head ? "le nœud répond" : "le nœud est muet, son bloc est encore en cache");
    }
  }
});

test("Solana, Cosmos, TON et ATLAS le disent aussi", async () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const svm = (up: boolean) => ({ call: async (_e: string, method: string) => {
    if (!up || method !== "getBalance") throw new Error("down");
    return { value: 0 };
  } }) as never;
  for (const up of [true, false]) {
    const c = [counter(), counter(), counter(), counter()] as const;
    const common = (i: number) => ({ sources, sharedPriceCache: new MemoryPricingCache(), fxRate: 1, onChainAnswered: c[i]!.onChainAnswered });
    await getSvmWalletAssets("AxU68jEGjXMj3YGRPSPVXg4qpYmUWhoBUfsbuhrFyDe4", "SOLANA", { ...common(0), rpc: svm(up) });
    await getCosmosWalletAssets("cosmos1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqnrql8a", "COSMOS_HUB", {
      ...common(1), fetchImpl: (async (url: unknown) => (up && String(url).includes("/bank/") ? json({ balances: [] }) : json({}, 503))) as typeof fetch,
    });
    await getTonWalletAssets("EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c", "TON", {
      ...common(2), fetchImpl: (async (url: unknown) => (up && !String(url).endsWith("/jettons") ? json({ balance: "0" }) : json({}, 503))) as typeof fetch,
    });
    await getAtlasWalletAssets(OWNER, "ZERO_ATLAS", {
      ...common(3), fetchImpl: (async () => (up ? json({ jsonrpc: "2.0", id: 1, result: [] }) : json({}, 503))) as typeof fetch,
    }).catch(() => {});
    assert.deepEqual(c.map((x) => x.n), up ? [1, 1, 1, 1] : [0, 0, 0, 0], up ? "répond" : "muet");
  }
});
