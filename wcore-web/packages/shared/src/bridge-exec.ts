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
  /** Symbol and decimals of the two tokens the user picked (the token lists, not the quote). */
  fromTokenMeta?: { symbol: string; decimals: number } | null;
  toTokenMeta?: { symbol: string; decimals: number } | null;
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
  minimum_unbound: "The minimum received cannot be tied to the transaction for this pair of assets",
  disabled: "Execution is switched off right now",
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
 * Bridge facets WCORE decodes completely (selector -> bridge tool). Any other selector is never signed. Only forms that
 * were seen in real quotes and whose every word can be tied to the user's choice are listed; extending it needs a new
 * fixture and its adversarial tests.
 */
const LIFI_FACETS: Record<string, { tool: string; facet: (facet: bigint[], user: bigint) => boolean }> = {
  // Facet data seen in a real quote: four fee words, one small number, the receiver, the offset of an empty bytes field.
  "17917a4e": {
    tool: "polymerStandard",
    facet: (f, user) => f.length === 8 && f.slice(0, 5).every((v) => v < SMALL) && f[5] === user && f[6] === 224n && f[7] === 0n,
  },
};
/** The fee collector the diamond may call for its own fee, per departure chain (seen in real quotes). */
const LIFI_FEE_COLLECTORS: Record<number, string> = { 8453: "0xde2b920506ee931a6a2abdf566526220214fbbae" };
const LIFI_FEE_RECIPIENT = "0xc06ebbefd94032b85424d51906e2a335efae264b";
const FEE_SELECTOR_NATIVE = "e8ae67f0";
const FEE_SELECTOR_TOKEN = "332d746b";
const SMALL = 1n << 64n;

export interface LifiEnv {
  chainId: number;
  amount: bigint;
  native: boolean;
  token: string;
  user: string;
  tool: string;
}

/**
 * Strict reading of the whole LI.FI call, `swapAndStartBridgeTokensVia<facet>(BridgeData, SwapData[], facetData)`:
 * exact layout (no byte before, between or after the three parts), the single swap is the fee collection (pinned
 * collector, exact amount, bounded fee words), the facet data holds only small numbers and the user's own address.
 * Returns the decoded BridgeData, or null for any form that is not entirely controlled.
 */
export function checkLifiCalldata(data: string, env: LifiEnv): LifiBridgeData | null {
  const parsed = words(data);
  const known = parsed ? LIFI_FACETS[parsed.selector] : undefined;
  if (!parsed || !known || known.tool !== env.tool) return null;
  const w = parsed.words;
  const num = (i: number): bigint | null => (i >= 0 && i < w.length ? wordUint(w[i]) : null);
  const at = (i: number): number | null => {
    const v = num(i);
    return v !== null && v % 32n === 0n && v < BigInt(w.length) * 32n ? Number(v / 32n) : null;
  };
  const padded = (first: number, length: number): boolean => {
    const rest = w.slice(first, first + Math.ceil(length / 32)).join("").slice(length * 2);
    return /^0*$/.test(rest);
  };
  const bridge = parseLifiBridgeData(data);
  if (!bridge || num(0) !== 96n || num(3 + 3) !== 0n) return null;
  // BridgeData: ten head words, then its two strings (bridge name = the quote's tool, integrator tag).
  const swapAt = at(1);
  const facetAt = at(2);
  const s1 = at(4);
  const s2 = at(5);
  if (swapAt === null || facetAt === null || s1 !== 10 || s2 === null) return null;
  const len1 = Number(num(3 + s1) ?? 9999n);
  const len2Index = 3 + s2;
  const len2 = Number(num(len2Index) ?? 9999n);
  if (len1 > 64 || len2 > 64 || s2 !== s1 + 1 + Math.ceil(len1 / 32)) return null;
  const name = Buffer.from(w.slice(3 + s1 + 1, 3 + s1 + 1 + Math.ceil(len1 / 32)).join("").slice(0, len1 * 2), "hex").toString("latin1");
  if (name !== env.tool || !padded(3 + s1 + 1, len1) || !padded(len2Index + 1, len2)) return null;
  const bridgeEnd = len2Index + 1 + Math.ceil(len2 / 32);
  if (swapAt !== bridgeEnd || !bridge.hasSourceSwaps || bridge.hasDestinationCall) return null;
  // SwapData[]: exactly one entry, the fee collection.
  const s = swapAt + 2;
  if (num(swapAt) !== 1n || num(swapAt + 1) !== 32n || num(s + 5) !== 224n || num(s + 6) !== 1n) return null;
  const collector = LIFI_FEE_COLLECTORS[env.chainId];
  const wanted = env.native ? NATIVE_ADDRESS : lower(env.token);
  if (!collector || wordAddress(w[s]) !== collector || wordAddress(w[s + 1]) !== collector) return null;
  if (wordAddress(w[s + 2]) !== wanted || wordAddress(w[s + 3]) !== wanted || num(s + 4) !== env.amount) return null;
  const cdLen = Number(num(s + 7) ?? 9999n);
  const cdStart = s + 8;
  if (cdLen > 512 || facetAt !== cdStart + Math.ceil(cdLen / 32) || !padded(cdStart, cdLen)) return null;
  const call = w.slice(cdStart, cdStart + Math.ceil(cdLen / 32)).join("").slice(0, cdLen * 2);
  const expectSelector = env.native ? FEE_SELECTOR_NATIVE : FEE_SELECTOR_TOKEN;
  const expectArgs = env.native ? 4 : 5;
  if (call.slice(0, 8) !== expectSelector || cdLen !== 4 + expectArgs * 32) return null;
  const cap = (env.amount * BigInt(MAX_INCLUDED_FEE_BPS)) / 10_000n;
  let feeWords = 0n;
  for (let i = 8; i < call.length; i += 64) {
    const word = call.slice(i, i + 64);
    const value = BigInt(`0x${word}`);
    if (value < SMALL) feeWords += value;
    else if (wordAddress(word) !== LIFI_FEE_RECIPIENT && !(!env.native && wordAddress(word) === wanted)) return null;
  }
  if (feeWords > cap) return null;
  // Facet data: exactly the recorded template (small numbers, the user's own address). Any other word count or value is refused.
  const facet = w.slice(facetAt).map((word) => wordUint(word));
  if (facet.some((v) => v === null) || !known.facet(facet as bigint[], BigInt(env.user))) return null;
  if (num(3 + 3) !== 0n) return null;
  return bridge;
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
    const data = amount === null ? null : checkLifiCalldata(tx.data, { chainId: request.fromChainId, amount, native, token: request.fromToken, user, tool: p.tool });
    if (!data) refuse("calldata");
    else {
      // The minimum shown can only be tied to the call when both assets are the same asset: it can never exceed
      // what enters the bridge. Any other pair has no binding, so no signature (outbound link).
      const from = ctx.fromTokenMeta;
      const to = ctx.toTokenMeta;
      if (!from || !to || from.decimals !== to.decimals || lower(from.symbol) !== lower(to.symbol)) refuse("minimum_unbound");
      else if (min !== null && min > data.minAmount) refuse("minimum");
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
