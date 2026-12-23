import { mapLifiStep, readBoundedJson, type LifiStep } from "@wcore/core";
import {
  isNativeToken,
  lower,
  TX_HASH,
  type BridgeProviderResult,
  type BridgeProviderStatus,
  type BridgeRoute,
  type BridgeStatusResponse,
  type PreparedBridge,
} from "@wcore/shared";

import { toBridgeTokens } from "./tokens.js";
import type { AdapterDeps, PrepareOutcome, PrepareRequest, ProviderAdapter, StatusRequest } from "./types.js";

const API = "https://li.quest/v1";
const MAX_ROUTES = 5;
const MAX_ANSWER_BYTES = 32 * 1024 * 1024; // the token list of a large chain weighs several MB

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

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const digits = (value: unknown): value is string => typeof value === "string" && /^\d{1,78}$/.test(value);
const hexToDecimal = (value: unknown): string | null => (typeof value === "string" && /^0x[0-9a-fA-F]*$/.test(value) ? (value === "0x" ? "0" : BigInt(value).toString()) : null);

interface QuoteToken {
  address?: unknown;
  decimals?: unknown;
  priceUSD?: unknown;
}
interface QuoteFee extends RawFee {
  amount?: unknown;
  token?: QuoteToken;
}

/**
 * `GET /v1/quote` answer to a prepared quote. Anything unexpected (no transaction, another sender, odd amounts) is
 * dropped: the page then falls back to the outbound link. The browser checks the transaction again before signing.
 */
export function toPrepared(body: Record<string, any>, req: PrepareRequest, now: number): PreparedBridge | null {
  const tx = body.transactionRequest;
  const estimate = body.estimate;
  if (!tx || !estimate || typeof body.id !== "string") return null;
  const value = hexToDecimal(tx.value);
  const chainId = Number(tx.chainId);
  if (!ADDRESS.test(tx.to ?? "") || typeof tx.data !== "string" || value === null || !Number.isInteger(chainId)) return null;
  // The provider must have quoted for this wallet, as the sender of its own transaction.
  if (typeof tx.from === "string" && lower(tx.from) !== lower(req.user)) return null;
  if (!digits(estimate.toAmount) || !digits(estimate.toAmountMin)) return null;
  if (body.action?.fromAmount !== req.amountRaw) return null;

  const feeCosts = (Array.isArray(estimate.feeCosts) ? estimate.feeCosts : []) as QuoteFee[];
  let announced = 0n;
  let included = 0n;
  for (const fee of feeCosts) {
    if (!digits(fee.amount)) continue;
    const token = typeof fee.token?.address === "string" ? lower(fee.token.address) : "";
    if (fee.included === false && isNativeToken(token)) announced += BigInt(fee.amount);
    else if (fee.included === true && token === lower(req.fromToken)) included += BigInt(fee.amount);
  }
  const gas = (Array.isArray(estimate.gasCosts) ? estimate.gasCosts : []).find((g: { token?: QuoteToken }) => g?.token && isNativeToken(String(g.token.address ?? "")));
  const price = usd(gas?.token?.priceUSD);
  const decimals = typeof gas?.token?.decimals === "number" ? gas.token.decimals : 18;
  const duration = estimate.executionDuration;
  return {
    provider: "lifi",
    requestId: body.id,
    tool: typeof body.tool === "string" ? body.tool : "unknown",
    fromChainId: req.fromChainId,
    toChainId: req.toChainId,
    fromToken: req.fromToken,
    toToken: req.toToken,
    amountRaw: req.amountRaw,
    user: req.user,
    recipient: req.user,
    toAmountRaw: estimate.toAmount,
    toAmountMinRaw: estimate.toAmountMin,
    etaSec: typeof duration === "number" ? Math.round(duration) : null,
    fees: feeCosts.map((fee) => ({
      label: typeof fee.name === "string" ? fee.name : "Fee",
      amountUsd: usd(fee.amountUSD),
      included: typeof fee.included === "boolean" ? fee.included : null,
    })),
    wcoreFee: req.fee ? { bps: req.fee.bps, amountUsd: null } : null,
    announcedNativeFeeRaw: announced.toString(),
    nativePriceUsd: price,
    nativeDecimals: decimals,
    includedFeesRaw: included.toString(),
    approvalAddress: typeof estimate.approvalAddress === "string" ? estimate.approvalAddress : null,
    includedSteps: Array.isArray(body.includedSteps)
      ? body.includedSteps.map((s: { type?: unknown; tool?: unknown }) => ({ type: String(s?.type ?? ""), tool: String(s?.tool ?? "") }))
      : null,
    steps: [{ id: "bridge", kind: "transaction", items: 1, depositAddress: false, tx: { to: tx.to, data: tx.data, value, chainId } }],
    preparedAt: now,
  };
}

