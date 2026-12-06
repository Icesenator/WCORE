import { hashStruct } from "viem";
import { RELAY_PROTOCOL_CHAINS } from "./bridge-contracts";

/**
 * Relay's protocol order (`protocol.v2.orderData` of `POST /quote/v3` with `includeProtocolData`) and its identifier.
 *
 * The depositor's transaction carries only a `bytes32` order id. Relay documents (docs.relay.link, "Input Validation")
 * that this id is the EIP-712 struct hash of the order, so the order can be recomputed locally: that is what binds
 * the recipient, the guaranteed minimum, the currencies, the chains and the deadline to what is signed. The types and
 * the normalisation below follow `getOrderId` of the published `@relay-protocol/settlement-sdk` (EVM chains only:
 * an address is its 20 raw bytes), and the tests pin vectors produced by that very SDK.
 */

export interface RelayOrderData {
  version: string;
  solverChainId: string;
  solver: string;
  salt: string;
  inputs: Array<{
    payment: { chainId: string; currency: string; amount: string; weight: string };
    refunds: Array<{ chainId: string; recipient: string; currency: string; minimumAmount: string; deadline: number; extraData: string }>;
  }>;
  output: {
    chainId: string;
    payments: Array<{ recipient: string; currency: string; minimumAmount: string; expectedAmount: string }>;
    calls: string[];
    deadline: number;
    extraData: string;
  };
  fees: Array<{ recipientChainId: string; recipient: string; currencyChainId: string; currency: string; amount: string }>;
}

export interface RelayOrder {
  orderId: string;
  orderData: RelayOrderData;
}

const ORDER_TYPES = {
  Order: [
    { name: "version", type: "string" },
    { name: "solverChainId", type: "string" },
    { name: "solver", type: "address" },
    { name: "salt", type: "uint256" },
    { name: "inputs", type: "Input[]" },
    { name: "output", type: "Output" },
    { name: "fees", type: "Fee[]" },
  ],
  Input: [
    { name: "payment", type: "InputPayment" },
    { name: "refunds", type: "InputRefund[]" },
  ],
  InputPayment: [
    { name: "chainId", type: "string" },
    { name: "currency", type: "bytes" },
    { name: "amount", type: "uint256" },
    { name: "weight", type: "uint256" },
  ],
  InputRefund: [
    { name: "chainId", type: "string" },
    { name: "recipient", type: "bytes" },
    { name: "currency", type: "bytes" },
    { name: "minimumAmount", type: "uint256" },
    { name: "deadline", type: "uint32" },
    { name: "extraData", type: "bytes" },
  ],
  Output: [
    { name: "chainId", type: "string" },
    { name: "payments", type: "OutputPayment[]" },
    { name: "deadline", type: "uint32" },
    { name: "calls", type: "bytes[]" },
    { name: "extraData", type: "bytes" },
  ],
  OutputPayment: [
    { name: "recipient", type: "bytes" },
    { name: "currency", type: "bytes" },
    { name: "minimumAmount", type: "uint256" },
    { name: "expectedAmount", type: "uint256" },
  ],
  Fee: [
    { name: "recipientChainId", type: "string" },
    { name: "recipient", type: "bytes" },
    { name: "currencyChainId", type: "string" },
    { name: "currency", type: "bytes" },
    { name: "amount", type: "uint256" },
  ],
} as const;

/**
 * `extraData` of an EVM order is the ABI encoding of `fillContract`, the contract that settles the order on that chain.
 * Every EVM order of Relay's documentation (docs.relay.link llms-full.txt: all EVM outputs and refunds of the ten published
 * examples, on ethereum, base, optimism and arbitrum) carries this one value. Any other value is refused: an arbitrary
 * fill contract is not something the order id lets WCORE verify, so it must come from a list, not from the quote.
 */
export const RELAY_FILL_EXTRA_DATA = "0x000000000000000000000000b92fe925dc43a0ecde6c8b1a2709c170ec4fff4f".toLowerCase();

