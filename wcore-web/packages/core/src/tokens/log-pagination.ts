import { getChain } from "../chains/index.js";
import { LOG_HEAD_MARGIN_BLOCKS } from "../rpc/endpoints.js";

/**
 * Pagination bornée d'eth_getLogs (P2-CHAIN-LOG-RANGE-OPENLEDGER-ZKLINK, 2026-11-09).
 *
 * Certains nœuds refusent plus de N blocs par appel (rpc.openledger.xyz, Pocket zkLink Nova :
 * HTTP 400 -32602 au-delà de 1 000). Plafonner la fenêtre tronquerait silencieusement la
 * découverte ; on découpe donc la fenêtre existante en segments contigus de N blocs au plus.
 * Une couverture incomplète reste PARTIAL et borne le curseur incrémental au dernier bloc
 * couvert sans trou : la suite est reprise au scan suivant, jamais déclarée couverte.
 */

/** Budget par direction (from/to) et par scan, sauf `RPC.MAX_LOG_SCAN_BLOCKS`. */
export const LOG_PAGINATION_MAX_CHUNKS_PER_DIRECTION = 40;
/** Segment des chaînes sans limite connue. Plusieurs acceptent 5 000 blocs et en refusent 10 000. */
const DEFAULT_LOG_CHUNK_BLOCKS = 5_000;

export interface LogCoverage {
  fromBlock: number;
  toBlock: number;
  chunkSize: number;
  /** Segments prévus (2 directions). */
  chunksPlanned: number;
  /** Segments lancés (2 directions). */
  chunksAttempted: number;
  /** Segments réussis (2 directions). */
  chunksSucceeded: number;
  /** Dernier bloc couvert sans trou depuis fromBlock dans les deux directions, ou null. */
  completeThrough: number | null;
  complete: boolean;
  /** Premier bloc restant à couvrir, ou null si la fenêtre est complète. */
  pendingFrom: number | null;
}

/** Segments inclusifs, contigus, sans doublon : [from..to] découpé en tranches de `size` blocs, la plus récente entière. */
export function planLogChunks(fromBlock: number, toBlock: number, size: number): Array<[number, number]> {
  if (!Number.isInteger(size) || size <= 0) throw new Error(`invalid log chunk size: ${size}`);
  const chunks: Array<[number, number]> = [];
  for (let end = toBlock; end >= fromBlock; end -= size) chunks.push([Math.max(end - size + 1, fromBlock), end]);
  return chunks.reverse();
}

/**
 * Découpage de la recherche, en blocs. `chunkSize` : `RPC.MAX_LOG_RANGE` (limite des nœuds de la chaîne, lue aussi
 * par le GM), sinon `RPC.LOG_CHUNK_BLOCKS` (cette recherche seule). `maxBlocks` : jusqu'où une lecture peut remonter.
 */
export function resolveLogPagination(chainKey: string): { chunkSize: number; maxBlocks: number } {
  const rpc = getChain(String(chainKey || "").trim().toUpperCase())?.RPC;
  const chunkSize = Number(rpc?.MAX_LOG_RANGE ?? rpc?.LOG_CHUNK_BLOCKS ?? DEFAULT_LOG_CHUNK_BLOCKS);
  return { chunkSize, maxBlocks: Number(rpc?.MAX_LOG_SCAN_BLOCKS ?? LOG_PAGINATION_MAX_CHUNKS_PER_DIRECTION * chunkSize) };
}

/**
 * Premier bloc à parcourir quand une lecture précédente a laissé un curseur : le suivant, même plus vieux que la
 * fenêtre habituelle, sinon personne ne lirait les blocs entre les deux. Au-delà de `maxBlocks`, les plus anciens
 * sont abandonnés : `skippedBlocks` les compte.
 */
export function resumeFromCursor(cursor: number, currentBlock: number, maxBlocks: number): { fromBlock: string; skippedBlocks: number } {
  const from = Math.max(cursor + 1, currentBlock - maxBlocks + 1);
  return { fromBlock: `0x${from.toString(16)}`, skippedBlocks: from - cursor - 1 };
}

/**
 * Prochaine valeur du curseur incrémental, ou undefined pour ne pas l'écrire (l'ancien reste).
 * - Logs non parcourus (explorateur suffisant) : tête de fenêtre.
 * - Sinon jamais au-delà du dernier bloc couvert sans trou, ni dans les derniers blocs de la fenêtre
 *   (LOG_HEAD_MARGIN_BLOCKS), jamais en arrière.
 */
export function nextDiscoveryCursor(params: {
  currentBlock: number;
  cachedLastBlock?: number;
  coverage?: LogCoverage;
}): number | undefined {
  const { currentBlock, cachedLastBlock, coverage } = params;
  if (!coverage) return currentBlock > 0 ? currentBlock : undefined;
  if (coverage.completeThrough == null) return undefined;
  const target = Math.min(coverage.completeThrough, coverage.toBlock - LOG_HEAD_MARGIN_BLOCKS);
  if (target <= 0) return undefined;
  if (cachedLastBlock != null && target <= cachedLastBlock) return undefined;
  return target;
}

/** Dit par la lecture, sans la dégrader (API : liste bénigne) : la suivante ne pourra pas faire mieux. */
export function formatSkippedBlocks(blocks: number): string {
  return `[logs] SKIPPED ${blocks} blocks since the last reading: too old to be searched`;
}

export function formatPartialCoverageError(c: LogCoverage): string {
  const covered = c.completeThrough == null ? "none" : `0x${c.fromBlock.toString(16)}-0x${c.completeThrough.toString(16)}`;
  const pending = c.pendingFrom == null ? "none" : `0x${c.pendingFrom.toString(16)}-0x${c.toBlock.toString(16)}`;
  return `[logs] PARTIAL coverage ${covered} of 0x${c.fromBlock.toString(16)}-0x${c.toBlock.toString(16)}; pending ${pending}; chunks ${c.chunksSucceeded}/${c.chunksPlanned}`;
}
