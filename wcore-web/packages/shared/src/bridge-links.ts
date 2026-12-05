import type { OfficialBridge } from "./bridge";

/** Official bridges, added only from an official source that was read; used when no aggregator is enough. */
export const OFFICIAL_BRIDGES: Readonly<Record<number, OfficialBridge>> = {
  // Citrea: "Bridge Hub" (LayerZero and Hyperlane routes from Ethereum and other chains).
  4114: { url: "https://mainnet.citrea.xyz/bridge", source: "https://docs.citrea.xyz/welcome/bridge-to-citrea.md", verifiedAt: "2026-12-05" },
};

/**
 * Mainnets listed both as inbound and outbound on https://dev.gas.zip/gas/chain-support (hand snapshot, read in a browser).
 * WCORE only links to Gas.zip: its API is never called.
 */
export const GASZIP_VERIFIED_AT = "2026-12-05";
export const GASZIP_CHAIN_IDS: ReadonlySet<number> = new Set([
  1, 10, 14, 25, 30, 40, 50, 56, 88, 100, 122, 130,
  137, 143, 146, 196, 204, 232, 252, 324, 480, 747, 988, 999,
  1088, 1135, 1284, 1285, 1329, 1480, 1514, 1625, 1672, 1868, 2020, 2741,
  2818, 3637, 4326, 5000, 5031, 5042, 5330, 6900, 8217, 8453, 9745, 13371,
  16661, 33139, 34443, 42161, 42170, 42220, 42793, 43111, 43114, 50104, 57073, 59144,
  60808, 80094, 81457, 98866, 124816, 167000, 200901, 534352, 747474, 5734951, 6985385, 7777777,
  21000000, 1313161554,
]);
