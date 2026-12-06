import type { BridgeFee, BridgeProviderId, BridgeQuoteRequest } from "./bridge";
import { LIFI_DIAMONDS, RELAY_DEPOSITORIES } from "./bridge-contracts";

/**
 * Bridge lot 2: what the browser checks before it asks the wallet to sign anything from a bridge provider.
 * Pure and dependency free. The server prepares an executable quote, but only this check, run in the browser
 * right before each send, decides whether a transaction is signed. Any doubt means "outbound link", never a signature.
 */

export const NATIVE_ADDRESS = "0x0000000000000000000000000000000000000000";
/** A native supplement above this many dollars is never signed (decision of Florian, design §5.3). */
export const NATIVE_SUPPLEMENT_CAP_USD = 20;
/** Fees taken out of the sent amount by the aggregator itself never exceed this share (basis points). */
export const MAX_INCLUDED_FEE_BPS = 300;
/** A prepared quote older than this is asked again. */
export const PREPARED_MAX_AGE_MS = 60_000;

export interface PreparedTx {
  to: string;
  data: string;
  /** Decimal text, wei. */
  value: string;
  chainId: number;
}

/** One step as the provider returned it, normalised but not trusted. */
export interface PreparedStep {
  id: string;
  kind: string;
  /** Number of transactions the provider put in this step (must be 1). */
  items: number;
  tx: PreparedTx | null;
  /** Relay: the step asks for a deposit address instead of a contract call. */
  depositAddress: boolean;
}

export interface IncludedStep {
  type: string;
  tool: string;
}

/** The executable quote, as the API returns it for `POST /api/bridge/prepare`. Untrusted until `checkPrepared` passes. */
export interface PreparedBridge {
  provider: BridgeProviderId;
  requestId: string;
  tool: string;
  fromChainId: number;
  toChainId: number;
  fromToken: string;
  toToken: string;
  amountRaw: string;
  user: string;
  recipient: string;
  toAmountRaw: string;
  toAmountMinRaw: string;
  etaSec: number | null;
  fees: BridgeFee[];
  /** The WCORE fee line (always shown when a fee applies); null while no WCORE fee is configured. */
  wcoreFee: { bps: number; amountUsd: number | null } | null;
  /** Native fees announced besides the sent amount, wei (LI.FI: fees marked as not included). */
  announcedNativeFeeRaw: string;
  /** USD price of one whole native coin of the origin chain, or null when unknown. */
  nativePriceUsd: number | null;
  nativeDecimals: number;
  /** LI.FI: fees taken from the sent token before the bridge, in raw token units. */
  includedFeesRaw: string;
  /** LI.FI: `estimate.approvalAddress`. */
  approvalAddress: string | null;
  /** LI.FI: the steps the route is made of. Anything but one fee collection and one bridge is refused. */
  includedSteps: IncludedStep[] | null;
  steps: PreparedStep[];
  /** Server clock, ms. */
  preparedAt: number;
}

export interface GuardContext {
  /** The connected wallet account. */
  walletAddress: string;
  /** Chain the wallet reports right now (`eth_chainId`), or null when not read yet. */
  walletChainId: number | null;
  /** Chains WCORE can switch to and send on (`wagmi.ts`). */
  executableChainIds: ReadonlySet<number>;
  /** What the user chose, from the page state: never taken from the prepared answer. */
  request: BridgeQuoteRequest;
  /** Minimum the user last confirmed, if any: a lower one needs a new confirmation. */
  confirmedMinRaw?: string | null;
  now?: number;
}

export interface ExecutionPlan {
  /** WCORE's own `approve(spender, exact amount)`, or null when the sent asset is native. */
  approve: { token: string; spender: string; amountRaw: string } | null;
  bridge: PreparedTx;
  minLowered: boolean;
  /** Native value above the sent amount, wei (shown in the summary). */
  nativeSupplementRaw: string;
}

export type GuardResult = { ok: true; plan: ExecutionPlan } | { ok: false; reasons: string[] };

