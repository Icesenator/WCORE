import { GASZIP_CHAIN_IDS, OFFICIAL_BRIDGES, type BridgeChainsResponse, type BridgeProviderId } from "@wcore/shared";

import type { ProviderAdapter } from "./types.js";

export interface RegistryChain {
  key: string;
  chainId: number;
  name: string;
}

interface RegistryEntry {
  key: string;
  vm: string;
  CHAIN?: { CHAIN_ID?: number | string; NAME?: string };
}

/** The chains the bridge offers: active EVM entries of the WCORE registry, one per chain id. */
export function registryChains(list: readonly RegistryEntry[], isDisabled: (key: string) => boolean): RegistryChain[] {
  const byId = new Map<number, RegistryChain>();
  for (const c of list) {
    const chainId = Number(c.CHAIN?.CHAIN_ID ?? 0);
    if (c.vm !== "EVM" || !(chainId > 0) || byId.has(chainId) || isDisabled(c.key)) continue;
    byId.set(chainId, { key: c.key, chainId, name: c.CHAIN?.NAME ?? c.key });
  }
  return [...byId.values()];
}

export interface CoverageService {
  get(): Promise<BridgeChainsResponse>;
}

const TTL_MS = 3_600_000;
const RETRY_MS = 60_000;
const TIMEOUT_MS = 10_000;

/** A provider chain list cached an hour; a failure keeps the last good list and flags it. */
function cachedList(adapter: ProviderAdapter, now: () => number) {
  let list = new Map<number, string>();
  let failed = false;
  let nextAt = -Infinity;
  let pending: Promise<void> | null = null;
  async function refresh() {
    try {
      list = await adapter.listChains(AbortSignal.timeout(TIMEOUT_MS));
      failed = false;
      nextAt = now() + TTL_MS;
    } catch {
      failed = true;
      nextAt = now() + RETRY_MS;
    } finally {
      pending = null;
    }
  }
  return {
    id: adapter.id,
    async read() {
      if (now() >= nextAt) await (pending ??= refresh());
      return { list, failed };
    },
  };
}

export function createCoverage(deps: { chains: () => RegistryChain[]; adapters: ProviderAdapter[]; now?: () => number }): CoverageService {
  const now = deps.now ?? Date.now;
  const lists = deps.adapters.map((adapter) => cachedList(adapter, now));
  return {
    async get() {
      const read = await Promise.all(lists.map(async (l) => ({ id: l.id, ...(await l.read()) })));
      const of = (id: BridgeProviderId) => read.find((r) => r.id === id)?.list;
      const lifi = of("lifi");
      const relay = of("relay");
      return {
        chains: deps.chains().map(({ key, chainId, name }) => ({
          key,
          chainId,
          name,
          lifi: lifi?.has(chainId) ?? false,
          relaySlug: relay?.get(chainId) ?? null,
          gaszip: GASZIP_CHAIN_IDS.has(chainId),
          officialBridge: OFFICIAL_BRIDGES[chainId] ?? null,
        })),
        stale: read.filter((r) => r.failed).map((r) => r.id),
      };
    },
  };
}
