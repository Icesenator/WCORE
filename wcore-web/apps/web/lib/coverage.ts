import { CEX_PROVIDERS, GM_FACTORIES, WEB_ONLY_CHAIN_KEYS, isRetiredChain } from "@wcore/shared";

export interface CoverageStats {
  chainConfigCount: number;
  cexProviderCount: number;
  gmEnabledChainCount: number;
}

// next.config.mjs snapshots identities at build/dev startup. Keep the shared
// retirement policy here without importing NodeNext registry modules in Next.
const registrySnapshot = process.env.WCORE_COVERAGE_REGISTRY;
if (!registrySnapshot) throw new Error("Missing build-time chain registry snapshot");
const registryIdentities: string[][] = JSON.parse(registrySnapshot);
const chainConfigCount = registryIdentities.filter((identities) =>
  !identities.some(isRetiredChain),
).length + WEB_ONLY_CHAIN_KEYS.length;

export function getCoverageStats(): CoverageStats {
  return {
    chainConfigCount,
    cexProviderCount: CEX_PROVIDERS.length,
    gmEnabledChainCount: Object.keys(GM_FACTORIES).length,
  };
}