export const GUARD_MESSAGES: Record<string, string> = {
  disabled_chain: "This chain cannot be used from WCORE yet",
  provider_unknown: "Unknown provider",
  stale: "The quote is too old: ask for a new one",
  request_mismatch: "The prepared quote does not match what you chose",
  wallet_mismatch: "The quote is not made for the connected wallet",
  recipient_mismatch: "The destination is not your own address",
  wallet_chain: "Your wallet is not on the departure chain",
  tx_chain: "The transaction is for another chain than the one you chose",
  contract_not_listed: "The contract to call is not on the list WCORE trusts",
  steps_shape: "The route needs steps WCORE does not run itself",
  approval: "The provider asks for an authorization WCORE will not give",
  value: "The transaction moves more native coin than announced",
  price_unknown: "The price of the native coin is unknown",
  calldata: "The transaction data could not be checked",
  receiver: "The transaction sends the funds to another address",
  destination_chain: "The transaction goes to another arrival chain",
  asset: "The transaction does not send the asset you chose",
  destination_call: "The transaction runs a call on the arrival chain",
  amount: "The amount in the transaction is not the one you entered",
  fees: "The fees taken from the sent amount are too high",
  minimum: "The quote has no usable minimum received",
};

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HEX = /^0x(?:[0-9a-fA-F]{2})*$/;
const DIGITS = /^\d+$/;

export const lower = (value: string): string => value.toLowerCase();
export const isAddress = (value: unknown): value is string => typeof value === "string" && ADDRESS.test(value);
export const isNativeToken = (address: string): boolean => lower(address) === NATIVE_ADDRESS;

const SEL_APPROVE = "095ea7b3";
const SEL_ALLOWANCE = "dd62ed3e";
const SEL_DEPOSIT_NATIVE = "49290c1c"; // depositNative(address depositor, bytes32 id)
const SEL_DEPOSIT_ERC20 = "e8017952"; // depositErc20(address depositor, address token, uint256 amount, bytes32 id)

const padAddress = (address: string): string => lower(address).slice(2).padStart(64, "0");
const padUint = (value: bigint): string => value.toString(16).padStart(64, "0");

/** `approve(spender, amount)` built here, never taken from a provider. */
export function buildApproveData(spender: string, amountRaw: bigint): string {
  return `0x${SEL_APPROVE}${padAddress(spender)}${padUint(amountRaw)}`;
}

/** `allowance(owner, spender)`. */
export function buildAllowanceData(owner: string, spender: string): string {
  return `0x${SEL_ALLOWANCE}${padAddress(owner)}${padAddress(spender)}`;
}

function words(data: string): { selector: string; words: string[] } | null {
  if (!HEX.test(data) || data.length < 10) return null;
  const body = data.slice(10);
  if (body.length % 64 !== 0) return null;
  const out: string[] = [];
  for (let i = 0; i < body.length; i += 64) out.push(body.slice(i, i + 64));
  return { selector: lower(data.slice(2, 10)), words: out };
}

const wordAddress = (word: string | undefined): string | null => (word && /^0{24}[0-9a-f]{40}$/i.test(word) ? `0x${lower(word.slice(24))}` : null);
const wordUint = (word: string | undefined): bigint | null => (word && /^[0-9a-f]{64}$/i.test(word) ? BigInt(`0x${word}`) : null);

interface ApproveCall {
  spender: string;
  amountRaw: bigint;
}

export function parseApprove(data: string): ApproveCall | null {
  const parsed = words(data);
  if (!parsed || parsed.selector !== SEL_APPROVE || parsed.words.length !== 2) return null;
  const spender = wordAddress(parsed.words[0]);
  const amountRaw = wordUint(parsed.words[1]);
  return spender && amountRaw !== null ? { spender, amountRaw } : null;
}

interface RelayDeposit {
  native: boolean;
  depositor: string;
  token: string | null;
  amountRaw: bigint | null;
}

function parseRelayDeposit(data: string): RelayDeposit | null {
  const parsed = words(data);
  if (!parsed) return null;
  if (parsed.selector === SEL_DEPOSIT_NATIVE && parsed.words.length === 2) {
    const depositor = wordAddress(parsed.words[0]);
    return depositor ? { native: true, depositor, token: null, amountRaw: null } : null;
  }
  if (parsed.selector === SEL_DEPOSIT_ERC20 && parsed.words.length === 4) {
    const depositor = wordAddress(parsed.words[0]);
    const token = wordAddress(parsed.words[1]);
    const amountRaw = wordUint(parsed.words[2]);
    return depositor && token && amountRaw !== null ? { native: false, depositor, token, amountRaw } : null;
  }
  return null;
}

export interface LifiBridgeData {
  sendingAssetId: string;
  receiver: string;
  minAmount: bigint;
  destinationChainId: bigint;
  hasSourceSwaps: boolean;
  hasDestinationCall: boolean;
}

/**
 * Every bridge function of the LI.FI diamond takes `ILiFi.BridgeData` as its first argument: a dynamic tuple
 * (transactionId, bridge, integrator, referrer, sendingAssetId, receiver, minAmount, destinationChainId,
 * hasSourceSwaps, hasDestinationCall). The selector is free, the first argument is read and strictly shaped.
 * `minAmount` is the amount entering the bridge after the aggregator's own fee, NOT the amount received on arrival.
 */