/**
 * Chains where code exists at that address (`eth_getCode` on the public RPC of each chain Relay lists, 2026-12-06): 44 of 49.
 * Empty there: cronos, metis, mantle, linea; unreachable: worldchain. A chain outside this list is not served from WCORE
 * (outbound link), because nothing shows which contract settles its orders. Same address on many chains is what a deterministic
 * deployment gives, and it is evidence, not proof: the extraData value stays a pinned constant, never read from the quote.
 */
const FILL_CHAINS: ReadonlySet<string> = new Set(["abstract","apechain","arbitrum","arc","avalanche","base","berachain","bnb","bob","boba","celo","doma","elysium","ethereum","flow","gensyn","gnosis","hyperevm","ink","katana","manta","megaeth","mode","monad","morph","mythos","optimism","plasma","plume","polygon","robinhood","ronin","scroll","shape","somnia","soneium","sonic","stable","tempo","unichain","xlayer","zircuit","zksync","zora"]);

/**
 * The solver and its chain: the same in all ten orders of Relay's documentation, and the documentation names this address as
 * the signer to pin ("pin the expected signer in your integration using independently verified configuration").
 */
export const RELAY_SOLVER = "0xf70da97812cb96acdf810712aa562db8dfa3dbef".toLowerCase();
export const RELAY_SOLVER_CHAIN = "base";

/**
 * The guaranteed minimum may not fall below this share of the estimate. Relay's published quotes sit at 98 %; a minimum
 * far below the estimate would let the order settle for almost nothing, so it is served as an outbound link instead.
 */
export const MIN_OUTPUT_PERCENT = 90;

/** The only order version and input weight of the published examples (version "v1", weight "1"); anything else is not understood. */
const ORDER_VERSION = "v1";
const INPUT_WEIGHT = "1";
/** An order must still be alive when the deposit is mined, and must not be open for longer than a day (seconds). */
export const ORDER_MIN_REMAINING_SEC = 120;
export const ORDER_MAX_LIFETIME_SEC = 24 * 3600;
/** Refunds may stay claimable a little longer than the order, never indefinitely (seconds after the order's deadline). */
export const REFUND_MAX_EXTRA_SEC = 7 * 24 * 3600;

const KNOWN_SLUGS: ReadonlySet<string> = new Set(Object.values(RELAY_PROTOCOL_CHAINS));
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const BYTES = /^0x(?:[0-9a-fA-F]{2})*$/;
const DIGITS = /^\d{1,78}$/;
const SALT = /^(?:\d{1,78}|0x[0-9a-fA-F]{1,64})$/;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string => {
  if (typeof value !== "string") throw new Error("not a string");
  return value;
};
const slug = (value: unknown): string => {
  const s = str(value);
  if (!KNOWN_SLUGS.has(s)) throw new Error("chain not supported");
  return s;
};
const address = (value: unknown): string => {
  const s = str(value);
  if (!ADDRESS.test(s)) throw new Error("not an address");
  return s.toLowerCase();
};
const bytes = (value: unknown): string => {
  const s = str(value);
  if (!BYTES.test(s)) throw new Error("not bytes");
  return s.toLowerCase();
};
const uint = (value: unknown): string => {
  const s = str(value);
  if (!DIGITS.test(s) || BigInt(s) >= 1n << 256n) throw new Error("not a uint256");
  return s;
};
const uint32 = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new Error("not a uint32");
  return value;
};
const list = (value: unknown): unknown[] => {
  if (!Array.isArray(value)) throw new Error("not a list");
  return value;
};
const obj = (value: unknown): Record<string, unknown> => {
  if (!isObject(value)) throw new Error("not an object");
  return value;
};

/**
 * The order as it will be hashed, or null when anything is outside what WCORE can check (unknown chain, non-EVM
 * address, malformed number). EVM chains only: every chain named by the order must be on the frozen list.
 */
