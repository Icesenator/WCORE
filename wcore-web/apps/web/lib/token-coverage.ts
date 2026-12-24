import type { ChainScan } from "@wcore/shared";

/** Names of the chains read where a token received long ago may be missing, each once. */
export function chainsReadingRecentTokens(chains: ReadonlyArray<Pick<ChainScan, "chainKey" | "chainName" | "tokenCoverage">>): string[] {
  const names = new Map(chains.filter((c) => c.tokenCoverage === "recent").map((c) => [c.chainKey, c.chainName]));
  return [...names.values()].sort((a, b) => a.localeCompare(b));
}
