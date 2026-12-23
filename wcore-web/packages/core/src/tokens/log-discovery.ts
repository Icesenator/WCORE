import { EvmRpc, RpcDispatcher } from "../rpc/index.js";
import { TRANSFER_EVENT_TOPIC } from "./abi.js";
import {
  LOG_PAGINATION_MAX_CHUNKS_PER_DIRECTION,
  formatPartialCoverageError,
  formatSkippedBlocks,
  planLogChunks,
  type LogCoverage,
} from "./log-pagination.js";

export interface TransferLog {
  address: string;
  topics?: string[];
}

export interface TransferLogDiscoveryParams {
  address: string;
  endpoints: string[];
  dispatcher: RpcDispatcher;
  rpc: EvmRpc;
  fromBlock?: string;
  toBlock?: string;
  /** Taille maximale d'un segment eth_getLogs, en blocs. Absent : toute la plage en un appel. */
  maxBlockRange?: number;
  /** Budget de segments par direction pour ce scan. */
  maxChunksPerDirection?: number;
  /** Segments en vol par direction ; défaut LOG_CHUNK_CONCURRENCY. */
  chunkConcurrency?: number;
  /** Fin du scan : plus aucune demande après elle. */
  signal?: AbortSignal;
  /** Blocs non lus depuis la dernière lecture, trop anciens pour `fromBlock` (resumeFromCursor). */
  skipped?: { chainKey: string; blocks: number };
}

export interface TransferLogDiscoveryResult {
  contracts: string[];
  errors: string[];
  /** Couverture vérifiable de la fenêtre, absente quand la tête de chaîne est inconnue. */
  coverage?: LogCoverage;
}

const LOG_CHUNK_CONCURRENCY = 2;

