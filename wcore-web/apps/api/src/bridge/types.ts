import type {
  BridgeProviderId,
  BridgeProviderResult,
  BridgeQuoteRequest,
  BridgeStatusResponse,
  BridgeToken,
  PreparedBridge,
} from "@wcore/shared";

import type { FeeSetting } from "./fees.js";

/** The executable quote asked for one wallet: the only place a user address leaves WCORE, and only after the user acted. */
export interface PrepareRequest extends BridgeQuoteRequest {
  user: string;
  /** Tool of the route the user looked at (LI.FI: restricts the bridge used). */
  tool?: string;
  fee?: FeeSetting | null;
  integrator?: string;
}

export type PrepareOutcome =
  | { status: "ok"; prepared: PreparedBridge }
  | { status: "no_route" | "unavailable" | "quota" | "unsupported" };

export interface StatusRequest {
  fromChainId: number;
  toChainId: number;
  txHash?: string;
  requestId?: string;
}

/** One bridge aggregator: chains, tokens and quotes (lot 1, read only), then executable quotes and status (lot 2). */
export interface ProviderAdapter {
  id: BridgeProviderId;
  enabled: boolean;
  /** chainId -> provider slug or name. Throws when the list cannot be read. */
  listChains(signal: AbortSignal): Promise<Map<number, string>>;
  listTokens(chainId: number, signal: AbortSignal): Promise<BridgeToken[]>;
  /** Never throws: failures are a status. */
  quote(req: BridgeQuoteRequest, signal: AbortSignal): Promise<BridgeProviderResult>;
  /** Never throws. Only called when execution is switched on. */
  prepare(req: PrepareRequest, signal: AbortSignal): Promise<PrepareOutcome>;
  /** Never throws: anything unreadable or not matching the request is `unknown`. */
  status(req: StatusRequest, signal: AbortSignal): Promise<BridgeStatusResponse>;
}

export interface AdapterDeps {
  fetch: typeof fetch;
  apiKey: string | undefined;
}
