import { test } from "node:test";
import assert from "node:assert/strict";
import { getEvmWalletAssets, getEvmWalletsAssets } from "./evm.js";
import { MemoryPricingCache } from "../pricing/index.js";

const OWNER = "0x17d518736ee9341dcdc0a2498e013d33cfcdd080";
const TOKENS = Array.from({ length: 25 }, (_, i) => ({
  contract: `0x${String(i + 1).padStart(40, "a")}`, symbol: `T${i}`, name: `Token ${i}`, decimals: 18,
}));

/** Reads a wallet that holds every token of the list, with this answer for the price of each. */
function optionsWith(price: (contract: string) => Promise<number | null>) {
  const none = { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null };
  const balance = "0x" + (10n ** 18n).toString(16).padStart(64, "0");
  return {
    dispatcher: {
      async run<T>(_e: ReadonlyArray<string>, call: (endpoint: string, opts: unknown) => Promise<T>) {
        const value = await call("https://rpc.example", {});
        return { consensus: true, value, votes: 1, total: 1, attempts: [] };
      },
    } as never,
    rpc: {
      async getBalance() { return 0n; },
      async blockNumber() { return 20_000_000; },
      async call() { return "0x"; },
      async ethCall() { return balance; },
    } as never,
    sources: {
      defillama: none, geckoterminal: none, coingecko: none, jupiter: none, onchainV3: none,
      dexscreener: { getTokenPriceUsd: async (token: { contract?: string }) => price(String(token.contract)) },
    } as never,
    tokenDiscovery: { async discoverTokensForWallet() { return TOKENS; } } as never,
    sharedPriceCache: new MemoryPricingCache(),
    fxRate: 1,
  };
}

type Tokens = Array<{ symbol: string; priceEur: number | null }>;
const ENGINES: Array<[string, (options: ReturnType<typeof optionsWith>) => Promise<Tokens>]> = [
  ["one address", async (options) => (await getEvmWalletAssets(OWNER, "base", options)).tokens],
  ["batch", async (options) => (await getEvmWalletsAssets([OWNER], "base", options)).wallets[0]!.assets.tokens],
];

for (const [name, read] of ENGINES) {
  test(`${name}: a slow price does not hold the other tokens back`, async () => {
    let inFlight = 0;
    let peak = 0;
    let answered = 0;
    let heldBack = false;
    let release!: () => void;
    const others = new Promise<void>((resolve) => { release = resolve; });
    const tokens = await read(optionsWith(async (contract) => {
      peak = Math.max(peak, ++inFlight);
      if (contract === TOKENS[0]!.contract) {
        // The first token answers once all the others have.
        await Promise.race([others, new Promise<void>((resolve) => setTimeout(() => { heldBack = true; resolve(); }, 1_000))]);
      } else {
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (++answered === TOKENS.length - 1) release();
      }
      inFlight--;
      return 2;
    }));

    assert.equal(heldBack, false, "tokens waited for the slowest of the ten before them");
    assert.equal(peak, 10, "never more than ten at a time");
    assert.deepEqual(tokens.map((t) => [t.symbol, t.priceEur]), TOKENS.map((t) => [t.symbol, 2]), "each token keeps its place and its price");
  });
}
