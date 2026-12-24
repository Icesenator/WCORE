import { normalizeTokenChainKey } from "./registry.js";
import type { DiscoveredToken } from "./types.js";
import { WATCHLIST_DATA } from "./watchlist-data.js";

/**
 * Tokens whose balance is asked at every reading, on chains without a free explorer: the search in recent blocks alone
 * misses what was received before. A name on this list is no guarantee: unlike TOKEN_REGISTRY, it opens no pricing
 * shortcut, no logo by symbol, no default choice in the bridge. Hence its own `source` and its own function.
 */
export function getWatchlistForChain(chainKey: string): DiscoveredToken[] {
  return (WATCHLIST_DATA[normalizeTokenChainKey(chainKey)]?.tokens ?? [])
    .map(([contract, symbol, name, decimals]) => ({ contract, symbol, name, decimals, source: "watchlist" }));
}
