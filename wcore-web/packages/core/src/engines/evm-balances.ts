import { CONTRACT_REFUSAL, EvmRpc, RpcDispatcher } from "../rpc/index.js";
import { rpcHealth } from "../rpc/rpc-health.js";
import { resolveBalance, type BalanceDecision, type BalanceVote } from "../balances/index.js";
import type { CacheStore } from "../cache/index.js";
import { decodeUint256, encodeBalanceOf, encodeCustomBalanceCall } from "../tokens/index.js";
import { cacheVote, liveVote, failedLiveVote, cacheEntry, type BalanceCacheEntry } from "./evm-types.js";

// Per-chain block number cache — avoids N × eth_blockNumber calls when
// scanning multiple wallets on the same chain. 30s TTL is safe since blocks
// advance every ~12s (Ethereum) and the log window is thousands of blocks.
export const _blockCache = new Map<string, { block: number; ts: number }>();
export const _BLOCK_CACHE_TTL_MS = 30_000;

function erc20BalanceCacheKey(
  chainKey: string,
  contract: string,
  owner: string,
  customSelector?: string,
  customSelectorExtraArgs?: string[],
): string {
  const base = `token:${chainKey.toLowerCase()}:${contract.toLowerCase()}`;
  if (!customSelector) return `${base}:${owner}`;
  return `${base}:${customSelector.toLowerCase()}:${(customSelectorExtraArgs || []).join(",").toLowerCase()}:${owner}`;
}

function erc20SkipCacheKey(chainKey: string, contract: string, customSelector?: string, customSelectorExtraArgs?: string[]): string {
  const base = `meta:skip:${chainKey.toLowerCase()}:${contract.toLowerCase()}`;
  if (!customSelector) return base;
  return `${base}:${customSelector.toLowerCase()}:${(customSelectorExtraArgs || []).join(",").toLowerCase()}`;
}

/**
 * Picks a usable head block among the endpoints that answered.
 *
 * Block height moves constantly, so the strict-majority consensus used for balances is
 * the wrong tool here: on a fast chain two perfectly healthy endpoints disagree by
 * construction. Requiring exact agreement collapsed discovery to a single block and
 * flagged the whole chain degraded while nothing was actually wrong.
 *
 * The lower median tolerates one lagging and one racing node. A node just behind it is covered by
 * LOG_HEAD_LAG_BLOCKS.
 */
export function pickHeadBlock(values: ReadonlyArray<number>): number | null {
  const sorted = values.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  return sorted[Math.ceil(sorted.length / 2) - 1]!;
}

/**
 * The search stops this many blocks below the head: a node asked for a block it does not have yet refuses the whole
 * range. Nothing is lost, the next reading searches the last LOG_HEAD_MARGIN_BLOCKS again.
 */
const LOG_HEAD_LAG_BLOCKS = 2;

export async function getRecentLogRange(
  dispatcher: RpcDispatcher,
  rpc: EvmRpc,
  endpoints: string[],
  logBlockWindow: number,
  errors: string[],
  chainKey?: string,
  maxLogRange?: number,
): Promise<{ fromBlock: string; toBlock: string }> {
  // Check block cache first — avoids redundant eth_blockNumber across wallets
  let toBlock: number | null = null;
  if (chainKey) {
    const cached = _blockCache.get(chainKey);
    if (cached && Date.now() - cached.ts < _BLOCK_CACHE_TTL_MS) {
      toBlock = cached.block;
    }
  }

  if (toBlock == null) {
    const res = await dispatcher.run(endpoints, (endpoint, rpcOpts) =>
      rpc.blockNumber(endpoint, rpcOpts),
    (value) => String(value));
    // Deliberately ignores res.consensus: see pickHeadBlock. Only a chain where every
    // endpoint failed is a real problem worth reporting.
    const heads = res.attempts
      .filter((a) => a.ok && a.value != null)
      .map((a) => Number(a.value));
    const head = pickHeadBlock(heads);
    if (head == null) {
      errors.push("blockNumber unavailable on every endpoint; token log discovery limited to latest block");
      return { fromBlock: "latest", toBlock: "latest" };
    }
    toBlock = Math.max(0, head - LOG_HEAD_LAG_BLOCKS);
    if (chainKey) _blockCache.set(chainKey, { block: toBlock, ts: Date.now() });
  }

  const effectiveWindow = maxLogRange ? Math.min(logBlockWindow, maxLogRange) : logBlockWindow;
  const fromBlock = Math.max(0, toBlock - Math.max(0, effectiveWindow - 1));
  return {
    fromBlock: `0x${fromBlock.toString(16)}`,
    toBlock: `0x${toBlock.toString(16)}`,
  };
}