export function parseLifiBridgeData(data: string): LifiBridgeData | null {
  const parsed = words(data);
  if (!parsed) return null;
  const first = wordUint(parsed.words[0]);
  if (first === null || first % 32n !== 0n || first < 32n || first > BigInt(parsed.words.length) * 32n) return null;
  const at = Number(first / 32n);
  const head = parsed.words.slice(at, at + 10);
  if (head.length < 10) return null;
  const sendingAssetId = wordAddress(head[4]);
  const receiver = wordAddress(head[5]);
  const minAmount = wordUint(head[6]);
  const destinationChainId = wordUint(head[7]);
  const hasSourceSwaps = wordUint(head[8]);
  const hasDestinationCall = wordUint(head[9]);
  if (!sendingAssetId || !receiver || minAmount === null || destinationChainId === null) return null;
  if ((hasSourceSwaps !== 0n && hasSourceSwaps !== 1n) || (hasDestinationCall !== 0n && hasDestinationCall !== 1n)) return null;
  return { sendingAssetId, receiver, minAmount, destinationChainId, hasSourceSwaps: hasSourceSwaps === 1n, hasDestinationCall: hasDestinationCall === 1n };
}

/** The contract a provider's transaction may call on this chain, from the frozen list. */
export function pinnedContract(provider: BridgeProviderId, chainId: number): string | null {
  const table = provider === "lifi" ? LIFI_DIAMONDS : provider === "relay" ? RELAY_DEPOSITORIES : undefined;
  return table?.[chainId] ?? null;
}

const toBig = (value: string): bigint | null => (DIGITS.test(value) ? BigInt(value) : null);

/** The wallet must be on the departure chain right before each send (the bridge re-reads `eth_chainId` each time). */
export function checkWalletChain(walletChainId: number | null, fromChainId: number): boolean {
  return walletChainId !== null && walletChainId === fromChainId;
}

/**
 * All checks before signature. Returns a plan made only of values WCORE trusts (its own approval, the single bridge
 * transaction) or the list of reasons it refuses. Never throws.
 */
export function checkPrepared(prepared: PreparedBridge, ctx: GuardContext): GuardResult {
  const reasons = new Set<string>();
  const refuse = (reason: string) => void reasons.add(reason);
  try {
    return run(prepared, ctx, refuse, reasons);
  } catch {
    return { ok: false, reasons: ["calldata"] };
  }
}