/** `GET /v1/status` answer, accepted only when it is about the transaction asked for. */
export function toStatus(body: Record<string, any>, req: StatusRequest): BridgeStatusResponse {
  const unknown: BridgeStatusResponse = { state: "unknown", destTxHash: null };
  const sent = body?.sending;
  if (typeof sent?.txHash !== "string" || !req.txHash || lower(sent.txHash) !== lower(req.txHash)) return unknown;
  if (sent.chainId !== undefined && sent.chainId !== req.fromChainId) return unknown;
  const received = typeof body.receiving?.txHash === "string" && TX_HASH.test(body.receiving.txHash) ? body.receiving.txHash : null;
  switch (body.status) {
    case "PENDING":
    case "NOT_FOUND":
      return { state: "pending", destTxHash: null };
    case "FAILED":
      return { state: "failed", destTxHash: null };
    case "DONE":
      if (body.substatus === "COMPLETED" && received) return { state: "completed", destTxHash: received };
      if (body.substatus === "REFUNDED") return { state: "refunded", destTxHash: received };
      return unknown;
    default:
      return unknown;
  }
}

export function createLifiAdapter({ fetch, apiKey }: AdapterDeps): ProviderAdapter {
  const auth: Record<string, string> = apiKey ? { "x-lifi-api-key": apiKey } : {};

  async function getJson(path: string, signal: AbortSignal): Promise<Record<string, unknown>> {
    const res = await fetch(`${API}${path}`, { headers: auth, signal });
    if (!res.ok) throw new Error(`LI.FI HTTP ${res.status}`);
    return (await readBoundedJson(res, MAX_ANSWER_BYTES)) as Record<string, unknown>;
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
        const body = (await readBoundedJson(res, MAX_ANSWER_BYTES)) as { routes?: unknown };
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
    async prepare(req, signal): Promise<PrepareOutcome> {
      try {
        const params = new URLSearchParams({
          fromChain: String(req.fromChainId),
          toChain: String(req.toChainId),
          fromToken: req.fromToken,
          toToken: req.toToken,
          fromAmount: req.amountRaw,
          fromAddress: req.user,
          toAddress: req.user,
        });
        if (req.tool) params.set("allowBridges", req.tool);
        // Fee and integrator are sent only when a WCORE fee is configured (never by default).
        if (req.fee && req.integrator) {
          params.set("integrator", req.integrator);
          params.set("fee", String(req.fee.bps / 10_000));
        }
        const res = await fetch(`${API}/quote?${params}`, { headers: auth, signal });
        if (res.status === 429) return { status: "quota" };
        if (res.status === 404) return { status: "no_route" };
        if (!res.ok) return { status: "unavailable" };
        const prepared = toPrepared((await readBoundedJson(res, MAX_ANSWER_BYTES)) as Record<string, unknown>, req, Date.now());
        return prepared ? { status: "ok", prepared } : { status: "unavailable" };
      } catch {
        // The error is dropped on purpose: it may carry request headers.
        return { status: "unavailable" };
      }
    },
    async status(req, signal) {
      try {
        if (!req.txHash) return { state: "unknown", destTxHash: null };
        const params = new URLSearchParams({ txHash: req.txHash, fromChain: String(req.fromChainId), toChain: String(req.toChainId) });
        const res = await fetch(`${API}/status?${params}`, { headers: auth, signal });
        if (!res.ok) return { state: "unknown", destTxHash: null };
        return toStatus((await readBoundedJson(res, MAX_ANSWER_BYTES)) as Record<string, unknown>, req);
      } catch {
        return { state: "unknown", destTxHash: null };
      }
    },
  };
}
