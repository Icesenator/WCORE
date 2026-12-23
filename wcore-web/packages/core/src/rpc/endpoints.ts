import { readBoundedJson } from "./bounded-json.js";
import { getChain } from "../chains/index.js";
import { isAtlasBalanceChain } from "@wcore/shared";
import { getRpcUrls, loadChainlist } from "../chainlist.js";
import { rpcHealth } from "./rpc-health.js";
import { EvmRpc } from "./client.js";

export interface RpcEndpointOptions {
  includeDynamic?: boolean;
  useHealth?: boolean;
  limit?: number;
}

const DYNAMIC_TTL_MS = 6 * 60 * 60 * 1000;
const dynamicRpcCache = new Map<string, { endpoints: string[]; ts: number }>();
const refreshInflight = new Map<string, Promise<string[]>>();
const IDENTITY_OK_TTL_MS = 10 * 60 * 1000;
const IDENTITY_FAILURE_TTL_MS = 60 * 1000;
const identityCache = new Map<string, { matches: boolean; ts: number }>();
const identityInflight = new Map<string, Promise<boolean>>();
/** Au-delà, un nœud est tenu pour arrêté. Mesure du 23/12/2026, 350 nœuds : aucun retard entre deux minutes et deux jours. */
export const LATE_NODE_MS = 60 * 60 * 1000;
const HEAD_TIMEOUT_MS = 2000;
/** Avance tolérée d'un bloc sur notre horloge. Au-delà, il ne sert pas de référence : il ferait passer les autres pour arrêtés. */
const CLOCK_MARGIN_MS = 60 * 1000;
/** Par nœud : heure de la dernière comparaison, et la première, que la lecture attend. */
const headChecks = new Map<string, { ts: number; first: Promise<void> }>();
const stoppedNodes = new Set<string>();
/** Heure du bloc le plus récent déjà vu sur chaque chaîne, tous nœuds confondus. */
const newestHead = new Map<string, number>();

function normalizeChainKey(chainKey: string): string {
  return chainKey.trim().toUpperCase();
}

