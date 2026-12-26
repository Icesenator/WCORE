import { test } from "node:test";
import assert from "node:assert/strict";
import { getEvmWalletAssets } from "./evm-scan.js";
import { MemoryPricingCache } from "../pricing/index.js";
import { resetBlockscoutExplorerStateForTests } from "../tokens/explorer-discovery.js";

const OWNER = "0x17d518736ee9341dcdc0a2498e013d33cfcdd080";

/** One scan of ETHEREUM through the real discovery: only the explorer answer and the chain are simulated. */
async function scanEthereum(explorer: () => Response, balance: bigint, requested: string[] = [], refused?: string, getLogs?: () => Promise<unknown[]>, headKnown = true) {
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
    const assets = await getEvmWalletAssets(OWNER, "ethereum", {
      ...(requested.length ? { customTokens: requested, strictTokens: true } : {}),
      dispatcher: {
        async run<T>(_e: ReadonlyArray<string>, call: (endpoint: string, opts: unknown) => Promise<T>) {
          try {
            const value = await call("https://rpc.example", {});
            return { consensus: true, value, votes: 1, total: 1, attempts: headKnown ? [{ endpoint: "https://rpc.example", ok: true, value }] : [] };
          } catch (error) {
            return { consensus: false, value: null, votes: 0, total: 1, attempts: [{ endpoint: "https://rpc.example", ok: false, error: String(error) }] };
          }
        },
      } as never,
      rpc: { chainId: async () => 1, blockNumber: async () => 40_000_000, getBalance: async () => 0n, call: async (_endpoint: string, method: string) => (method === "eth_getLogs" && getLogs ? getLogs() : "0x"), ethCall: async (_endpoint: string, contract: string) => {
        if (contract.toLowerCase() === refused) throw new Error("execution reverted");
        return word;
      } } as never,
      sources: { defillama: none, geckoterminal: none, coingecko: none, dexscreener: none, jupiter: none, onchainV3: none } as never,
      sharedPriceCache: new MemoryPricingCache(),
      fxRate: 1,
    });
    return { tokens: assets.tokens, requestedTokens: assets.requestedTokens ?? [], lines: lines.filter((line) => line.includes("[explorer-check]")) };
  } finally {
    globalThis.fetch = saved.fetch;
    console.log = saved.log;
    if (saved.key === undefined) delete process.env.BLOCKSCOUT_API_KEY; else process.env.BLOCKSCOUT_API_KEY = saved.key;
    resetBlockscoutExplorerStateForTests();
  }
}

const answered = async () => [];
const refusedLogs = async () => { throw new Error("method not available"); };
const explorerCheck = async (explorer: () => Response, balance: bigint, getLogs: () => Promise<unknown[]> = answered, headKnown = true) =>
  (await scanEthereum(explorer, balance, [], undefined, getLogs, headKnown)).lines;

// Blockscout answers "No tokens found" for an empty wallet, and nothing told whether it is ever wrong:
// the balances the scan reads itself on chain are the reference.
test("an explorer that finds no token is checked against the balances read on chain", async () => {
  const empty = () => new Response(JSON.stringify({ status: "0", message: "No tokens found", result: [] }), { status: 200 });

  // First, before any head block is remembered: without it only the latest block is searched.
  assert.deepEqual(await explorerCheck(empty, 0n, answered, false), ["[explorer-check] ETHEREUM explorer says empty, tokens held: 0, log search: partial, contracts: 0"]);
  assert.deepEqual(await explorerCheck(empty, 0n), ["[explorer-check] ETHEREUM explorer says empty, tokens held: 0, log search: complete, contracts: 0"]);
  // « tokens held: 0 » proves nothing when the blocks could not be searched: the line has to say so.
  assert.deepEqual(await explorerCheck(empty, 0n, refusedLogs), ["[explorer-check] ETHEREUM explorer says empty, tokens held: 0, log search: partial, contracts: 0"]);
  const [wrong, ...others] = await explorerCheck(empty, 10n ** 18n);
  assert.match(wrong ?? "", /^\[explorer-check\] ETHEREUM explorer says empty, tokens held: [1-9]\d*, log search: complete, contracts: 0$/, "a count only: no wallet, no token");
  assert.deepEqual(others, []);

  assert.deepEqual(await explorerCheck(() => new Response("", { status: 402 }), 10n ** 18n), [], "a refusal says nothing about the wallet");
  assert.deepEqual(await explorerCheck(() => new Response(JSON.stringify({ status: "0", message: "NOTOK" }), { status: 200 }), 10n ** 18n), []);
});

// A dead NFT contract stays unreadable forever: only the explorer can tell that it would not be listed anyway.
test("a requested token that cannot be read says when the explorer knows it as an NFT", async () => {
  const [nft, coin, unlisted] = ["1", "2", "3"].map((digit) => "0x" + digit.repeat(40)) as [string, string, string];
  const explorer = () => new Response(JSON.stringify({ status: "1", message: "OK", result: [
    { contractAddress: nft, symbol: "RAIN", name: "Rainbows", decimals: "", type: "ERC-721" },
    { contractAddress: coin, symbol: "COIN", name: "Coin", decimals: "18", type: "ERC-20" },
  ] }), { status: 200 });
  const outcome = async (refused: string) => {
    const { requestedTokens } = await scanEthereum(explorer, 5n, [nft, coin, unlisted], refused);
    const { status, nonFungible } = requestedTokens.find(({ contract }) => contract === refused)!;
    return [status, nonFungible];
  };

  assert.deepEqual(await outcome(nft), ["unknown", true]);
  const { tokens } = await scanEthereum(explorer, 5n, [nft, coin]);
  assert.deepEqual(tokens.map((token) => [token.contract, token.nonFungible]), [[nft, true], [coin, undefined]], "the same mark when it is read");
  assert.deepEqual(await outcome(coin), ["unknown", undefined]);
  assert.deepEqual(await outcome(unlisted), ["unknown", undefined], "a token the explorer does not list is never called an NFT");
});