async function discoverLogsInRange(
  _dispatcher: RpcDispatcher,
  endpoints: string[],
  rpc: EvmRpc,
  topics: (string | null)[],
  fromBlock: string,
  toBlock: string,
  signal?: AbortSignal,
): Promise<{ contracts: string[]; errors: string[]; ok: boolean }> {
  // Discovery doesn't need consensus — just find contracts. Fallback to next endpoint if one fails.
  const found = new Set<string>();
  const errors: string[] = [];
  const filter = { fromBlock, toBlock, topics };
  for (const endpoint of endpoints) {
    if (signal?.aborted) break;
    try {
      const logs = await rpc.call<TransferLog[]>(endpoint, "eth_getLogs", [filter], { signal });
      for (const log of logs ?? []) {
        const contract = normalizeAddress(log.address);
        if (contract) found.add(contract);
      }
      // v4.16.66(web): un fallback réussi ne propage PAS les échecs des
      // endpoints précédents. Sinon une simple avance de tête de bloc d'un
      // nœud ("after last accepted block" / "block not found ... not yet
      // available") empoisonnait errors[] et basculait le scan en dégradé
      // alors que la découverte a abouti. La santé RPC est déjà tracée par
      // rpc-health ; ici seul le résultat final compte.
      return { contracts: [...found], errors: [], ok: true };
    } catch (err) {
      errors.push(`${endpoint}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { contracts: [], errors, ok: false };
}

const toHex = (n: number) => `0x${n.toString(16)}`;

export async function discoverTokensByTransferLogs(params: TransferLogDiscoveryParams): Promise<TransferLogDiscoveryResult> {
  const addressTopic = topicForAddress(params.address);
  const fromBlock = params.fromBlock ?? "latest";
  const toBlock = params.toBlock ?? "latest";
  const found = new Set<string>();
  const errors: string[] = [];
  if (params.skipped?.blocks) {
    errors.push(formatSkippedBlocks(params.skipped.blocks));
    console.log(`${params.skipped.chainKey}: ${errors[0]}`);
  }

  const fromNum = parseInt(String(fromBlock), 16);
  const toNum = parseInt(String(toBlock), 16);
  // « latest » : la tête de chaîne est inconnue, un seul appel, sans découpage ni couverture.
  const numeric = !isNaN(fromNum) && !isNaN(toNum) && toNum >= fromNum;
  const chunkSize = params.maxBlockRange ?? toNum - fromNum + 1;
  const plan = numeric ? planLogChunks(fromNum, toNum, chunkSize) : [];
  const budget = Math.max(1, Math.min(params.maxChunksPerDirection ?? LOG_PAGINATION_MAX_CHUNKS_PER_DIRECTION, plan.length));
  const concurrency = Math.max(1, Math.min(params.chunkConcurrency ?? LOG_CHUNK_CONCURRENCY, LOG_CHUNK_CONCURRENCY));

  async function discoverForTopicIndex(topicIndex: 1 | 2): Promise<{ contracts: string[]; errors: string[]; ok: boolean[]; attempted: number }> {
    const topicFound = new Set<string>();
    const topicErrors: string[] = [];
    const topics = topicIndex === 1
      ? [TRANSFER_EVENT_TOPIC, addressTopic]
      : [TRANSFER_EVENT_TOPIC, null, addressTopic];
    const ok: boolean[] = [];
    let attempted = 0;

    if (numeric) {
      const newest = Math.min(budget, plan.length) - 1;
      // The newest chunk first: a refusal on the way must not hide what was just received. Then parallel groups,
      // oldest first, so the covered prefix stays contiguous.
      const order = [newest, ...plan.keys()].slice(0, newest + 1);
      for (let i = 0; i < order.length; i += concurrency) {
        const group = order.slice(i, i + concurrency);
        attempted += group.length;
        const results = await Promise.all(group.map((index) =>
          discoverLogsInRange(params.dispatcher, params.endpoints, params.rpc, topics, toHex(plan[index]![0]), toHex(plan[index]![1]), params.signal),
        ));
        let groupFailed = false;
        results.forEach((result, j) => {
          topicErrors.push(...result.errors);
          for (const c of result.contracts) topicFound.add(c);
          ok[group[j]!] = result.ok;
          if (!result.ok && group[j] !== newest) groupFailed = true;
        });
        // Un groupe en échec arrête le parcours (pas de rafale contre un nœud en 400/429/502) ;
        // la suite est reportée au scan suivant via le curseur.
        if (groupFailed) break;
      }
    } else {
      attempted = 1;
      const result = await discoverLogsInRange(
        params.dispatcher, params.endpoints, params.rpc, topics, fromBlock, toBlock, params.signal,
      );
      topicErrors.push(...result.errors);
      for (const c of result.contracts) topicFound.add(c);
      ok.push(result.ok);
    }
    return { contracts: [...topicFound], errors: topicErrors, ok, attempted };
  }

  const results = await Promise.all([discoverForTopicIndex(1), discoverForTopicIndex(2)]);
  for (const result of results) {
    errors.push(...result.errors);
    for (const c of result.contracts) found.add(c);
  }

  if (!numeric) return { contracts: [...found], errors };

  // Préfixe contigu réussi par direction, puis minimum des deux directions.
  const prefixEnd = (ok: boolean[]): number | null => {
    let end: number | null = null;
    for (let i = 0; i < ok.length; i++) {
      if (!ok[i]) break;
      end = plan[i]![1];
    }
    return end;
  };
  const ends = results.map((r) => prefixEnd(r.ok));
  const completeThrough = ends.some((e) => e == null) ? null : Math.min(...(ends as number[]));
  const complete = completeThrough === toNum;
  const coverage: LogCoverage = {
    fromBlock: fromNum,
    toBlock: toNum,
    chunkSize,
    chunksPlanned: plan.length * 2,
    chunksAttempted: results.reduce((s, r) => s + r.attempted, 0),
    chunksSucceeded: results.reduce((s, r) => s + r.ok.filter(Boolean).length, 0),
    completeThrough,
    complete,
    pendingFrom: complete ? null : (completeThrough == null ? fromNum : completeThrough + 1),
  };
  // Une couverture incomplète n'est jamais silencieuse : ce marqueur n'est pas bénin et garde
  // le scan DEGRADED tant que la fenêtre n'est pas couverte.
  if (!complete) errors.push(formatPartialCoverageError(coverage));
  return { contracts: [...found], errors, coverage };
}

export function topicForAddress(address: string): string {
  const normalized = normalizeAddress(address);
  if (!normalized) throw new Error("invalid EVM address");
  return `0x${normalized.replace(/^0x/, "").padStart(64, "0")}`;
}

function normalizeAddress(address: string): string | null {
  const value = String(address || "").trim().toLowerCase();
  return /^0x[0-9a-f]{40}$/.test(value) ? value : null;
}
