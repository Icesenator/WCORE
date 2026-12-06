import type { BridgeFee, BridgeProviderId, BridgeQuoteRequest } from "./bridge";
import { RELAY_DEPOSITORIES, RELAY_FILL_CHAINS, RELAY_PROTOCOL_CHAINS } from "./bridge-contracts";
import { checkRelayOrder, type RelayOrder } from "./bridge-relay-order";

/**
 * Bridge lot 2: what the browser checks before it asks the wallet to sign anything from a bridge provider.
 * Pure (its only dependency is the hash function of viem). The server prepares an executable quote, but only this check, run in the browser
 * right before each send, decides whether a transaction is signed. Any doubt means "outbound link", never a signature.
 */

export const NATIVE_ADDRESS = "0x0000000000000000000000000000000000000000";
/** A native supplement above this many dollars is never signed (decision of Florian, design §5.3). */
export const NATIVE_SUPPLEMENT_CAP_USD = 20;
/** A prepared quote older than this is asked again. */
export const PREPARED_MAX_AGE_MS = 60_000;
/** A quote stamped in the future (clock skew tolerated) is as suspect as an old one. */
export const PREPARED_MAX_FUTURE_MS = 5_000;
/**
 * Independent floor for the minimum received when the same asset leaves and arrives (a native coin to the same native coin):
 * at least this percent of the amount sent, fees and slippage included. A quote below it is not signed from WCORE.
 */
export const SAME_ASSET_MIN_PERCENT = 95n;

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
  /** Relay: the protocol order and its id (`protocol.v2`), which the deposit's `id` must commit to. */
  relayOrder?: RelayOrder | null;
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
  /**
   * true when WCORE itself bounded the minimum received (same asset in and out). false: the minimum is the provider's word,
   * so the caller must have it confirmed explicitly by the user, shown in clear (`confirmedMinRaw`), before signing.
   */
  minVerified: boolean;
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
  minimum_floor: "The minimum received is far below what you send: WCORE will not sign it",
  chain_not_served: "This route uses a chain Relay settlement is not verified on: use the links",
  link_only: "This provider is offered as links only: WCORE does not run it",
  disabled: "Execution is switched off right now",
  order: "The order Relay committed to does not match what you chose",
};

/** Native coins WCORE knows by chain, with a price far above any plausible one: independent of the provider's answer. */
const NATIVE_COINS: Record<number, { symbol: string; decimals: number }> = {
  1: { symbol: "ETH", decimals: 18 }, 10: { symbol: "ETH", decimals: 18 }, 8453: { symbol: "ETH", decimals: 18 }, 42161: { symbol: "ETH", decimals: 18 },
  59144: { symbol: "ETH", decimals: 18 }, 534352: { symbol: "ETH", decimals: 18 }, 81457: { symbol: "ETH", decimals: 18 }, 324: { symbol: "ETH", decimals: 18 },
  34443: { symbol: "ETH", decimals: 18 }, 7777777: { symbol: "ETH", decimals: 18 }, 480: { symbol: "ETH", decimals: 18 }, 130: { symbol: "ETH", decimals: 18 },
  57073: { symbol: "ETH", decimals: 18 }, 2741: { symbol: "ETH", decimals: 18 },
  56: { symbol: "BNB", decimals: 18 }, 137: { symbol: "POL", decimals: 18 }, 43114: { symbol: "AVAX", decimals: 18 }, 100: { symbol: "XDAI", decimals: 18 },
  42220: { symbol: "CELO", decimals: 18 }, 146: { symbol: "S", decimals: 18 }, 5000: { symbol: "MNT", decimals: 18 }, 80094: { symbol: "BERA", decimals: 18 },
};
const NATIVE_PRICE_CEILING_USD: Record<string, number> = { ETH: 10_000, BNB: 2_000, POL: 10, AVAX: 200, XDAI: 2, CELO: 5, S: 5, MNT: 10, BERA: 50 };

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
  /** The `bytes32 id` argument (last word), lowercase. */
  id: string;
}

function parseRelayDeposit(data: string): RelayDeposit | null {
  const parsed = words(data);
  if (!parsed) return null;
  if (parsed.selector === SEL_DEPOSIT_NATIVE && parsed.words.length === 2) {
    const depositor = wordAddress(parsed.words[0]);
    return depositor ? { native: true, depositor, token: null, amountRaw: null, id: `0x${lower(parsed.words[1]!)}` } : null;
  }
  if (parsed.selector === SEL_DEPOSIT_ERC20 && parsed.words.length === 4) {
    const depositor = wordAddress(parsed.words[0]);
    const token = wordAddress(parsed.words[1]);
    const amountRaw = wordUint(parsed.words[2]);
    return depositor && token && amountRaw !== null ? { native: false, depositor, token, amountRaw, id: `0x${lower(parsed.words[3]!)}` } : null;
  }
  return null;
}

