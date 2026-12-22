import { getChain } from "../chains/index.js";
import { EvmRpc } from "./client.js";
import { getRpcEndpoints } from "./endpoints.js";

/** Live chains can stay long without a block: up to 43 h on AppChain, measured on 2026-12-22. */
const HALTED_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
/** Older than this, a block is compared with the other nodes'; newer than now by this much, it is ignored. */
const HOUR_MS = 60 * 60 * 1000;
const MAX_NODES = 5;

export interface ChainHead {
  /** Time of the latest block seen on any node. */
  lastBlockAt: string;
  /** Only when at least two nodes answered and none has a block of the last seven days. */
  halted?: true;
}

/**
 * Time of a chain's latest block. A halted chain still serves its final balances, so a scan of it
 * succeeds and looks fresh (ZetaChain, Harmony). The freshest node decides: some lag by weeks.
 * One call on a live chain; the other nodes are asked only when the first is silent or an hour late.
 */
export async function readChainHead(
  chainKey: string,
  opts: { rpc?: EvmRpc; signal?: AbortSignal; now?: number } = {},
): Promise<ChainHead | null> {
  if (getChain(chainKey)?.vm !== "EVM") return null;
  const rpc = opts.rpc ?? new EvmRpc();
  const now = opts.now ?? Date.now();
  const read = async (endpoint: string): Promise<number | null> => {
    try {
      const block = await rpc.call<{ timestamp?: string } | null>(endpoint, "eth_getBlockByNumber", ["latest", false], { signal: opts.signal });
      const at = Number(block?.timestamp) * 1000;
      return at > 0 && at < now + HOUR_MS ? at : null;
    } catch {
      return null;
    }
  };
  const [first, ...others] = getRpcEndpoints(chainKey, { useHealth: false, includeDynamic: false, limit: MAX_NODES });
  if (!first) return null;
  const heads = [await read(first)];
  if (heads[0] == null || now - heads[0] > HOUR_MS) heads.push(...await Promise.all(others.map(read)));
  const seen = heads.filter((at): at is number => at != null);
  if (seen.length === 0) return null;
  const latest = Math.max(...seen);
  return { lastBlockAt: new Date(latest).toISOString(), ...(seen.length >= 2 && now - latest > HALTED_AFTER_MS ? { halted: true as const } : {}) };
}
