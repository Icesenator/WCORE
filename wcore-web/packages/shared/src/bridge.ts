/** Types and pure helpers of the bridge page (lot 1: quotes and outbound links, no signature). */

export type BridgeProviderId = "lifi" | "relay";
export type BridgeProviderStatus = "ok" | "no_route" | "unavailable" | "quota" | "disabled" | "unsupported";
export interface BridgeFee { label: string; amountUsd: number | null; included: boolean | null }
export interface BridgeRoute { provider: BridgeProviderId; routeId: string; tool: string; toAmountRaw: string; toAmountMinRaw: string; fees: BridgeFee[]; gasUsd: number | null; etaSec: number | null }
export interface BridgeProviderResult { provider: BridgeProviderId; status: BridgeProviderStatus; routes: BridgeRoute[] }
export interface BridgeQuoteRequest { fromChainId: number; toChainId: number; fromToken: string; toToken: string; amountRaw: string }
/** `verified`: the native coin, or a contract of WCORE's own token registry. A ticker proves nothing. */
export interface BridgeToken { address: string; symbol: string; decimals: number; native: boolean; verified?: boolean }
export interface OfficialBridge { url: string; source: string; verifiedAt: string }
export interface BridgeChain { key: string; chainId: number; name: string; lifi: boolean; relaySlug: string | null; gaszip: boolean; officialBridge: OfficialBridge | null }
export interface BridgeChainsResponse { chains: BridgeChain[]; stale: BridgeProviderId[] }
export interface OutboundLink { kind: "jumper" | "relay" | "official" | "gaszip"; label: string; url: string }

/** Decimal text to raw units, exact or refused (no rounding, no exponent, no comma). Zero is refused. */
export function parseBridgeAmount(text: string, decimals: number): string | null {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (!match || !Number.isInteger(decimals) || decimals < 0) return null;
  const fraction = match[2] ?? "";
  if (fraction.length > decimals) return null;
  const raw = BigInt(match[1] + fraction.padEnd(decimals, "0"));
  return raw > 0n ? raw.toString() : null;
}

export function buildOutboundLinks(from: BridgeChain, to: BridgeChain): OutboundLink[] {
  const links: OutboundLink[] = [];
  if (from.lifi && to.lifi) {
    links.push({ kind: "jumper", label: "Open on Jumper", url: `https://jumper.xyz/?fromChain=${from.chainId}&toChain=${to.chainId}` });
  }
  if (from.relaySlug && to.relaySlug) {
    links.push({ kind: "relay", label: "Open on Relay", url: `https://relay.link/bridge/${encodeURIComponent(to.relaySlug)}?fromChainId=${from.chainId}` });
  }
  const official = to.officialBridge ? to : from.officialBridge ? from : null;
  if (official?.officialBridge) {
    links.push({ kind: "official", label: `Official ${official.name} bridge`, url: official.officialBridge.url });
  }
  if (from.gaszip && to.gaszip) {
    links.push({ kind: "gaszip", label: "Gas.zip (native gas only)", url: "https://www.gas.zip" });
  }
  return links;
}
