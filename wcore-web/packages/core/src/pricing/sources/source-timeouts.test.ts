import { test } from "node:test";
import assert from "node:assert/strict";
import { CoinGeckoPriceSource } from "./coingecko.js";
import { DefiLlamaPriceSource } from "./defillama.js";
import { DexScreenerPriceSource } from "./dexscreener.js";
import { GeckoTerminalPriceSource } from "./geckoterminal.js";
import { JupiterPriceSource } from "./jupiter.js";
import { ZoraCoinPriceSource } from "./zora.js";
import { getChain } from "../../chains/index.js";
import type { PricingToken } from "../types.js";

const CONTRACT = "0x1111111111111111111111111111111111111111";
const base: PricingToken = { key: `base:${CONTRACT}`, contract: CONTRACT, symbol: "TKN", chain: getChain("BASE")! };
const solana: PricingToken = { key: "solana:So11111111111111111111111111111111111111112", contract: "So11111111111111111111111111111111111111112", symbol: "SOL", chain: getChain("SOLANA")! };

// Nothing above a source bounds it: a service that accepts the call and stays silent would hold the whole reading.
const READINGS: Record<string, (fetchImpl: typeof fetch) => Promise<unknown>> = {
  "DefiLlama, one token": (f) => new DefiLlamaPriceSource(f).getTokenPriceUsd(base),
  "DefiLlama, batch": (f) => new DefiLlamaPriceSource(f).batchTokenPrices("base", [CONTRACT]),
  DexScreener: (f) => new DexScreenerPriceSource(f).getTokenPriceUsd(base),
  GeckoTerminal: (f) => new GeckoTerminalPriceSource(undefined, f).getTokenPriceUsd(base),
  "GeckoTerminal, batch": (f) => new GeckoTerminalPriceSource(undefined, f).batchTokenPrices("base", [CONTRACT]),
  CoinGecko: (f) => new CoinGeckoPriceSource(f).getTokenPriceUsd(base, "ethereum"),
  Jupiter: (f) => new JupiterPriceSource(f).getTokenPriceUsd(solana),
  Zora: (f) => new ZoraCoinPriceSource(f).getTokenPriceUsd(base),
};

for (const [name, read] of Object.entries(READINGS)) {
  test(`${name}: every call has a time limit`, async () => {
    const signals: Array<AbortSignal | null | undefined> = [];
    await read((async (_url: unknown, init?: RequestInit) => {
      signals.push(init?.signal);
      return new Response("{}", { status: 200 });
    }) as typeof fetch).catch(() => null);

    assert.ok(signals.length > 0, "the source was asked");
    assert.ok(signals.every((signal) => signal instanceof AbortSignal), "a call without a limit");
  });
}
