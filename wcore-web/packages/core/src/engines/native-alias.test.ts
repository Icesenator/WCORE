// Run: node --import tsx --test packages/core/src/engines/native-alias.test.ts
// 2026-12-23 : sur ces chaînes, un contrat système rend le solde de la monnaie elle-même (balanceOf = eth_getBalance,
// vérifié sur des adresses actives) et l'annonce comme un jeton. Il était compté en plus : chaque solde comptait double.
import { test } from "node:test";
import assert from "node:assert/strict";
import { getEvmWalletAssets, getEvmWalletsAssets } from "./evm.js";
import { MemoryPricingCache, type PricingSourceSet } from "../pricing/index.js";
import type { DiscoveredToken, TokenDiscovery } from "../tokens/index.js";

const OWNER = "0x00000000000000000000000000000000000000a1";
const LEGIT = "0x1111111111111111111111111111111111111111";
const LEGACY = "0xdeaddeaddeaddeaddeaddeaddeaddeaddead0000";
const MIRRORS: Array<[string, string]> = [
  ["METIS", LEGACY], ["OPTIMISM", LEGACY], ["MANTLE", LEGACY], ["OPBNB", LEGACY], ["ZORA", LEGACY],
  ["STABLE", "0x779ded0c9e1022225f8e0630b35a9b54be713736"],
  ["MEZO", "0x7b7c000000000000000000000000000000000000"],
  ["PEAQ", "0x0000000000000000000000000000000000000809"],
  ["XRPLEVM", "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"],
];

const none = { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null };
const sources: PricingSourceSet = { defillama: none, dexscreener: none, geckoterminal: none, coingecko: none, jupiter: none, onchainV3: none };
const options = (listed: string[]) => ({
  dispatcher: { run: async (_e: ReadonlyArray<string>, call: (endpoint: string, opts: object) => Promise<unknown>) => ({ consensus: true, value: await call("https://rpc.example", {}), votes: 1, total: 1, attempts: [] }) } as never,
  rpc: {
    blockNumber: async () => 20_000_000,
    getBalance: async () => 5_000_000n,
    getLogs: async () => [],
    call: async () => "0x",
    batch: async () => [],
    ethCall: async () => "0x" + 5_000_000n.toString(16).padStart(64, "0"),
  } as never,
  sources,
  sharedPriceCache: new MemoryPricingCache(),
  tokenDiscovery: { discoverTokensForWallet: async (): Promise<DiscoveredToken[]> => listed.map((contract) => ({ contract, symbol: "TKN", name: "Token", decimals: 6 })) } as TokenDiscovery,
  fxRate: 1,
});
const read = async (chain: string, listed: string[]) => ({
  "une adresse": (await getEvmWalletAssets(OWNER, chain, options(listed))).tokens.map((t) => t.contract.toLowerCase()),
  "lot": (await getEvmWalletsAssets([OWNER], chain, options(listed))).wallets[0]!.assets.tokens.map((t) => t.contract.toLowerCase()),
});

for (const [chain, mirror] of MIRRORS) {
  test(`${chain} : le contrat qui reflète la monnaie n'est pas un jeton de plus`, async () => {
    // Casse mixte : un explorateur rend l'adresse ainsi.
    assert.deepEqual(await read(chain, [mirror.replace(/[a-f]/g, (c) => c.toUpperCase()), LEGIT]), { "une adresse": [LEGIT], "lot": [LEGIT] });
  });
}

test("BOBA : à la même adresse, un vrai jeton (solde différent de celui de la monnaie) reste compté", async () => {
  assert.deepEqual(await read("BOBA", [LEGACY, LEGIT]), { "une adresse": [LEGACY, LEGIT], "lot": [LEGACY, LEGIT] });
});
