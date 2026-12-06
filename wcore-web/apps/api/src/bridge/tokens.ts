import type { BridgeToken } from "@wcore/shared";

export const NATIVE_TOKEN = "0x0000000000000000000000000000000000000000";
const FIRST_SYMBOLS = ["USDC", "USDT", "DAI"];
const MAX_TOKENS = 100;

/** Provider token rows to the page's list: valid rows only, native first, then the main stables. */
export function toBridgeTokens(rows: unknown): BridgeToken[] {
  if (!Array.isArray(rows)) throw new Error("token list unreadable");
  const tokens: BridgeToken[] = [];
  for (const row of rows as Array<Record<string, unknown> | null>) {
    const { address, symbol, decimals } = row ?? {};
    if (typeof address !== "string" || typeof symbol !== "string" || !Number.isInteger(decimals)) continue;
    tokens.push({ address, symbol, decimals: decimals as number, native: address.toLowerCase() === NATIVE_TOKEN });
  }
  const rank = (t: BridgeToken) => {
    if (t.native) return -1;
    const i = FIRST_SYMBOLS.indexOf(t.symbol);
    return i === -1 ? FIRST_SYMBOLS.length : i;
  };
  return tokens.sort((a, b) => rank(a) - rank(b)).slice(0, MAX_TOKENS);
}
