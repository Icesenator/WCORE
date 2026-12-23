import type { BridgeProviderId, BridgeProviderResult, BridgeProviderStatus, BridgeQuoteRequest, BridgeStatusState, BridgeToken } from "@wcore/shared";
import { formatUnits } from "viem";

/** Pure helpers of the /bridge page. */
export function quoteKey(req: BridgeQuoteRequest): string {
  return [req.fromChainId, req.toChainId, req.fromToken, req.toToken, req.amountRaw].join("|");
}

/** An answer is only shown under the exact request it answers. */
export function visibleResults(current: BridgeQuoteRequest | null, answer: { key: string; results: BridgeProviderResult[] } | null): BridgeProviderResult[] {
  return current && answer && answer.key === quoteKey(current) ? answer.results : [];
}

const MESSAGES: Record<BridgeProviderStatus, string> = {
  ok: "",
  no_route: "No route for this pair and amount",
  unavailable: "Provider unavailable, try again",
  quota: "Quote limit reached, try again later",
  disabled: "Not enabled yet",
  unsupported: "Chain not supported",
};

export function statusMessage(status: BridgeProviderStatus): string {
  return MESSAGES[status];
}

export function minutesLabel(etaSec: number | null): string {
  if (etaSec === null) return "—";
  return etaSec < 60 ? `~${etaSec} s` : `~${Math.ceil(etaSec / 60)} min`;
}

/** "No known route" is a claim: never made while a provider list could not be read. */
export function noKnownRoute(linkCount: number, stale: readonly BridgeProviderId[], results: readonly BridgeProviderResult[]): boolean {
  return linkCount === 0 && stale.length === 0 && !results.some((r) => r.routes.length > 0);
}

const SHOWN_DECIMALS = 8;

/** Raw units to text, cut at eight decimals (never rounded up); a tiny amount is shown in full. */
export function formatReceived(raw: string, decimals: number): string {
  const full = formatUnits(BigInt(raw), decimals);
  const [whole, fraction = ""] = full.split(".");
  const cut = fraction.slice(0, SHOWN_DECIMALS).replace(/0+$/, "");
  const short = cut ? `${whole}.${cut}` : whole!;
  return Number(short) === 0 ? full : short;
}

const STATE_LABELS: Record<BridgeStatusState, string> = {
  pending: "In progress",
  completed: "Completed",
  refunded: "Refunded",
  failed: "Failed",
  unknown: "Status unknown, check the explorer",
};

export function stateLabel(state: BridgeStatusState): string {
  return STATE_LABELS[state];
}

export const isFinalState = (state: BridgeStatusState): boolean => state === "completed" || state === "refunded" || state === "failed";

/** Explorer link of a transaction, only for an http(s) explorer base. */
export function explorerTxUrl(base: string | undefined, hash: string): string | null {
  if (!base || !/^https?:\/\//i.test(base)) return null;
  return `${base.replace(/\/+$/, "")}/tx/${hash}`;
}

export const shortAddress = (address: string): string => `${address.slice(0, 6)}…${address.slice(-4)}`;

export function explorerAddressUrl(base: string | undefined, address: string): string | null {
  if (!base || !/^https?:\/\//i.test(base)) return null;
  return `${base.replace(/\/+$/, "")}/address/${address}`;
}

/** Status query of a bridge sent from this browser. */
export function statusQuery(entry: { provider: BridgeProviderId; txHash: string; requestId: string; fromChainId: number; toChainId: number }): string {
  const params = new URLSearchParams({ provider: entry.provider, fromChainId: String(entry.fromChainId), toChainId: String(entry.toChainId) });
  if (entry.provider === "relay") params.set("requestId", entry.requestId);
  else params.set("txHash", entry.txHash);
  return params.toString();
}

/** A ticker can be copied: a token outside WCORE's registry always shows its contract. */
export function tokenLabel(t: BridgeToken): string {
  if (t.native) return `${t.symbol} (native)`;
  return t.verified ? t.symbol : `${t.symbol} · ${shortAddress(t.address)}`;
}

/** The same token on the other chain, picked for the visitor: only among the contracts WCORE knows. */
export const sameTicker = (tokens: readonly BridgeToken[], token: BridgeToken | undefined): BridgeToken | undefined =>
  tokens.find((t) => t.verified && t.symbol === token?.symbol);
