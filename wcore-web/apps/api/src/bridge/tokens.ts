import type { BridgeToken } from "@wcore/shared";

export const NATIVE_TOKEN = "0x0000000000000000000000000000000000000000";
const FIRST_SYMBOLS = ["USDC", "USDT", "DAI"];
const MAX_TOKENS = 100;
const MAX_SYMBOL = 32;
const MAX_DECIMALS = 36;

/** Provider token rows to the page's list: readable rows only, in the provider's order. */
export function toBridgeTokens(rows: unknown): BridgeToken[] {
  if (!Array.isArray(rows)) throw new Error("token list unreadable");
  const tokens: BridgeToken[] = [];
  for (const row of rows as Array<Record<string, unknown> | null>) {
    const { address, symbol, decimals } = row ?? {};
    if (typeof address !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(address)) continue;
    if (typeof symbol !== "string" || !symbol || symbol.length > MAX_SYMBOL) continue;
    if (typeof decimals !== "number" || !Number.isInteger(decimals) || decimals < 0 || decimals > MAX_DECIMALS) continue;
    tokens.push({ address, symbol, decimals, native: address.toLowerCase() === NATIVE_TOKEN });
  }
  return tokens;
}

/** Native first, then the main stables; for one ticker, the contracts of WCORE's registry (`known`, lower case) come first. */
export function rankBridgeTokens(tokens: BridgeToken[], known: ReadonlySet<string>): BridgeToken[] {
  const rank = (t: BridgeToken) => {
    if (t.native) return -1;
    const i = FIRST_SYMBOLS.indexOf(t.symbol);
    return (i === -1 ? FIRST_SYMBOLS.length : i) * 2 + (t.verified ? 0 : 1);
  };
  return tokens
    .map((t) => ({ ...t, verified: t.native || known.has(t.address.toLowerCase()) }))
    .sort((a, b) => rank(a) - rank(b))
    .slice(0, MAX_TOKENS);
}