function dedupe(endpoints: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const endpoint of endpoints) {
    const value = endpoint.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function isUsableRpcUrl(url: string): boolean {
  if (!url.startsWith("https://") || /[{}]/.test(url)) return false;
  try {
    // Anyone may propose a node: a name under a public domain only, never an address, a bare or internal name.
    const { hostname, username, password } = new URL(url);
    return !username && !password && /^(?:[a-z0-9_-]+\.)+[a-z][a-z0-9-]+$/i.test(hostname) && !/\.(?:localhost|local|internal|lan|home|arpa)$/i.test(hostname);
  } catch { return false; }
}

function getStaticRpcEndpoints(chainKey: string): string[] {
  const chain = getChain(normalizeChainKey(chainKey));
  if (!chain) return [];
  if (chain.vm === "COSMOS") {
    return dedupe([chain.API?.RPC_URL, chain.API?.REST_URL, chain.API?.LCD_URL].filter((x): x is string => typeof x === "string"));
  }
  return dedupe([...(chain.RPC?.ENDPOINTS ?? []), chain.RPC?.BLOCKSCOUT_RPC].filter((x): x is string => typeof x === "string"));
}

export { getStaticRpcEndpoints };

function getChainId(chainKey: string): number | undefined {
  const chain = getChain(normalizeChainKey(chainKey));
  const id = chain?.CHAIN?.CHAIN_ID;
  if (typeof id === "number") return id;
  if (typeof id === "string") {
    const parsed = Number(id);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/**
 * Returns the chain's configured `RPC.MAX_LOG_RANGE` (max block span for a
 * single `eth_getLogs` call) when defined and a positive integer. Used by
 * helpers that need to chunk log queries (e.g. the GM on-chain contract scan,
 * where the official Moonriver RPC rejects 10k-block chunks with -32603).
 * Returns `undefined` when the chain has no explicit limit — callers should
 * fall back to a safe default.
 */
export function getChainMaxLogRange(chainKey: string): number | undefined {
  const chain = getChain(normalizeChainKey(chainKey));
  const value = chain?.RPC?.MAX_LOG_RANGE;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function getRpcEndpoints(chainKey: string, options: RpcEndpointOptions = {}): string[] {
  const key = normalizeChainKey(chainKey);
  const staticEndpoints = getStaticRpcEndpoints(key);
  const dynamic = options.includeDynamic !== false ? dynamicRpcCache.get(key) : undefined;
  const dynamicFresh = dynamic && Date.now() - dynamic.ts < DYNAMIC_TTL_MS ? dynamic.endpoints : [];
  const merged = dedupe([...staticEndpoints, ...dynamicFresh]);
  const healthy = options.useHealth === false ? merged : rpcHealth.getHealthyEndpoints(key, merged);
  return typeof options.limit === "number" ? healthy.slice(0, options.limit) : healthy;
}

export async function getVerifiedEvmRpcEndpoints(
  chainKey: string,
  options: RpcEndpointOptions & { rpc?: EvmRpc; signal?: AbortSignal } = {},
): Promise<string[]> {
  const key = normalizeChainKey(chainKey);
  const chain = getChain(key);
  if (!chain || chain.vm !== "EVM" || isAtlasBalanceChain(chain)) return [];
  const expectedChainId = getChainId(key);
  if (!expectedChainId) return [];

  const { limit, ...endpointOptions } = options;
  const endpoints = getRpcEndpoints(key, endpointOptions);
  const staticEndpoints = new Set(getStaticRpcEndpoints(key));
  const rpc = options.rpc ?? new EvmRpc();
  const matches = await Promise.all(endpoints.map(async (endpoint) => (
    !staticEndpoints.has(endpoint) || await endpointMatchesChain(rpc, endpoint, expectedChainId, options.signal)
  )));
  const onChain = endpoints.filter((_, index) => matches[index]);
  await findStoppedNodes(key, onChain, rpc, staticEndpoints);
  const running = onChain.filter((endpoint) => !stoppedNodes.has(endpoint));
  // The listed nodes never outnumber the configured ones, of which one at least must then agree with them.
  // They stand alone only when no configured node is left.
  const configured = running.filter((endpoint) => staticEndpoints.has(endpoint)).length;
  let listedLeft = configured || running.length;
  const verified = running.filter((endpoint) => staticEndpoints.has(endpoint) || listedLeft-- > 0);
  return typeof limit === "number" ? verified.slice(0, limit) : verified;
}

/**
 * Un nœud arrêté répond comme les autres, avec les soldes de son dernier jour. Les nœuds d'une chaîne sont
 * comparés entre eux, jamais à l'horloge : une chaîne arrêtée ou lente garde tous les siens.
 * Toutes les dix minutes, en arrière-plan ; seule la première lecture d'un nœud attend, deux secondes au plus.
 */
function findStoppedNodes(chainKey: string, endpoints: string[], rpc: EvmRpc, configured: ReadonlySet<string>): Promise<unknown> {
  const now = Date.now();
  if (endpoints.some((endpoint) => now - (headChecks.get(endpoint)?.ts ?? 0) > IDENTITY_OK_TTL_MS)) {
    const check = Promise.all(endpoints.map((endpoint) => readHeadTime(rpc, endpoint, { aheadMs: CLOCK_MARGIN_MS }))).then((heads) => {
      // A listed node is believed only when another node has seen as much: alone, it would put all the others aside.
      const seen = heads.filter((at) => at != null).sort((a, b) => b - a);
      const newest = Math.max(newestHead.get(chainKey) ?? 0, seen[1] ?? 0, ...heads.map((at, index) => (configured.has(endpoints[index]!) ? at ?? 0 : 0)));
      newestHead.set(chainKey, newest);
      endpoints.forEach((endpoint, index) => {
        const at = heads[index];
        if (at == null) return;
        if (newest - at > LATE_NODE_MS) stoppedNodes.add(endpoint);
        else stoppedNodes.delete(endpoint);
      });
    });
    for (const endpoint of endpoints) headChecks.set(endpoint, { ts: now, first: headChecks.get(endpoint)?.first ?? check });
  }
  return Promise.all(endpoints.map((endpoint) => headChecks.get(endpoint)?.first));
}

/** Heure (ms) du dernier bloc d'un nœud ; null s'il ne la donne pas, ou s'il annonce un bloc à venir. */
export async function readHeadTime(
  rpc: EvmRpc,
  endpoint: string,
  options: { now?: number; signal?: AbortSignal; aheadMs?: number } = {},
): Promise<number | null> {
  try {
    const block = await rpc.call<{ timestamp?: string } | null>(endpoint, "eth_getBlockByNumber", ["latest", false], { signal: options.signal, timeoutMs: HEAD_TIMEOUT_MS });
    const at = Number(block?.timestamp) * 1000;
    return at > 0 && at < (options.now ?? Date.now()) + (options.aheadMs ?? LATE_NODE_MS) ? at : null;
  } catch {
    return null;
  }
}

async function endpointMatchesChain(
  rpc: EvmRpc,
  endpoint: string,
  expectedChainId: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const cacheKey = `${expectedChainId}:${endpoint}`;
  const cached = identityCache.get(cacheKey);
  if (cached) {
    const ttl = cached.matches ? IDENTITY_OK_TTL_MS : IDENTITY_FAILURE_TTL_MS;
    if (Date.now() - cached.ts < ttl) return cached.matches;
  }

  const existing = identityInflight.get(cacheKey);
  if (existing) return existing;
  const check = rpc.chainId(endpoint, { timeoutMs: 3500, signal })
    .then((actual) => actual === expectedChainId)
    .catch(() => false)
    .then((matches) => {
      identityCache.set(cacheKey, { matches, ts: Date.now() });
      return matches;
    })
    .finally(() => identityInflight.delete(cacheKey));
  identityInflight.set(cacheKey, check);
  return check;
}

/**
 * Retard toléré d'un nœud réservé à la recherche de jetons. Un nœud en retard peut répondre une liste vide,
 * sans erreur, pour un bloc qu'il n'a pas encore : ces derniers blocs sont relus à la lecture suivante.
 */
export const LOG_HEAD_MARGIN_BLOCKS = 100;

/**
 * Nœuds d'une recherche de jetons (eth_getLogs sans adresse de contrat) : ceux réservés à cet usage
 * (RPC.LOG_ENDPOINTS), s'ils sont à jour et de la bonne chaîne, puis ceux de la chaîne.
 */
export async function getLogScanEndpoints(
  chainKey: string,
  endpoints: string[],
  toBlock: string,
  options: { rpc: EvmRpc; signal?: AbortSignal },
): Promise<string[]> {
  const key = normalizeChainKey(chainKey);
  const reserved = getChain(key)?.RPC?.LOG_ENDPOINTS as string[] | undefined;
  const chainId = getChainId(key);
  const minHead = parseInt(toBlock, 16) - LOG_HEAD_MARGIN_BLOCKS;
  if (!reserved?.length || !chainId || !Number.isFinite(minHead)) return endpoints;
  const ready = await Promise.all(reserved.map(async (endpoint) => {
    const head = await options.rpc.blockNumber(endpoint, { timeoutMs: 2000, signal: options.signal }).catch(() => -1);
    return head >= minHead && endpointMatchesChain(options.rpc, endpoint, chainId, options.signal);
  }));
  return dedupe([...reserved.filter((_, index) => ready[index]), ...endpoints]);
}

export function getPrimaryRpcEndpoint(chainKey: string): string | undefined {
  return getRpcEndpoints(chainKey, { limit: 1 })[0];
}

async function validatesChainId(endpoint: string, expectedChainId: number): Promise<boolean> {
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      redirect: "error",
      signal: AbortSignal.timeout(3500),
    });
    if (!res.ok) return false;
    const data = await readBoundedJson(res, 64 * 1024) as { result?: string };
    return Number.parseInt(data.result ?? "", 16) === expectedChainId;
  } catch {
    return false;
  }
}

export async function refreshDynamicRpcEndpoints(chainKey: string, limit = 6): Promise<string[]> {
  const key = normalizeChainKey(chainKey);
  const existing = refreshInflight.get(key);
  if (existing) return existing;

  const promise = (async () => {
    const chain = getChain(key);
    // Zone ATLAS : le RPC listé par Chainlist ne renvoie aucun solde, il n'est jamais importé.
    if (!chain || chain.vm !== "EVM" || isAtlasBalanceChain(chain)) return [];
    const chainId = getChainId(key);
    if (!chainId) return [];

    await loadChainlist();
    const candidates = getRpcUrls(chainId, 20).filter(isUsableRpcUrl);
    const validated: string[] = [];
    for (const candidate of candidates) {
      if (validated.length >= limit) break;
      if (await validatesChainId(candidate, chainId)) validated.push(candidate);
    }
    const deduped = dedupe(validated);
    dynamicRpcCache.set(key, { endpoints: deduped, ts: Date.now() });
    return deduped;
  })().finally(() => refreshInflight.delete(key));

  refreshInflight.set(key, promise);
  return promise;
}

export function warmDynamicRpcEndpoints(chainKeys: string[]): void {
  for (const chainKey of chainKeys) {
    refreshDynamicRpcEndpoints(chainKey).catch(() => {});
  }
}
