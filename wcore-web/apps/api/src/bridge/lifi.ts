import { mapLifiStep, type LifiStep } from "@wcore/core";
import type { BridgeProviderResult, BridgeProviderStatus, BridgeRoute } from "@wcore/shared";

import { toBridgeTokens } from "./tokens.js";
import type { AdapterDeps, ProviderAdapter } from "./types.js";

const API = "https://li.quest/v1";
const MAX_ROUTES = 5;

interface RawFee {
  name?: unknown;
  amountUSD?: unknown;
  included?: unknown;
}

interface LifiRoute {
  id?: unknown;
  gasCostUSD?: unknown;
  steps?: LifiStep[];
}

function usd(value: unknown): number | null {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

const singleStep = (route: LifiRoute) => Array.isArray(route?.steps) && route.steps.length === 1;

/** Only single-transaction routes the WC-12 mapper accepts, with non-zero amounts. */
function toRoute(route: LifiRoute): BridgeRoute | null {
  const step = route.steps![0];
  if (!step || typeof route.id !== "string") return null;
  const { quote } = mapLifiStep(step);
  if (!quote || !quote.amountOutRaw || !quote.minAmountOutRaw) return null;
  const duration = step.estimate?.executionDuration;
  return {
    provider: "lifi",
    routeId: route.id,
    tool: step.tool ?? "unknown",
    toAmountRaw: quote.amountOutRaw.toString(),
    toAmountMinRaw: quote.minAmountOutRaw.toString(),
    fees: ((step.estimate?.feeCosts ?? []) as RawFee[]).map((fee) => ({
      label: typeof fee.name === "string" ? fee.name : "Fee",
      amountUsd: usd(fee.amountUSD),
      included: typeof fee.included === "boolean" ? fee.included : null,
    })),
    gasUsd: usd(route.gasCostUSD),
    etaSec: typeof duration === "number" ? Math.round(duration) : null,
  };
}

export function createLifiAdapter({ fetch, apiKey }: AdapterDeps): ProviderAdapter {
  const auth: Record<string, string> = apiKey ? { "x-lifi-api-key": apiKey } : {};

  async function getJson(path: string, signal: AbortSignal): Promise<Record<string, unknown>> {
    const res = await fetch(`${API}${path}`, { headers: auth, signal });
    if (!res.ok) throw new Error(`LI.FI HTTP ${res.status}`);
    return (await res.json()) as Record<string, unknown>;
  }

  return {
    id: "lifi",
    enabled: true,
    async listChains(signal) {
      const { chains } = await getJson("/chains?chainTypes=EVM", signal);
      if (!Array.isArray(chains)) throw new Error("LI.FI chain list unreadable");
      const out = new Map<number, string>();
      for (const c of chains as Array<{ id?: unknown; key?: unknown }>) {
        if (typeof c?.id === "number" && typeof c.key === "string") out.set(c.id, c.key);
      }
      return out;
    },
    async listTokens(chainId, signal) {
      const { tokens } = await getJson(`/tokens?chains=${chainId}`, signal);
      return toBridgeTokens((tokens as Record<string, unknown> | undefined)?.[String(chainId)]);
    },
    async quote(req, signal) {
      const result = (status: BridgeProviderStatus, routes: BridgeRoute[] = []): BridgeProviderResult => ({ provider: "lifi", status, routes });
      try {
        const res = await fetch(`${API}/advanced/routes`, {
          method: "POST",
          headers: { "content-type": "application/json", ...auth },
          body: JSON.stringify({
            fromChainId: req.fromChainId,
            toChainId: req.toChainId,
            fromTokenAddress: req.fromToken,
            toTokenAddress: req.toToken,
            fromAmount: req.amountRaw,
          }),
          signal,
        });
        if (res.status === 429) return result("quota");
        if (!res.ok) return result("unavailable");
        const body = (await res.json()) as { routes?: unknown };
        if (!Array.isArray(body.routes)) return result("unavailable");
        if (body.routes.length === 0) return result("no_route");
        const offered = (body.routes as LifiRoute[]).filter(singleStep);
        // Only multi-transaction routes: a normal answer with nothing for this page. Unreadable rows: a provider failure.
        if (offered.length === 0) return result("no_route");
        const routes = offered.map(toRoute).filter((r): r is BridgeRoute => r !== null);
        return routes.length ? result("ok", routes.slice(0, MAX_ROUTES)) : result("unavailable");
      } catch {
        // The error is dropped on purpose: it may carry request headers.
        return result("unavailable");
      }
    },
  };
}
