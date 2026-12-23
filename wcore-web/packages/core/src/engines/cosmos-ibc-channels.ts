import { createHash } from "node:crypto";
import type { PricingToken } from "../pricing/types.js";
import { getChain } from "../chains/index.js";

/**
 * Official ICS-20 channels of the Cosmos chains we read: chain -> channel on that chain -> home chain
 * of the tokens it brings.
 *
 * Anyone can start a chain, issue any amount of a denom named "uatom" and send it over a channel of
 * their own: the name proves nothing, the channel does. A token that came through several chains is
 * not covered: only the coins of the home chain are, straight from it.
 *
 * Source: github.com/cosmos/chain-registry, folder _IBC (CC-BY-4.0). Every line was read on both
 * chains on 2026-12-23: channel open, counterparty channel, chain id, both light clients active. A
 * channel whose client has expired on either side is left out: its tokens can no longer go home.
 */
export const IBC_CHANNELS: Readonly<Record<string, Readonly<Record<number, string>>>> = {
  CELESTIA: { 1: "AXELAR", 2: "OSMOSIS", 7: "INJECTIVE", 8: "NEUTRON", 13: "KAVA", 278: "COSMOS_HUB" },
  COSMOS_HUB: { 141: "OSMOSIS", 220: "INJECTIVE", 277: "KAVA", 293: "AXELAR", 339: "TERRA", 536: "NOBLE", 569: "NEUTRON", 1879: "CELESTIA" },
  DYDX: { 0: "NOBLE", 3: "OSMOSIS", 11: "NEUTRON", 62: "INJECTIVE" },
  INJECTIVE: { 1: "COSMOS_HUB", 8: "OSMOSIS", 143: "KAVA", 148: "NOBLE", 151: "TERRA", 152: "CELESTIA", 177: "NEUTRON", 258: "DYDX", 497: "TERRA_CLASSIC" },
  KAVA: { 0: "COSMOS_HUB", 1: "OSMOSIS", 122: "INJECTIVE", 138: "TERRA", 140: "CELESTIA" },
  NEUTRON: { 1: "COSMOS_HUB", 2: "AXELAR", 10: "OSMOSIS", 25: "TERRA", 30: "NOBLE", 35: "CELESTIA", 48: "DYDX", 60: "INJECTIVE" },
  NOBLE: { 1: "OSMOSIS", 4: "COSMOS_HUB", 18: "NEUTRON", 30: "TERRA", 31: "INJECTIVE", 33: "DYDX", 149: "TERRA_CLASSIC" },
  OSMOSIS: {
    0: "COSMOS_HUB", 72: "TERRA_CLASSIC", 122: "INJECTIVE", 143: "KAVA", 208: "AXELAR", 251: "TERRA", 750: "NOBLE", 874: "NEUTRON", 6787: "DYDX", 6994: "CELESTIA",
    // Stride stopped on 2026-11-13. This voucher is what remains of STRD: the only market CoinGecko follows.
    326: "STRIDE",
  },
  TERRA: { 0: "COSMOS_HUB", 1: "OSMOSIS", 6: "AXELAR", 229: "NEUTRON", 253: "NOBLE", 255: "INJECTIVE", 272: "KAVA" },
};

/** Coins of two home chains we do not read, common enough on the others: [denom, symbol, DefiLlama id]. */
const OUTSIDE_COINS: Readonly<Record<string, ReadonlyArray<readonly [string, string, string]>>> = {
  AXELAR: [
    ["uusdc", "axlUSDC", "coingecko:axlusdc"],
    ["uusdt", "axlUSDT", "coingecko:axelar-usdt"],
  ],
  TERRA_CLASSIC: [
    ["uluna", "LUNC", "coingecko:terra-luna"],
    ["uusd", "USTC", "coingecko:terrausd"],
  ],
};

export interface IbcVoucher {
  decimals: number;
  /** The coin of the home chain, as the price cascade takes it: same key and same price as there. */
  coin: PricingToken;
}

function coinsOf(home: string): Array<{ denom: string; voucher: IbcVoucher }> {
  const outside = OUTSIDE_COINS[home];
  if (outside) {
    return outside.map(([denom, symbol, llamaId]) => ({
      denom,
      voucher: {
        decimals: 6,
        coin: {
          key: `native@${home.toLowerCase()}:${denom}`,
          contract: "native",
          symbol,
          name: symbol,
          chain: { key: home, vm: "COSMOS", CHAIN: { NATIVE_LLAMA_ID: llamaId } },
          isNative: true,
        },
      },
    }));
  }
  const chain = getChain(home);
  const denom = chain?.CHAIN?.NATIVE_DENOM;
  if (!chain || typeof denom !== "string") return [];
  const symbol = String(chain.CHAIN?.NATIVE_SYMBOL);
  return [{
    denom,
    voucher: {
      decimals: Number(chain.CHAIN?.NATIVE_DECIMALS ?? 6),
      // Noble is where Circle issues USDC: worth its peg, as everywhere else in the app.
      coin: { key: `native@${home.toLowerCase()}`, contract: "native", symbol, name: symbol, chain, isNative: true, isStable: home === "NOBLE" },
    },
  }];
}

/** The denom of a voucher is the digest of its path, so the hash alone proves the channel it came through. */
const VOUCHERS = new Map<string, IbcVoucher>();
for (const [chain, channels] of Object.entries(IBC_CHANNELS)) {
  for (const [channel, home] of Object.entries(channels)) {
    for (const { denom, voucher } of coinsOf(home)) {
      const hash = createHash("sha256").update(`transfer/channel-${channel}/${denom}`).digest("hex").toUpperCase();
      VOUCHERS.set(`${chain}:ibc/${hash}`, voucher);
    }
  }
}

/** The coin behind a voucher that came straight from its home chain through the official channel, else undefined. */
export function findOfficialIbcVoucher(chainKey: string, denom: string): IbcVoucher | undefined {
  return VOUCHERS.get(`${chainKey}:${denom}`);
}
