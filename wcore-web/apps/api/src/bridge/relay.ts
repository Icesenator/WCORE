import { readBoundedJson } from "@wcore/core";
import {
  isNativeToken,
  lower,
  TX_HASH,
  type BridgeFee,
  type BridgeProviderResult,
  type BridgeProviderStatus,
  type BridgeRoute,
  type BridgeStatusResponse,
  type PreparedBridge,
  type PreparedStep,
  type RelayOrder,
} from "@wcore/shared";

import { toBridgeTokens } from "./tokens.js";
import type { AdapterDeps, PrepareOutcome, PrepareRequest, ProviderAdapter, StatusRequest } from "./types.js";

const API = "https://api.relay.link";
const MAX_ANSWER_BYTES = 32 * 1024 * 1024;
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

const positiveRaw = (value: unknown): value is string => typeof value === "string" && /^\d{1,78}$/.test(value) && BigInt(value) > 0n;

function usd(value: unknown): number | null {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** Schema documented on get-quote-v3; not yet checked against a live answer. */
export function toRoute(body: RelayQuote): BridgeRoute | null {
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

interface RelayStepData {
  from?: unknown;
  to?: unknown;
  data?: unknown;
  value?: unknown;
  chainId?: unknown;
}
interface RelayStep {
  id?: unknown;
  kind?: unknown;
  data?: RelayStepData;
  items?: Array<{ data?: RelayStepData }>;
  depositAddress?: unknown;
}
interface RelayPrepared extends RelayQuote {
  steps?: RelayStep[];
  details?: {
    sender?: unknown;
    recipient?: unknown;
    currencyIn?: { amount?: unknown; currency?: { chainId?: unknown; address?: unknown } };
    currencyOut?: { currency?: { chainId?: unknown; address?: unknown } };
  } & NonNullable<RelayQuote["details"]>;
  protocol?: { v2?: { orderId?: unknown; orderData?: unknown } };
  originGas?: { amountUsd?: unknown; amount?: unknown; currency?: { address?: unknown; decimals?: unknown } };
}

function toStep(raw: RelayStep): PreparedStep {
  const data = raw.data ?? raw.items?.[0]?.data;
  const chainId = Number(data?.chainId);
  const ok = data && typeof data.to === "string" && typeof data.data === "string" && typeof data.value === "string" && /^\d{1,78}$/.test(data.value) && Number.isInteger(chainId);
  const address = raw.depositAddress;
  return {
    id: typeof raw.id === "string" ? raw.id : "",
    kind: typeof raw.kind === "string" ? raw.kind : "",
    items: raw.items ? raw.items.length : data ? 1 : 0,
    depositAddress: typeof address === "string" ? address !== "" : address !== null && typeof address === "object",
    tx: ok ? { to: data.to as string, data: data.data as string, value: data.value as string, chainId } : null,
  };
}

/** Native coin price implied by the origin gas line (USD / whole coins), or null. */
function nativePrice(gas: RelayPrepared["originGas"]): { price: number | null; decimals: number } {
  const decimals = typeof gas?.currency?.decimals === "number" ? gas.currency.decimals : 18;
  const usdValue = usd(gas?.amountUsd);
  if (!gas || usdValue === null || usdValue <= 0 || !isNativeToken(String(gas.currency?.address ?? "")) || typeof gas.amount !== "string" || !/^\d{1,78}$/.test(gas.amount)) return { price: null, decimals };
  const coins = Number(gas.amount) / 10 ** decimals;
  return { price: coins > 0 ? usdValue / coins : null, decimals };
}

/** `POST /quote/v3` (documented layout, never seen live: needs a key) to a prepared quote, or null. */
export function toPrepared(body: RelayPrepared, req: PrepareRequest, now: number): PreparedBridge | null {
  const route = toRoute(body);
  // The provider must have quoted this wallet as sender and recipient.
  if (!route || !Array.isArray(body.steps) || lower(String(body.details?.sender ?? "")) !== lower(req.user) || lower(String(body.details?.recipient ?? "")) !== lower(req.user)) return null;
  // The answer must describe exactly what was asked: same chains, same tokens, same sent amount.
  const cin = body.details?.currencyIn?.currency;
  const cout = body.details?.currencyOut?.currency;
  if (
    Number(cin?.chainId) !== req.fromChainId ||
    lower(String(cin?.address ?? "")) !== lower(req.fromToken) ||
    String(body.details?.currencyIn?.amount ?? "") !== req.amountRaw ||
    Number(cout?.chainId) !== req.toChainId ||
    lower(String(cout?.address ?? "")) !== lower(req.toToken)
  ) {
    return null;
  }
  // The protocol order the deposit commits to: without it nothing ties the minimum and the recipient to the signature.
  const orderId = body.protocol?.v2?.orderId;
  const orderData = body.protocol?.v2?.orderData;
  if (typeof orderId !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(orderId) || typeof orderData !== "object" || orderData === null) return null;
  const { price, decimals } = nativePrice(body.originGas);
  const app = usd(body.fees?.app?.usd);
  return {
    provider: "relay",
    // Tracking follows the order id the deposit commits to, never an id the provider hands out beside it.
    requestId: orderId.toLowerCase(),
    relayOrder: { orderId: orderId.toLowerCase(), orderData: orderData as RelayOrder["orderData"] },
    tool: "relay",
    fromChainId: req.fromChainId,
    toChainId: req.toChainId,
    fromToken: req.fromToken,
    toToken: req.toToken,
    amountRaw: req.amountRaw,
    user: req.user,
    recipient: req.user,
    toAmountRaw: route.toAmountRaw,
    toAmountMinRaw: route.toAmountMinRaw,
    etaSec: route.etaSec,
    fees: route.fees,
    wcoreFee: req.fee ? { bps: req.fee.bps, amountUsd: app === null ? null : Math.abs(app) } : null,
    announcedNativeFeeRaw: "0",
    nativePriceUsd: price,
    nativeDecimals: decimals,
    includedFeesRaw: "0",
    approvalAddress: null,
    includedSteps: null,
    steps: body.steps.map(toStep),
    preparedAt: now,
  };
}

/**
 * `GET /requests/v2?orderId=` answer (documented layout, never seen live): the request created for that order id.
 * Looked up by the order id the signed deposit committed to, so the status cannot be about another order.
 */
export function toOrderStatus(body: { requests?: unknown }): BridgeStatusResponse {
  const request = Array.isArray(body.requests) ? (body.requests[0] as { status?: unknown; data?: { outTxs?: unknown } } | undefined) : undefined;
  if (!request || typeof request !== "object") return { state: "unknown", destTxHash: null };
  const out = Array.isArray(request.data?.outTxs) ? (request.data.outTxs as Array<{ txHash?: unknown }>) : [];
  return toStatus({ status: request.status, txHashes: out.map((t) => t?.txHash) });
}

/** `GET /intents/status/v3` answer. `success` counts only with the destination transaction hash. */
export function toStatus(body: { status?: unknown; txHashes?: unknown }): BridgeStatusResponse {
  const hashes = Array.isArray(body.txHashes) ? body.txHashes.filter((h): h is string => typeof h === "string" && TX_HASH.test(h)) : [];
  switch (body.status) {
    case "success":
      return hashes.length ? { state: "completed", destTxHash: hashes[hashes.length - 1]! } : { state: "unknown", destTxHash: null };
    case "refund":
      return { state: "refunded", destTxHash: null };
    case "failure":
      return { state: "failed", destTxHash: null };
    case "waiting":
    case "depositing":
    case "pending":
    case "submitted":
    case "delayed":
      return { state: "pending", destTxHash: null };
    default:
      return { state: "unknown", destTxHash: null };
  }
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
    return readBoundedJson(res, MAX_ANSWER_BYTES);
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
          const { errorCode } = (await readBoundedJson(res, MAX_ANSWER_BYTES)) as { errorCode?: string };
          return result((RELAY_NO_ROUTE_CODES as readonly string[]).includes(errorCode ?? "") ? "no_route" : "unavailable");
        }
        const route = toRoute((await readBoundedJson(res, MAX_ANSWER_BYTES)) as RelayQuote);
        return route ? result("ok", [route]) : result("unavailable");
      } catch {
        // The error is dropped on purpose: it may carry request headers.
        return result("unavailable");
      }
    },
    async prepare(req, signal): Promise<PrepareOutcome> {
      if (!apiKey) return { status: "unsupported" };
      try {
        const res = await fetch(`${API}/quote/v3`, {
          method: "POST",
          headers: { "content-type": "application/json", ...auth },
          body: JSON.stringify({
            user: req.user,
            recipient: req.user,
            refundTo: req.user,
            originChainId: req.fromChainId,
            destinationChainId: req.toChainId,
            originCurrency: req.fromToken,
            destinationCurrency: req.toToken,
            amount: req.amountRaw,
            tradeType: "EXACT_INPUT",
            // Explicit contract deposits only: they carry the depositor and the amount in decodable calldata.
            explicitDeposit: true,
            // The full order, so that the order id in the deposit can be recomputed and compared.
            includeProtocolData: true,
            ...(req.fee?.collector ? { appFees: [{ recipient: req.fee.collector, fee: String(req.fee.bps) }] } : {}),
          }),
          signal,
        });
        if (res.status === 429) return { status: "quota" };
        if (!res.ok) {
          const { errorCode } = (await readBoundedJson(res, MAX_ANSWER_BYTES)) as { errorCode?: string };
          return { status: (RELAY_NO_ROUTE_CODES as readonly string[]).includes(errorCode ?? "") ? "no_route" : "unavailable" };
        }
        const prepared = toPrepared((await readBoundedJson(res, MAX_ANSWER_BYTES)) as RelayPrepared, req, Date.now());
        return prepared ? { status: "ok", prepared } : { status: "unavailable" };
      } catch {
        // The error is dropped on purpose: it may carry request headers.
        return { status: "unavailable" };
      }
    },
    async status(req: StatusRequest, signal) {
      try {
        if (!req.requestId) return { state: "unknown", destTxHash: null };
        // `requestId` is the order id the deposit committed to (see `toPrepared`).
        const res = await fetch(`${API}/requests/v2?orderId=${encodeURIComponent(req.requestId)}`, { headers: auth, signal });
        if (!res.ok) return { state: "unknown", destTxHash: null };
        return toOrderStatus((await readBoundedJson(res, MAX_ANSWER_BYTES)) as { requests?: unknown });
      } catch {
        return { state: "unknown", destTxHash: null };
      }
    },
  };
}
