import type { BridgeFee, BridgeProviderResult, BridgeProviderStatus, BridgeRoute } from "@wcore/shared";

import { toBridgeTokens } from "./tokens.js";
import type { AdapterDeps, ProviderAdapter } from "./types.js";

const API = "https://api.relay.link";
/** `quote/v3` requires a user: a neutral one with `indicativeQuote`, never a visitor's address. */
export const RELAY_INDICATIVE_USER = "0x1111111111111111111111111111111111111111";
/** https://docs.relay.link/references/api/api_core_concepts/handling-errors.md */
export const RELAY_NO_ROUTE_CODES = [
  "AMOUNT_TOO_LOW", "AMOUNT_TOO_HIGH", "CHAIN_DISABLED", "INSUFFICIENT_LIQUIDITY", "NO_INTERNAL_SWAP_ROUTES_FOUND",
  "NO_QUOTES", "NO_SWAP_ROUTES_FOUND", "UNSUPPORTED_CHAIN", "UNSUPPORTED_CURRENCY", "UNSUPPORTED_ROUTE",
] as const;
const FEE_LABELS = [["swap", "Swap fee"], ["execution", "Execution fee"], ["platform", "Platform fee"], ["app", "App fee"]] as const;

interface RelayQuote {
  requestId?: unknown;
  fees?: Record<string, { usd?: unknown } | undefined>;
  originGas?: { amountUsd?: unknown };
  details?: { timeEstimate?: unknown; currencyOut?: { amount?: unknown; minimumAmount?: unknown } };
}

const positiveRaw = (value: unknown): value is string => typeof value === "string" && /^\d+$/.test(value) && BigInt(value) > 0n;

function usd(value: unknown): number | null {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** Schema documented on get-quote-v3; not yet checked against a live answer. */
function toRoute(body: RelayQuote): BridgeRoute | null {
  const out = body.details?.currencyOut;
  if (!out || !positiveRaw(out.amount) || !positiveRaw(out.minimumAmount) || typeof body.requestId !== "string") return null;
  const fees: BridgeFee[] = [];
  for (const [key, label] of FEE_LABELS) {
    const row = body.fees?.[key];
    const amountUsd = usd(row?.usd);
    if (row && amountUsd !== 0) fees.push({ label, amountUsd, included: null });
  }
  const eta = body.details?.timeEstimate;
  return {
    provider: "relay",
    routeId: body.requestId,
    tool: "relay",
    toAmountRaw: out.amount,
    toAmountMinRaw: out.minimumAmount,
    fees,
    gasUsd: usd(body.originGas?.amountUsd),
    etaSec: typeof eta === "number" ? Math.round(eta) : null,
  };
}

export function createRelayAdapter({ fetch, apiKey }: AdapterDeps): ProviderAdapter {
  const auth: Record<string, string> = apiKey ? { "x-api-key": apiKey } : {};

  async function json(path: string, signal: AbortSignal, body?: unknown): Promise<unknown> {
    const res = await fetch(`${API}${path}`, {
      method: body ? "POST" : "GET",
      headers: body ? { "content-type": "application/json", ...auth } : auth,
      body: body ? JSON.stringify(body) : undefined,
      signal,
    });
    if (!res.ok) throw new Error(`Relay HTTP ${res.status}`);
    return res.json();
  }

  return {
    id: "relay",
    enabled: Boolean(apiKey),
    async listChains(signal) {
      const { chains } = (await json("/chains", signal)) as { chains?: unknown };
      if (!Array.isArray(chains)) throw new Error("Relay chain list unreadable");
      const out = new Map<number, string>();
      for (const c of chains as Array<{ id?: unknown; name?: unknown; disabled?: unknown }>) {
        if (typeof c?.id === "number" && typeof c.name === "string" && c.disabled !== true) out.set(c.id, c.name);
      }
      return out;
    },
    async listTokens(chainId, signal) {
      return toBridgeTokens(await json("/currencies/v2", signal, { chainIds: [chainId], defaultList: true, limit: 100 }));
    },
    async quote(req, signal) {
      const result = (status: BridgeProviderStatus, routes: BridgeRoute[] = []): BridgeProviderResult => ({ provider: "relay", status, routes });
      if (!apiKey) return result("disabled");
      try {
        const res = await fetch(`${API}/quote/v3`, {
          method: "POST",
          headers: { "content-type": "application/json", ...auth },
          body: JSON.stringify({
            user: RELAY_INDICATIVE_USER,
            originChainId: req.fromChainId,
            destinationChainId: req.toChainId,
            originCurrency: req.fromToken,
            destinationCurrency: req.toToken,
            amount: req.amountRaw,
            tradeType: "EXACT_INPUT",
            indicativeQuote: true,
          }),
          signal,
        });
        if (res.status === 429) return result("quota");
        if (!res.ok) {
          const { errorCode } = (await res.json()) as { errorCode?: string };
          return result((RELAY_NO_ROUTE_CODES as readonly string[]).includes(errorCode ?? "") ? "no_route" : "unavailable");
        }
        const route = toRoute((await res.json()) as RelayQuote);
        return route ? result("ok", [route]) : result("unavailable");
      } catch {
        // The error is dropped on purpose: it may carry request headers.
        return result("unavailable");
      }
    },
  };
}
