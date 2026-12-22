import { test } from "node:test";
import assert from "node:assert/strict";
import { getEvmWalletAssets } from "./evm-scan.js";
import { MemoryPricingCache } from "../pricing/index.js";
import { resetBlockscoutExplorerStateForTests } from "../tokens/explorer-discovery.js";

const OWNER = "0x17d518736ee9341dcdc0a2498e013d33cfcdd080";

/** One scan of BASE through the real discovery: only the explorer answer and the chain are simulated. */
async function explorerCheck(explorer: () => Response, balance: bigint): Promise<string[]> {
  const word = "0x" + balance.toString(16).padStart(64, "0");
  const none = { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null };
  const saved = { fetch: globalThis.fetch, log: console.log, key: process.env.BLOCKSCOUT_API_KEY };
  const lines: string[] = [];
  resetBlockscoutExplorerStateForTests();
  process.env.BLOCKSCOUT_API_KEY = "test-key";
  globalThis.fetch = (async (url: string | URL | Request) => {
    if (String(url).includes("api.blockscout.com")) return explorer();
    throw new Error("network forbidden");
  }) as typeof fetch;
  console.log = (...args: unknown[]) => { lines.push(args.join(" ")); };
  try {
    await getEvmWalletAssets(OWNER, "base", {
      dispatcher: {
        async run<T>(_e: ReadonlyArray<string>, call: (endpoint: string, opts: unknown) => Promise<T>) {
          return { consensus: true, value: await call("https://rpc.example", {}), votes: 1, total: 1, attempts: [] };
        },
      } as never,
      rpc: { blockNumber: async () => 40_000_000, getBalance: async () => 0n, call: async () => "0x", ethCall: async () => word } as never,
      sources: { defillama: none, geckoterminal: none, coingecko: none, dexscreener: none, jupiter: none, onchainV3: none } as never,
      sharedPriceCache: new MemoryPricingCache(),
      fxRate: 1,
    });
  } finally {
    globalThis.fetch = saved.fetch;
    console.log = saved.log;
    if (saved.key === undefined) delete process.env.BLOCKSCOUT_API_KEY; else process.env.BLOCKSCOUT_API_KEY = saved.key;
    resetBlockscoutExplorerStateForTests();
  }
  return lines.filter((line) => line.includes("[explorer-check]"));
}

// Blockscout answers "No tokens found" for an empty wallet, and nothing told whether it is ever wrong:
// the balances the scan reads itself on chain are the reference.
test("an explorer that finds no token is checked against the balances read on chain", async () => {
  const empty = () => new Response(JSON.stringify({ status: "0", message: "No tokens found", result: [] }), { status: 200 });

  assert.deepEqual(await explorerCheck(empty, 0n), ["[explorer-check] BASE explorer says empty, tokens held: 0"]);
  const [wrong, ...others] = await explorerCheck(empty, 10n ** 18n);
  assert.match(wrong ?? "", /^\[explorer-check\] BASE explorer says empty, tokens held: [1-9]\d*$/, "a count only: no wallet, no token");
  assert.deepEqual(others, []);

  assert.deepEqual(await explorerCheck(() => new Response("", { status: 402 }), 10n ** 18n), [], "a refusal says nothing about the wallet");
  assert.deepEqual(await explorerCheck(() => new Response(JSON.stringify({ status: "0", message: "NOTOK" }), { status: 200 }), 10n ** 18n), []);
});
