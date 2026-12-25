import { EvmRpc, RpcDispatcher, multicall, type MulticallCall } from "../rpc/index.js";
import { decodeUint256, encodeBalanceOf } from "../tokens/abi.js";
import { mapWithConcurrencyLimit } from "../concurrency.js";
import type { DiscoveredToken } from "../tokens/types.js";
import { getWatchlistForChain } from "../tokens/watchlist.js";
import type { Erc20MetadataResult } from "../tokens/metadata.js";
import { isAbiWord, readErc20Balance } from "./evm-balances.js";

/** Up to this many unread tokens go through the usual reading, which asks for each and names it. */
const MAX_READ_APART = 10;

interface ReadArgs {
  owner: string;
  chainKey: string;
  rpc: EvmRpc;
  dispatcher: RpcDispatcher;
  endpoints: string[];
  errors: string[];
}

/** Grouped balances, asked twice at most: what the address holds, and what gave no answer. */
async function readGrouped<T extends { contract: string }>(args: ReadArgs, tokens: T[]): Promise<{ held: T[]; unread: T[] }> {
  const held: T[] = [];
  let unread = tokens;
  for (let attempt = 0; attempt < 2 && unread.length > 0; attempt++) {
    const calls: MulticallCall[] = unread.map((token) => ({ target: token.contract, callData: encodeBalanceOf(args.owner) }));
    const results = await multicall(args.rpc, args.dispatcher, args.endpoints, calls);
    unread = unread.filter((token, i) => {
      const result = results[i];
      if (!result?.success || !isAbiWord(result.returnData)) return true;
      if (decodeUint256(result.returnData) > 0n) held.push(token);
      return false;
    });
  }
  return { held, unread };
}

/**
 * Which tokens of the chain's watchlist this address holds, in one grouped call. Only those join the reading: the others
 * are neither remembered nor read one by one, and a node that does not answer costs one error, not one per token.
 */
export async function findHeldWatchlistTokens(args: ReadArgs): Promise<DiscoveredToken[]> {
  const { held, unread } = await readGrouped(args, getWatchlistForChain(args.chainKey));
  if (unread.length <= MAX_READ_APART) return [...held, ...unread];
  // "balance unavailable" marks a partial reading for bal_cache and the API result cache (saveScanResult).
  args.errors.push(`[DEGRADED] token list balance unavailable: ${unread.length} known tokens left unread`);
  return held;
}

export const heldUnreadError = (count: number): string => `[DEGRADED] held token balance unavailable: ${count} contracts left unread`;

/**
 * The tokens the caller already shows and that no search found again: it drops a line missing from a complete reading.
 * One read at zero is gone; one whose balance or name gives no answer leaves the reading incomplete.
 */
export async function findStillHeldTokens(args: ReadArgs & {
  contracts: string[];
  metadata: (contract: string) => Promise<Erc20MetadataResult>;
}): Promise<DiscoveredToken[]> {
  const { held, unread } = await readGrouped(args, args.contracts.map((contract) => ({ contract })));
  let missing = 0;
  // Some chains have no grouped call, and some contracts only answer alone.
  const apart = unread.length <= MAX_READ_APART ? unread : [];
  missing += unread.length - apart.length;
  await Promise.all(apart.map(async (token) => {
    const { decision, skipped, wellFormed } = await readErc20Balance(args.dispatcher, args.rpc, args.endpoints, token.contract, args.owner, args.chainKey);
    if (skipped || decision.degraded || !wellFormed) missing++;
    else if (decision.raw > 0n) held.push(token);
  }));
  const tokens = (await mapWithConcurrencyLimit(held, 8, ({ contract }) => args.metadata(contract))).flatMap(({ token }) => token ?? []);
  missing += held.length - tokens.length;
  if (missing > 0) args.errors.push(heldUnreadError(missing));
  return tokens;
}