/** The contract a provider's transaction may call on this chain, from the frozen list. */
export function pinnedContract(provider: BridgeProviderId, chainId: number): string | null {
  return provider === "relay" ? (RELAY_DEPOSITORIES[chainId] ?? null) : null;
}

const toBig = (value: string): bigint | null => (DIGITS.test(value) ? BigInt(value) : null);

/** The wallet must be on the departure chain right before each send (the bridge re-reads `eth_chainId` each time). */
/** Native coin to the same native coin: the only case where WCORE can bound the minimum without an oracle. */
export function sameNativeAsset(request: BridgeQuoteRequest): boolean {
  const from = NATIVE_COINS[request.fromChainId];
  const to = NATIVE_COINS[request.toChainId];
  return !!from && !!to && isNativeToken(request.fromToken) && isNativeToken(request.toToken) && from.symbol === to.symbol && from.decimals === to.decimals;
}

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
  // LI.FI calls cannot be tied to what the user chose (the minimum received and the whole call are not provable from
  // the data): LI.FI is served as outbound links only. Only Relay's explicit deposit can be signed from WCORE.
  if (p.provider === "lifi") return { ok: false, reasons: ["link_only"] };
  if (p.provider !== "relay") return { ok: false, reasons: ["provider_unknown"] };
  const { request } = ctx;
  const user = lower(ctx.walletAddress);
  const native = isNativeToken(request.fromToken);
  const amount = toBig(request.amountRaw);

  if (!ctx.executableChainIds.has(request.fromChainId)) refuse("disabled_chain");
  const age = (ctx.now ?? Date.now()) - p.preparedAt;
  if (!Number.isFinite(age) || age > PREPARED_MAX_AGE_MS || age < -PREPARED_MAX_FUTURE_MS) refuse("stale");
  if (amount !== null && amount <= 0n) refuse("amount");
  const fromSlug = RELAY_PROTOCOL_CHAINS[request.fromChainId];
  const toSlug = RELAY_PROTOCOL_CHAINS[request.toChainId];
  if (!fromSlug || !toSlug || !RELAY_FILL_CHAINS.includes(fromSlug) || !RELAY_FILL_CHAINS.includes(toSlug)) refuse("chain_not_served");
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
  const minVerified = sameNativeAsset(request);
  if (minVerified && min !== null && amount !== null && min * 100n < amount * SAME_ASSET_MIN_PERCENT) refuse("minimum_floor");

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
    // Decimals and a price ceiling come from WCORE's own table, never from the provider's answer.
    const coin = NATIVE_COINS[request.fromChainId];
    const ceiling = coin ? NATIVE_PRICE_CEILING_USD[coin.symbol] : undefined;
    if (!coin || ceiling === undefined) refuse("price_unknown");
    else if (supplement * BigInt(ceiling) > BigInt(NATIVE_SUPPLEMENT_CAP_USD) * 10n ** BigInt(coin.decimals)) refuse("value");
  }

  // ---- the approval: WCORE's own, to the listed contract, for the exact amount.
  let approve: ExecutionPlan["approve"] = null;
  if (!native) {
    if (!contract) refuse("approval");
    else if (approveStep?.tx) {
      const given = parseApprove(approveStep.tx.data);
      if (!given || given.spender !== contract || lower(approveStep.tx.to) !== lower(request.fromToken) || approveStep.tx.chainId !== request.fromChainId) refuse("approval");
    }
    if (contract && amount !== null) approve = { token: lower(request.fromToken), spender: contract, amountRaw: amount.toString() };
  } else if (approveStep) {
    refuse("approval");
  }

  // ---- the transaction data.
  const deposit = parseRelayDeposit(tx.data);
  if (!deposit || deposit.depositor !== user || deposit.native !== native) refuse("calldata");
  else if (native) {
    if (amount !== null && value !== amount) refuse("amount");
  } else {
    if (deposit.token !== lower(request.fromToken)) refuse("asset");
    if (amount !== null && deposit.amountRaw !== amount) refuse("amount");
    if (value !== 0n) refuse("value");
  }

  // ---- the order: the id in the deposit must be the hash of an order that names this wallet, these tokens, this minimum.
  if (deposit) {
    const checked = checkRelayOrder(p.relayOrder, {
      fromChainId: request.fromChainId,
      toChainId: request.toChainId,
      fromToken: request.fromToken,
      toToken: request.toToken,
      amountRaw: request.amountRaw,
      user,
      toAmountMinRaw: p.toAmountMinRaw,
      toAmountRaw: p.toAmountRaw,
      depositId: deposit.id,
      now: ctx.now ?? Date.now(),
    });
    if (checked !== null) refuse("order");
  }

  if (reasons.size > 0) return fail();
  const confirmed = ctx.confirmedMinRaw ? toBig(ctx.confirmedMinRaw) : null;
  return {
    ok: true,
    plan: {
      approve,
      bridge: { to: lower(tx.to), data: tx.data, value: value.toString(), chainId: tx.chainId },
      minVerified,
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
