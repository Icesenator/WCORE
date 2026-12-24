import { EvmRpc, RpcDispatcher, multicall, type MulticallCall } from "../rpc/index.js";
import { decodeUint256, encodeBalanceOf } from "../tokens/abi.js";
import type { DiscoveredToken } from "../tokens/types.js";
import { getWatchlistForChain } from "../tokens/watchlist.js";
import { isAbiWord } from "./evm-balances.js";

/** Up to this many unread tokens go through the usual reading, which asks for each and names it. */
const MAX_READ_APART = 10;

/**
 * Which tokens of the chain's watchlist this address holds, in one grouped call. Only those join the reading: the others
 * are neither remembered nor read one by one, and a node that does not answer costs one error, not one per token.
 */
export async function findHeldWatchlistTokens(args: {
  owner: string;
  chainKey: string;
  rpc: EvmRpc;
  dispatcher: RpcDispatcher;
  endpoints: string[];
  errors: string[];
}): Promise<DiscoveredToken[]> {
  const kept: DiscoveredToken[] = [];
  let pending = getWatchlistForChain(args.chainKey);
  for (let attempt = 0; attempt < 2 && pending.length > 0; attempt++) {
    const calls: MulticallCall[] = pending.map((token) => ({ target: token.contract, callData: encodeBalanceOf(args.owner) }));
    const results = await multicall(args.rpc, args.dispatcher, args.endpoints, calls);
    pending = pending.filter((token, i) => {
      const result = results[i];
      if (!result?.success || !isAbiWord(result.returnData)) return true;
      if (decodeUint256(result.returnData) > 0n) kept.push(token);
      return false;
    });
  }
  if (pending.length <= MAX_READ_APART) return [...kept, ...pending];
  // "balance unavailable" marks a partial reading for bal_cache and the API result cache (saveScanResult).
  args.errors.push(`[DEGRADED] token list balance unavailable: ${pending.length} known tokens left unread`);
  return kept;
}