function run(p: PreparedBridge, ctx: GuardContext, refuse: (reason: string) => void, reasons: Set<string>): GuardResult {
  const fail = (): GuardResult => ({ ok: false, reasons: [...reasons] });
  if (p.provider !== "lifi" && p.provider !== "relay") return { ok: false, reasons: ["provider_unknown"] };
  const { request } = ctx;
  const user = lower(ctx.walletAddress);
  const native = isNativeToken(request.fromToken);
  const amount = toBig(request.amountRaw);

  if (!ctx.executableChainIds.has(request.fromChainId)) refuse("disabled_chain");
  if ((ctx.now ?? Date.now()) - p.preparedAt > PREPARED_MAX_AGE_MS) refuse("stale");
  if (
    p.fromChainId !== request.fromChainId ||
    p.toChainId !== request.toChainId ||
    lower(p.fromToken) !== lower(request.fromToken) ||
    lower(p.toToken) !== lower(request.toToken) ||
    p.amountRaw !== request.amountRaw ||
    amount === null
  ) {
    refuse("request_mismatch");
  }
  if (!isAddress(ctx.walletAddress) || lower(p.user) !== user) refuse("wallet_mismatch");
  if (lower(p.recipient) !== user) refuse("recipient_mismatch");
  if (ctx.walletChainId !== null && !checkWalletChain(ctx.walletChainId, request.fromChainId)) refuse("wallet_chain");

  const min = toBig(p.toAmountMinRaw);
  const out = toBig(p.toAmountRaw);
  if (min === null || min <= 0n || out === null || min > out) refuse("minimum");

  const contract = pinnedContract(p.provider, request.fromChainId);
  const bridgeStep = p.steps[p.steps.length - 1];
  const approveStep = p.steps.length === 2 ? (p.steps[0] ?? null) : null;
  const shapeOk =
    p.steps.length >= 1 &&
    p.steps.length <= 2 &&
    p.steps.every((s) => s.kind === "transaction" && s.items === 1 && s.tx !== null && !s.depositAddress) &&
    bridgeStep !== undefined &&
    (approveStep === null || (approveStep.id === "approve" && !native)) &&
    // The only allowed shape: one bridge transaction, preceded by one approval for a token.
    (approveStep !== null || p.steps.length === 1);
  if (!shapeOk || !bridgeStep?.tx) {
    refuse("steps_shape");
    return fail();
  }
  const tx = bridgeStep.tx;
  if (p.provider === "lifi" && p.steps.length !== 1) refuse("steps_shape");
  if (p.provider === "lifi") {
    const inc = p.includedSteps;
    const fee = inc?.filter((s) => s.type === "protocol" && s.tool === "feeCollection").length ?? 0;
    const cross = inc?.filter((s) => s.type === "cross").length ?? 0;
    if (!inc || inc.length !== fee + cross || cross !== 1 || fee > 1) refuse("steps_shape");
  }

  if (tx.chainId !== request.fromChainId) refuse("tx_chain");
  if (!contract || !isAddress(tx.to) || lower(tx.to) !== contract) refuse("contract_not_listed");
  if (!HEX.test(tx.data) || !DIGITS.test(tx.value)) {
    refuse("calldata");
    return fail();
  }

  // ---- native value: the sent amount for a native send, plus at most the announced native fees and 20 dollars.
  const value = BigInt(tx.value);
  const base = native && amount !== null ? amount : 0n;
  const supplement = value - base;
  if (supplement < 0n) refuse("amount");
  else if (supplement > 0n) {
    const announced = toBig(p.announcedNativeFeeRaw) ?? 0n;
    if (supplement > announced) refuse("value");
    if (p.nativePriceUsd === null || !Number.isFinite(p.nativePriceUsd) || p.nativePriceUsd <= 0) refuse("price_unknown");
    else if (Number(supplement) / 10 ** p.nativeDecimals * p.nativePriceUsd > NATIVE_SUPPLEMENT_CAP_USD) refuse("value");
  }

  // ---- the approval: WCORE's own, to the listed contract, for the exact amount.
  let approve: ExecutionPlan["approve"] = null;
  if (!native) {
    if (!contract) refuse("approval");
    else if (p.provider === "lifi") {
      if (!p.approvalAddress || lower(p.approvalAddress) !== contract) refuse("approval");
    } else if (approveStep?.tx) {
      const given = parseApprove(approveStep.tx.data);
      if (!given || given.spender !== contract || lower(approveStep.tx.to) !== lower(request.fromToken) || approveStep.tx.chainId !== request.fromChainId) refuse("approval");
    }
    if (contract && amount !== null) approve = { token: lower(request.fromToken), spender: contract, amountRaw: amount.toString() };
  } else if (approveStep) {
    refuse("approval");
  }

  // ---- the transaction data.
  if (p.provider === "relay") {
    const deposit = parseRelayDeposit(tx.data);
    if (!deposit || deposit.depositor !== user || deposit.native !== native) refuse("calldata");
    else if (native) {
      if (amount !== null && value !== amount) refuse("amount");
    } else {
      if (deposit.token !== lower(request.fromToken)) refuse("asset");
      if (amount !== null && deposit.amountRaw !== amount) refuse("amount");
      if (value !== 0n) refuse("value");
    }
  } else {
    const data = parseLifiBridgeData(tx.data);
    if (!data) refuse("calldata");
    else {
      if (data.receiver !== user) refuse("receiver");
      if (data.destinationChainId !== BigInt(request.toChainId)) refuse("destination_chain");
      if (data.sendingAssetId !== lower(request.fromToken)) refuse("asset");
      if (data.hasDestinationCall) refuse("destination_call");
      const included = toBig(p.includedFeesRaw);
      if (amount !== null && included !== null) {
        if (data.minAmount > amount || data.minAmount < amount - included) refuse("amount");
        if (amount - data.minAmount > (amount * BigInt(MAX_INCLUDED_FEE_BPS)) / 10_000n) refuse("fees");
      } else refuse("amount");
    }
  }

  if (reasons.size > 0) return fail();
  const confirmed = ctx.confirmedMinRaw ? toBig(ctx.confirmedMinRaw) : null;
  return {
    ok: true,
    plan: {
      approve,
      bridge: { to: lower(tx.to), data: tx.data, value: value.toString(), chainId: tx.chainId },
      minLowered: confirmed !== null && min !== null && min < confirmed,
      nativeSupplementRaw: supplement.toString(),
    },
  };
}

// ---- Status -----------------------------------------------------------------------------------------------

export type BridgeStatusState = "pending" | "completed" | "refunded" | "failed" | "unknown";
export interface BridgeStatusResponse {
  state: BridgeStatusState;
  /** Destination transaction hash, when the provider confirmed one. */
  destTxHash: string | null;
}

export const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