export function normalizeRelayOrder(raw: unknown): RelayOrderData | null {
  try {
    const o = obj(raw);
    const output = obj(o.output);
    const salt = str(o.salt);
    if (!SALT.test(salt) || BigInt(salt) >= 1n << 256n) return null;
    return {
      version: str(o.version),
      solverChainId: slug(o.solverChainId),
      solver: address(o.solver),
      salt,
      inputs: list(o.inputs).map((input) => {
        const i = obj(input);
        const payment = obj(i.payment);
        return {
          payment: { chainId: slug(payment.chainId), currency: address(payment.currency), amount: uint(payment.amount), weight: uint(payment.weight) },
          refunds: list(i.refunds).map((refund) => {
            const r = obj(refund);
            return {
              chainId: slug(r.chainId),
              recipient: address(r.recipient),
              currency: address(r.currency),
              minimumAmount: uint(r.minimumAmount),
              deadline: uint32(r.deadline),
              extraData: bytes(r.extraData),
            };
          }),
        };
      }),
      output: {
        chainId: slug(output.chainId),
        payments: list(output.payments).map((payment) => {
          const p = obj(payment);
          return { recipient: address(p.recipient), currency: address(p.currency), minimumAmount: uint(p.minimumAmount), expectedAmount: uint(p.expectedAmount) };
        }),
        calls: list(output.calls).map(bytes),
        deadline: uint32(output.deadline),
        extraData: bytes(output.extraData),
      },
      fees: list(o.fees).map((fee) => {
        const f = obj(fee);
        return {
          recipientChainId: slug(f.recipientChainId),
          recipient: address(f.recipient),
          currencyChainId: slug(f.currencyChainId),
          currency: address(f.currency),
          amount: uint(f.amount),
        };
      }),
    };
  } catch {
    return null;
  }
}

/** The order id (EIP-712 struct hash, lowercase) of an order WCORE can read, or null. */
export function relayOrderId(raw: unknown): string | null {
  const order = normalizeRelayOrder(raw);
  if (!order) return null;
  try {
    return hashStruct({ types: ORDER_TYPES, primaryType: "Order", data: order as never }).toLowerCase();
  } catch {
    return null;
  }
}

export interface RelayOrderExpectation {
  /** Protocol identifiers of the departure and arrival chains, from the frozen list. */
  fromChainId: number;
  toChainId: number;
  fromToken: string;
  toToken: string;
  amountRaw: string;
  /** The connected wallet: the only recipient and refund address allowed. */
  user: string;
  /** The minimum and the estimate shown to the user, raw units of the arrival token. */
  toAmountMinRaw: string;
  toAmountRaw: string;
  /** The `id` argument of the deposit call that would be signed. */
  depositId: string;
  /** Ms. */
  now: number;
}

/**
 * Binds the order to what the user chose and to the deposit about to be signed. Returns null when everything holds,
 * or a short label of the first thing that does not (never shown as such: the guard reports one reason).
 */
export function checkRelayOrder(order: RelayOrder | null | undefined, want: RelayOrderExpectation): string | null {
  try {
    return checkOrder(order, want);
  } catch {
    return "order could not be checked";
  }
}

