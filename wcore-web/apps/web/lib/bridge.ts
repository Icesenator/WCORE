import type { BridgeProviderId, BridgeProviderResult, BridgeProviderStatus, BridgeQuoteRequest } from "@wcore/shared";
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