/** True when a node of the chain gave this balance during this reading, even if they did not all agree. */
export function answeredLive(decision: BalanceDecision): boolean {
  return decision.votes.some((vote) => vote.source !== "cache" && !vote.error);
}

/** Same proof for a chain without a native balance to read: a head block read now, never the one kept 30 s. */
export async function headAnswersLive(dispatcher: RpcDispatcher, rpc: EvmRpc, endpoints: string[]): Promise<boolean> {
  try {
    const res = await dispatcher.run(endpoints, (endpoint, rpcOpts) => rpc.blockNumber(endpoint, rpcOpts), (value) => String(value));
    return res.attempts.some((a) => a.ok && a.value != null);
  } catch {
    return false;
  }
}

export async function readNativeBalance(
  dispatcher: RpcDispatcher,
  rpc: EvmRpc,
  endpoints: string[],
  address: string,
  chainKey: string,
  cache?: CacheStore,
): Promise<BalanceDecision> {
  const res = await dispatcher.run(endpoints, (endpoint, rpcOpts) =>
    rpc.getBalance(endpoint, address, "latest", rpcOpts),
  (value) => value.toString());

  const votes: BalanceVote[] = [];
  for (const a of res.attempts) {
    if (a.ok && a.value != null) {
      votes.push(liveVote("rpc", BigInt(a.value), false, 0.9, a.endpoint));
    } else {
      votes.push(failedLiveVote("rpc", String(a.error ?? "balance fetch failed")));
    }
  }

  // If dispatcher found strict majority, mark matching votes as consensus
  if (res.consensus && res.value != null) {
    const consensusRaw = BigInt(res.value);
    if (res.attempts.length === 0) {
      // Backward-compat: synthesize a vote when attempts aren't populated (e.g. test mocks)
      votes.push(liveVote("rpc", consensusRaw, true, 0.9, undefined));
    } else {
      for (const v of votes) {
        if (v.raw === consensusRaw && v.source === "rpc") v.consensus = true;
      }
    }
  }

  // Add cache vote from native balance cache
  if (cache) {
    const ccKey = `native:${chainKey.toLowerCase()}:${address}`;
    try {
      const cached = await cache.get<BalanceCacheEntry>(ccKey);
      const cv = cacheVote(cached);
      if (cv) votes.push(cv);
    } catch { /* cache miss */ }
  }

  const decision = resolveBalance(votes);

  // Record rpcHealth based on decision outcome
  if (decision.source === "rpc" && !decision.degraded) {
    const winner = decision.votes.find((v) => v.source === "rpc" && v.endpoint && v.raw === decision.raw);
    if (winner?.endpoint) rpcHealth.recordSuccess(chainKey, winner.endpoint);
  } else if (decision.degraded || decision.source === "none") {
    // Only the nodes that did not answer: neither a contract's refusal nor a disagreement is an outage.
    for (const a of res.attempts) if (!a.ok && !CONTRACT_REFUSAL.test(String(a.error))) rpcHealth.recordFailure(chainKey, a.endpoint);
  }

  // Persist cache on reliable live success, including confirmed zero balances.
  if (!decision.degraded && decision.source !== "cache" && decision.confidence >= 0.65 && cache) {
    const ccKey = `native:${chainKey.toLowerCase()}:${address}`;
    cache.set(ccKey, cacheEntry(decision), 3600_000).catch(() => {});
  }

  return decision;
}

export async function canServeEmptyCache(
  dispatcher: RpcDispatcher,
  rpc: EvmRpc,
  endpoints: string[],
  address: string,
  chainKey: string,
  cache: CacheStore | undefined,
  disableNative: boolean,
): Promise<boolean> {
  if (disableNative) return false;
  try {
    const decision = await readNativeBalance(dispatcher, rpc, endpoints, address, chainKey, cache);
    return decision.raw === 0n && !decision.degraded && decision.source !== "none";
  } catch {
    return false;
  }
}

/** A balance answer is a full ABI word (32 bytes or more); anything shorter proves nothing. */
export function isAbiWord(value: string): boolean {
  return /^0x[0-9a-fA-F]{64,}$/.test(String(value).trim());
}