function checkOrder(order: RelayOrder | null | undefined, want: RelayOrderExpectation): string | null {
  // What the caller expects must itself be well formed, and the amount sent strictly positive, before anything is compared.
  if (![want.amountRaw, want.toAmountMinRaw, want.toAmountRaw].every((v) => typeof v === "string" && DIGITS.test(v)) || BigInt(want.amountRaw) <= 0n) return "expectation";
  const ADDR = /^0x[0-9a-fA-F]{40}$/;
  if (!ADDR.test(want.user) || /^0x0{40}$/.test(want.user) || !ADDR.test(want.fromToken) || !ADDR.test(want.toToken)) return "expectation";
  if (!Number.isFinite(want.now) || want.now <= 0 || typeof want.depositId !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(want.depositId)) return "expectation";
  const nowSec = want.now / 1000;
  if (!order || typeof order.orderId !== "string") return "no order";
  const data = normalizeRelayOrder(order.orderData);
  if (!data) return "order unreadable";
  if (data.version !== ORDER_VERSION) return "order version";
  if (data.solver.toLowerCase() !== RELAY_SOLVER || data.solverChainId !== RELAY_SOLVER_CHAIN) return "solver";
  const id = relayOrderId(order.orderData);
  if (id === null || id !== order.orderId.toLowerCase()) return "order id does not match the order";
  if (id !== want.depositId.toLowerCase()) return "deposit does not commit to the order";

  const from = RELAY_PROTOCOL_CHAINS[want.fromChainId];
  const to = RELAY_PROTOCOL_CHAINS[want.toChainId];
  if (!from || !to || !FILL_CHAINS.has(from) || !FILL_CHAINS.has(to)) return "chain";
  const user = want.user.toLowerCase();

  if (data.inputs.length !== 1) return "inputs";
  const input = data.inputs[0]!;
  if (input.payment.weight !== INPUT_WEIGHT) return "input weight";
  if (input.payment.chainId !== from || input.payment.currency !== want.fromToken.toLowerCase() || BigInt(input.payment.amount) !== BigInt(want.amountRaw)) return "input payment";
  // Relay publishes one refund per chain of the route, departure and arrival, both required (all ten published orders have both), all to the wallet. A refund goes only to the
  // wallet that paid, in the currency of its own chain's leg (sent token on departure, received token on arrival), under the
  // settlement contract, with a deadline that does not end before the order's, and no floor above the amount at stake.
  if (input.refunds.length < 1 || input.refunds.length > 2) return "refund";
  const refundChains = new Set(input.refunds.map((r) => r.chainId));
  if (refundChains.size !== input.refunds.length || !refundChains.has(from) || !refundChains.has(to)) return "refund";
  for (const r of input.refunds) {
    const departure = r.chainId === from;
    if (!departure && r.chainId !== to) return "refund chain";
    if (r.recipient !== user) return "refund recipient";
    if (r.currency !== (departure ? want.fromToken : want.toToken).toLowerCase()) return "refund currency";
    if (r.extraData !== RELAY_FILL_EXTRA_DATA) return "refund extraData";
    // The floor is "0" in all ten published orders (refund of whatever came back), so a positive floor is not required: it could
    // only make a refund impossible. It is bounded by the amount at stake, and the currency and recipient are checked above.
    if (BigInt(r.minimumAmount) > (departure ? BigInt(want.amountRaw) : BigInt(data.output.payments[0]?.expectedAmount ?? "0"))) return "refund minimum";
    // Relay's published refunds all end exactly with the order, so "not before the order" is what the data supports.
    if (r.deadline < data.output.deadline || r.deadline < nowSec + ORDER_MIN_REMAINING_SEC || r.deadline > data.output.deadline + REFUND_MAX_EXTRA_SEC) return "refund deadline";
  }

  const out = data.output;
  if (out.chainId !== to) return "output chain";
  if (out.payments.length !== 1) return "output payments";
  const pay = out.payments[0]!;
  if (pay.recipient !== user) return "output recipient";
  if (pay.currency !== want.toToken.toLowerCase()) return "output currency";
  if (BigInt(pay.minimumAmount) !== BigInt(want.toAmountMinRaw) || BigInt(pay.expectedAmount) !== BigInt(want.toAmountRaw)) return "output amount";
  if (BigInt(pay.minimumAmount) <= 0n || BigInt(pay.minimumAmount) > BigInt(pay.expectedAmount)) return "output minimum";
  if (BigInt(pay.minimumAmount) * 100n < BigInt(pay.expectedAmount) * BigInt(MIN_OUTPUT_PERCENT)) return "output minimum";
  // No call may run on the arrival chain, and no fee line may hide in the order.
  if (out.calls.length !== 0) return "output calls";
  if (out.extraData !== RELAY_FILL_EXTRA_DATA) return "output extraData";
  if (data.fees.length !== 0) return "fees";
  // The order must outlive the signature by a margin and not stay open for more than a day.
  if (out.deadline < nowSec + ORDER_MIN_REMAINING_SEC) return "expired";
  if (out.deadline > nowSec + ORDER_MAX_LIFETIME_SEC) return "deadline too far";
  return null;
}
