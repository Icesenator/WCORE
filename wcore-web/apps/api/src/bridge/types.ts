import type { BridgeProviderId, BridgeProviderResult, BridgeQuoteRequest, BridgeToken } from "@wcore/shared";

/** One bridge aggregator, read only: chains, tokens and quotes. No signature, no user address. */
export interface ProviderAdapter {
  id: BridgeProviderId;
  enabled: boolean;
  /** chainId -> provider slug or name. Throws when the list cannot be read. */
  listChains(signal: AbortSignal): Promise<Map<number, string>>;
  listTokens(chainId: number, signal: AbortSignal): Promise<BridgeToken[]>;
  /** Never throws: failures are a status. */
  quote(req: BridgeQuoteRequest, signal: AbortSignal): Promise<BridgeProviderResult>;
}

export interface AdapterDeps {
  fetch: typeof fetch;
  apiKey: string | undefined;
}