export async function readErc20Balance(
  dispatcher: RpcDispatcher,
  rpc: EvmRpc,
  endpoints: string[],
  contract: string,
  owner: string,
  chainKey: string,
  cache?: CacheStore,
  customSelector?: string,
  customSelectorExtraArgs?: string[],
): Promise<{ decision: BalanceDecision; skipped: boolean; wellFormed?: boolean }> {
  // Check skip cache — non-ERC20 tokens flagged by a previous scan
  if (cache) {
    const skipKey = erc20SkipCacheKey(chainKey, contract, customSelector, customSelectorExtraArgs);
    try {
      const skip = await cache.get<{ reason: string }>(skipKey);
      if (skip) return { decision: { raw: 0n, source: "none", confidence: 0, degraded: false, reason: "non_erc20_skip", votes: [] }, skipped: true };
    } catch { /* ignore */ }
  }

  const data = customSelector ? encodeCustomBalanceCall(owner, customSelector, customSelectorExtraArgs) : encodeBalanceOf(owner);
  const res = await dispatcher.run(endpoints, (endpoint, rpcOpts) =>
    rpc.ethCall(endpoint, contract, data, "latest", rpcOpts),
  (value) => value.toLowerCase());

  const votes: BalanceVote[] = [];
  const decode = decodeUint256;
  for (const a of res.attempts) {
    if (a.ok && a.value && !isAbiWord(a.value)) {
      // "0x" or a truncated word decodes to 0n but proves nothing: never a live vote.
      votes.push(failedLiveVote("rpc", "malformed_balance_word"));
    } else if (a.ok && a.value) {
      const raw = decode(a.value);
      votes.push(liveVote("rpc", raw, false, 0.9, a.endpoint));
    } else {
      votes.push(failedLiveVote("rpc", String(a.error ?? "eth_call failed")));
    }
  }

  const consensusWellFormed = res.consensus === true && typeof res.value === "string" && isAbiWord(res.value);
  if (res.consensus && res.value && consensusWellFormed) {
    const decoded = decode(res.value);
    if (res.attempts.length === 0) {
      // Backward-compat: synthesize a vote when attempts aren't populated (e.g. test mocks)
      votes.push(liveVote("rpc", decoded, true, 0.9, undefined));
    } else {
      for (const v of votes) {
        if (v.raw === decoded && v.source === "rpc") v.consensus = true;
      }
    }
  }

  // Add cache vote from token balance cache
  if (cache) {
    const tcKey = erc20BalanceCacheKey(chainKey, contract, owner, customSelector, customSelectorExtraArgs);
    try {
      const cached = await cache.get<BalanceCacheEntry>(tcKey);
      const cv = cacheVote(cached);
      if (cv) votes.push(cv);
    } catch { /* cache miss */ }
  }

  const decision = resolveBalance(votes);

  // Every node refused → flag as non-ERC20 for future scans, for every wallet.
  const refusals = res.attempts.filter((a) => !a.ok && CONTRACT_REFUSAL.test(String(a.error ?? ""))).length;
  const allRefused = refusals > 0 && refusals === res.attempts.length;
  // A silent node says nothing about the contract: the strict majority that confirms a balance also confirms a
  // refusal, when no node and no cache gives any balance. Never flagged: the next scan asks again.
  // Several nodes that all answer, none with a balance, say the same thing as a refusal.
  const allMalformed = res.attempts.length > 1 && res.attempts.every((a) => a.ok && typeof a.value === "string" && !isAbiWord(a.value));
  if (cache && allMalformed) {
    cache.set(erc20SkipCacheKey(chainKey, contract, customSelector, customSelectorExtraArgs), { reason: "malformed" }, 24 * 60 * 60 * 1000).catch(() => {});
  }
  const mostRefused = decision.reason === "no_votes" && refusals * 2 > res.attempts.length;
  if (cache && (allRefused || mostRefused)) {
    const skipKey = erc20SkipCacheKey(chainKey, contract, customSelector, customSelectorExtraArgs);
    if (allRefused) cache.set(skipKey, { reason: "non-erc20" }, 24 * 60 * 60 * 1000).catch(() => {});
    return { decision: { raw: 0n, source: "none", confidence: 0, degraded: false, reason: "non_erc20_revert", votes }, skipped: true };
  }

  // Health recording
  if (decision.source === "rpc" && !decision.degraded) {
    const winner = decision.votes.find((v) => v.source === "rpc" && v.endpoint && v.raw === decision.raw);
    if (winner?.endpoint) rpcHealth.recordSuccess(chainKey, winner.endpoint);
  } else if (decision.degraded || decision.source === "none") {
    // Only the nodes that did not answer: neither a contract's refusal nor a disagreement is an outage.
    for (const a of res.attempts) if (!a.ok && !CONTRACT_REFUSAL.test(String(a.error))) rpcHealth.recordFailure(chainKey, a.endpoint);
  }

  // Persist cache on reliable live success, including confirmed zero balances, never from a
  // malformed answer ("0x" or a truncated word).
  if (consensusWellFormed && !decision.degraded && decision.source !== "cache" && decision.confidence >= 0.65 && cache) {
    const tcKey = erc20BalanceCacheKey(chainKey, contract, owner, customSelector, customSelectorExtraArgs);
    cache.set(tcKey, cacheEntry(decision), 3600_000).catch(() => {});
  }

  // A balance is only a full ABI word: "0x" or a short answer decodes to 0n but proves nothing.
  return { decision, skipped: false, wellFormed: consensusWellFormed };
}
