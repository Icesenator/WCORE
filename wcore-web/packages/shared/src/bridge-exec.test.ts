import { describe, expect, it } from "vitest";

import { LIFI_DIAMONDS, RELAY_DEPOSITORIES, RELAY_PROTOCOL_CHAINS } from "./bridge-contracts";
import { readFileSync } from "node:fs";

import { RELAY_FILL_CHAINS, RELAY_FILL_CODE_SHA256, RELAY_FILL_CONTRACT } from "./bridge-contracts";
import { sameNativeAsset, SAME_ASSET_MIN_PERCENT } from "./bridge-exec";
import { checkRelayOrder, MIN_OUTPUT_PERCENT, RELAY_SOLVER, ORDER_MAX_LIFETIME_SEC, ORDER_MIN_REMAINING_SEC, REFUND_MAX_EXTRA_SEC, relayOrderId, RELAY_FILL_EXTRA_DATA, type RelayOrder, type RelayOrderExpectation } from "./bridge-relay-order";
import {
  buildAllowanceData,
  buildApproveData,
  checkPrepared,
  checkWalletChain,
  parseApprove,
  pinnedContract,
  type GuardContext,
  type PreparedBridge,
  type PreparedStep,
} from "./bridge-exec";

// Calldata copied from real answers of 2026-12-06 (neutral wallet 0x…dEaD, Base -> Arbitrum), see apps/api/src/bridge/fixtures.
const USER = "0x000000000000000000000000000000000000dEaD";
const NATIVE = "0x0000000000000000000000000000000000000000";
const USDC_BASE = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const USDC_ARB = "0xaf88d065e77c8cc2239327c5edb3a432268e5831";
const DIAMOND = LIFI_DIAMONDS[8453]!;
const DEPOSITORY = RELAY_DEPOSITORIES[8453]!;

const LIFI_ETH_DATA =
  "0x4c279d6b00000000000000000000000000000000000000000000000000000000000000600000000000000000000000000000000000000000000000000000000000000220000000000000000000000000000000000000000000000000000000000000040039f9568e43d6a0470aabdfd61e0c9b2729e58f6a89b9b6681fe06861beca6ec60000000000000000000000000000000000000000000000000000000000000140000000000000000000000000000000000000000000000000000000000000018000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000dead00000000000000000000000000000000000000000000000000237035aba27000000000000000000000000000000000000000000000000000000000000000a4b10000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000096c61796572737761700000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000577636f726500000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000020000000000000000000000000de2b920506ee931a6a2abdf566526220214fbbae000000000000000000000000de2b920506ee931a6a2abdf566526220214fbbae00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000002386f26fc1000000000000000000000000000000000000000000000000000000000000000000e0000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000840e8ae67f00000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000001000000000000000000000000c06ebbefd94032b85424d51906e2a335efae264b000000000000000000000000000000000000000000000000000016bcc41e9000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001c19d0a0000000000000000000000002fc617e933a52713247ce25730f6695920b3befe000000000000000000000000000000000000000000000000000000000000dead000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000c0000000000000000000000000000000000000000000000000000000006b1549f40000000000000000000000000000000000000000000000000000000000000041531eb0140c37f3a85a0f688be4cf2de544a752608b62da39e777f318d4a9668229d25072ad90a3eea547d46aa506ce52142a605e22bed51f0bd27d798c74d9381b00000000000000000000000000000000000000000000000000000000000000";
const LIFI_USDC_DATA =
  "0x17917a4e0000000000000000000000000000000000000000000000000000000000000060000000000000000000000000000000000000000000000000000000000000022000000000000000000000000000000000000000000000000000000000000004201b0144422fede8b448de05cf80af8a68cc1b0b12ac37a62e756140e8eb4b8515000000000000000000000000000000000000000000000000000000000000014000000000000000000000000000000000000000000000000000000000000001800000000000000000000000000000000000000000000000000000000000000000000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913000000000000000000000000000000000000000000000000000000000000dead00000000000000000000000000000000000000000000000000000000009834d8000000000000000000000000000000000000000000000000000000000000a4b100000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000f706f6c796d65725374616e646172640000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000577636f726500000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000020000000000000000000000000de2b920506ee931a6a2abdf566526220214fbbae000000000000000000000000de2b920506ee931a6a2abdf566526220214fbbae000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913000000000000000000000000000000000000000000000000000000000098968000000000000000000000000000000000000000000000000000000000000000e0000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000a4332d746b000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda0291300000000000000000000000000000000000000000000000000000000000000400000000000000000000000000000000000000000000000000000000000000001000000000000000000000000c06ebbefd94032b85424d51906e2a335efae264b00000000000000000000000000000000000000000000000000000000000061a800000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000007d0000000000000000000000000000000000000000000000000000000000000dead00000000000000000000000000000000000000000000000000000000000000e00000000000000000000000000000000000000000000000000000000000000000";
/** The order Relay would commit to for these values (a recorded layout; its hash is pinned against the SDK in bridge-relay-order.test.ts). */
const FILL = "0x000000000000000000000000b92fe925dc43a0ecde6c8b1a2709c170ec4fff4f";
function orderFor(p: { fromChainId: number; toChainId: number; fromToken: string; toToken: string; amountRaw: string; user: string; toAmountMinRaw: string; toAmountRaw: string }): RelayOrder {
  const from = RELAY_PROTOCOL_CHAINS[p.fromChainId]!;
  const to = RELAY_PROTOCOL_CHAINS[p.toChainId]!;
  const orderData = {
    version: "v1",
    solverChainId: from,
    solver: "0xf70da97812cb96acdf810712aa562db8dfa3dbef",
    salt: "0x" + "11".repeat(32),
    inputs: [{ payment: { chainId: from, currency: p.fromToken, amount: p.amountRaw, weight: "1" }, refunds: [{ chainId: from, recipient: p.user, currency: p.fromToken, minimumAmount: "0", deadline: 1_800_000_600, extraData: FILL }, { chainId: to, recipient: p.user, currency: p.toToken, minimumAmount: "0", deadline: 1_800_000_600, extraData: FILL }] }],
    output: { chainId: to, payments: [{ recipient: p.user, currency: p.toToken, minimumAmount: p.toAmountMinRaw, expectedAmount: p.toAmountRaw }], calls: [] as string[], deadline: 1_800_000_600, extraData: FILL },
    fees: [] as never[],
  };
  return { orderId: relayOrderId(orderData)!, orderData };
}
const NATIVE_DEFAULTS = { ...{ fromChainId: 8453, toChainId: 42161, fromToken: NATIVE, toToken: NATIVE, amountRaw: "10000000000000000" }, user: USER, toAmountMinRaw: "9873720000000000", toAmountRaw: "9972750000000000" };
const USDC_DEFAULTS = { ...{ fromChainId: 8453, toChainId: 42161, fromToken: USDC_BASE, toToken: USDC_ARB, amountRaw: "10000000" }, user: USER, toAmountMinRaw: "9800000", toAmountRaw: "9990000" };
const idWord = (order: RelayOrder) => order.orderId.slice(2);
const RELAY_NATIVE_DATA = "0x49290c1c000000000000000000000000000000000000000000000000000000000000dead" + idWord(orderFor(NATIVE_DEFAULTS));
const RELAY_APPROVE_DATA = "0x095ea7b30000000000000000000000004cd00e387622c35bddb9b4c962c136462338bc310000000000000000000000000000000000000000000000000000000000989680";
const RELAY_ERC20_DATA =
  "0xe8017952000000000000000000000000000000000000000000000000000000000000dead000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda029130000000000000000000000000000000000000000000000000000000000989680" + idWord(orderFor(USDC_DEFAULTS));

const NOW = 1_800_000_000_000;
const ctxFor = (request: GuardContext["request"], over: Partial<GuardContext> = {}): GuardContext => ({
  walletAddress: USER,
  walletChainId: 8453,
  executableChainIds: new Set([8453, 42161, 1]),
  request,
  now: NOW + 1_000,
  ...over,
});

const NATIVE_REQ = { fromChainId: 8453, toChainId: 42161, fromToken: NATIVE, toToken: NATIVE, amountRaw: "10000000000000000" };
const USDC_REQ = { fromChainId: 8453, toChainId: 42161, fromToken: USDC_BASE, toToken: USDC_ARB, amountRaw: "10000000" };

const step = (id: string, to: string, data: string, value = "0", over: Partial<PreparedStep> = {}): PreparedStep => ({
  id,
  kind: "transaction",
  items: 1,
  depositAddress: false,
  tx: { to, data, value, chainId: 8453 },
  ...over,
});

function base(request: GuardContext["request"], over: Partial<PreparedBridge>): PreparedBridge {
  return {
    provider: "lifi",
    requestId: "route-1",
    tool: "layerswap",
    ...request,
    user: USER,
    recipient: USER,
    toAmountRaw: "9972750000000000",
    toAmountMinRaw: "9873720000000000",
    etaSec: 40,
    fees: [],
    wcoreFee: null,
    announcedNativeFeeRaw: "0",
    nativePriceUsd: 1400,
    nativeDecimals: 18,
    includedFeesRaw: "27250000000000",
    approvalAddress: null,
    includedSteps: [{ type: "protocol", tool: "feeCollection" }, { type: "cross", tool: "layerswap" }],
    steps: [],
    preparedAt: NOW,
    ...over,
  };
}

const lifiNative = (over: Partial<PreparedBridge> = {}) => base(NATIVE_REQ, { steps: [step("bridge", DIAMOND, LIFI_ETH_DATA, "10000000000000000")], ...over });
/** Attaches the order Relay would commit to, and (unless the test brings its own steps) the matching deposit id. */
function sealed(p: PreparedBridge, over: Partial<PreparedBridge>): PreparedBridge {
  const order = orderFor(p);
  const steps = over.steps ?? p.steps.map((s) => (s.id === "deposit" && s.tx ? { ...s, tx: { ...s.tx, data: s.tx.data.slice(0, -64) + idWord(order) } } : s));
  return { ...p, relayOrder: over.relayOrder === undefined ? order : over.relayOrder, steps };
}
const relayNative = (over: Partial<PreparedBridge> = {}) =>
  sealed(base(NATIVE_REQ, { provider: "relay", tool: "relay", includedSteps: null, includedFeesRaw: "0", steps: [step("deposit", DEPOSITORY, RELAY_NATIVE_DATA, "10000000000000000")], ...over }), over);
const relayUsdc = (over: Partial<PreparedBridge> = {}) =>
  sealed(
    base(USDC_REQ, {
      provider: "relay",
      tool: "relay",
      includedSteps: null,
      includedFeesRaw: "0",
      toAmountRaw: "9990000",
      toAmountMinRaw: "9800000",
      steps: [step("approve", USDC_BASE, RELAY_APPROVE_DATA), step("deposit", DEPOSITORY, RELAY_ERC20_DATA)],
      ...over,
    }),
    over,
  );
const lifiUsdc = (over: Partial<PreparedBridge> = {}) =>
  base(USDC_REQ, {
    tool: "polymerStandard",
    includedSteps: [{ type: "protocol", tool: "feeCollection" }, { type: "cross", tool: "polymerStandard" }],
    includedFeesRaw: "25000",
    approvalAddress: DIAMOND,
    toAmountRaw: "9976916",
    toAmountMinRaw: "9777378",
    steps: [step("bridge", DIAMOND, LIFI_USDC_DATA)],
    ...over,
  });


const reasonsOf = (result: ReturnType<typeof checkPrepared>) => (result.ok ? [] : result.reasons);

describe("recorded calldata decodes as expected", () => {
  it("reads approve calldata and builds its own", () => {
    expect(parseApprove(RELAY_APPROVE_DATA)).toEqual({ spender: DEPOSITORY, amountRaw: 10_000_000n });
    expect(buildApproveData(DEPOSITORY, 10_000_000n)).toBe(RELAY_APPROVE_DATA);
    expect(buildAllowanceData(USER, DEPOSITORY)).toBe(`0xdd62ed3e${"0".repeat(60)}dead${"0".repeat(24)}4cd00e387622c35bddb9b4c962c136462338bc31`);
  });
});

describe("checkPrepared accepts the real shapes", () => {
  it("Relay native and token routes", () => {
    expect(checkPrepared(relayNative(), ctxFor(NATIVE_REQ)).ok).toBe(true);
    const token = checkPrepared(relayUsdc(), ctxFor(USDC_REQ));
    expect(token).toMatchObject({ ok: true, plan: { approve: { token: USDC_BASE, spender: DEPOSITORY, amountRaw: "10000000" } } });
  });
  it("Relay token route without an approval step (allowance already there)", () => {
    expect(checkPrepared(relayUsdc({ steps: [step("deposit", DEPOSITORY, RELAY_ERC20_DATA)] }), ctxFor(USDC_REQ)).ok).toBe(true);
  });
  it("flags a lower minimum for a new confirmation", () => {
    const result = checkPrepared(relayNative({ toAmountMinRaw: "9800000000000000", toAmountRaw: "9900000000000000" }), ctxFor(NATIVE_REQ, { confirmedMinRaw: "9873720000000000" }));
    expect(result).toMatchObject({ ok: true, plan: { minLowered: true } });
  });
});

describe("hostile transactions are all refused", () => {
  const evil = "0x000000000000000000000000000000000000bEEF";

  it("wrong contract", () => {
    expect(reasonsOf(checkPrepared(relayNative({ steps: [step("bridge", evil, RELAY_NATIVE_DATA, "10000000000000000")] }), ctxFor(NATIVE_REQ)))).toContain("contract_not_listed");
    expect(reasonsOf(checkPrepared(relayNative({ steps: [step("deposit", evil, RELAY_NATIVE_DATA, "10000000000000000")] }), ctxFor(NATIVE_REQ)))).toContain("contract_not_listed");
    // a listed contract of another chain or another provider is no better
    expect(reasonsOf(checkPrepared(relayNative({ steps: [step("deposit", DIAMOND, RELAY_NATIVE_DATA, "10000000000000000")] }), ctxFor(NATIVE_REQ)))).toContain("contract_not_listed");
  });

  it("wrong chain, in the transaction or in the wallet", () => {
    const wrongTx = relayNative({ steps: [{ ...step("deposit", DEPOSITORY, RELAY_NATIVE_DATA, "10000000000000000"), tx: { to: DIAMOND, data: RELAY_NATIVE_DATA, value: "10000000000000000", chainId: 1 } }] });
    expect(reasonsOf(checkPrepared(wrongTx, ctxFor(NATIVE_REQ)))).toContain("tx_chain");
    expect(reasonsOf(checkPrepared(relayNative(), ctxFor(NATIVE_REQ, { walletChainId: 1 })))).toContain("wallet_chain");
    expect(reasonsOf(checkPrepared(relayNative(), ctxFor(NATIVE_REQ, { executableChainIds: new Set([1]) })))).toContain("disabled_chain");
    expect(checkWalletChain(null, 8453)).toBe(false);
    expect(checkWalletChain(10, 8453)).toBe(false);
    expect(checkWalletChain(8453, 8453)).toBe(true);
  });

  it("an authorization to another contract, or one the provider asks for beyond its listed contract", () => {
    const badSpender = RELAY_APPROVE_DATA.replace("4cd00e387622c35bddb9b4c962c136462338bc31", "000000000000000000000000000000000000beef");
    expect(reasonsOf(checkPrepared(relayUsdc({ steps: [step("approve", USDC_BASE, badSpender), step("deposit", DEPOSITORY, RELAY_ERC20_DATA)] }), ctxFor(USDC_REQ)))).toContain("approval");
    // an approval step on a native send makes no sense
    expect(reasonsOf(checkPrepared(relayNative({ steps: [step("approve", USDC_BASE, RELAY_APPROVE_DATA), step("deposit", DEPOSITORY, RELAY_NATIVE_DATA, "10000000000000000")] }), ctxFor(NATIVE_REQ)))).toContain("steps_shape");
  });

  it("the plan never carries the provider's approval, and its own is never unlimited", () => {
    const unlimited = RELAY_APPROVE_DATA.slice(0, -64) + "f".repeat(64);
    const result = checkPrepared(relayUsdc({ steps: [step("approve", USDC_BASE, unlimited), step("deposit", DEPOSITORY, RELAY_ERC20_DATA)] }), ctxFor(USDC_REQ));
    expect(result.ok && result.plan.approve?.amountRaw).toBe("10000000");
    expect(result.ok && result.plan.approve && parseApprove(buildApproveData(result.plan.approve.spender, BigInt(result.plan.approve.amountRaw)))?.amountRaw).toBe(10_000_000n);
  });

  it("native value above the announced fees or 20 dollars, or an unknown price", () => {
    const over = "20000000000000000"; // 0.01 ETH above the amount
    const lifiOver = (extra: Partial<PreparedBridge>) => relayNative({ steps: [step("deposit", DEPOSITORY, RELAY_NATIVE_DATA, over)], ...extra });
    const small = "12000000000000000"; // 0.002 ETH above the amount: 20 dollars at the 10 000 ceiling
    const lifiSmall = (extra: Partial<PreparedBridge>) => relayNative({ steps: [step("deposit", DEPOSITORY, RELAY_NATIVE_DATA, small)], ...extra });
    expect(reasonsOf(checkPrepared(lifiOver({}), ctxFor(NATIVE_REQ)))).toContain("value");
    expect(reasonsOf(checkPrepared(lifiSmall({ announcedNativeFeeRaw: "2000000000000000" }), ctxFor(NATIVE_REQ)))).not.toContain("value");
    // announced but above the cap at the independent ceiling: refused
    expect(reasonsOf(checkPrepared(lifiOver({ announcedNativeFeeRaw: "10000000000000000" }), ctxFor(NATIVE_REQ)))).toContain("value");
    // a price or decimals falsified by the provider change nothing: only WCORE's own table counts
    expect(reasonsOf(checkPrepared(lifiOver({ announcedNativeFeeRaw: "10000000000000000", nativePriceUsd: 1, nativeDecimals: 36 }), ctxFor(NATIVE_REQ)))).toContain("value");
    expect(reasonsOf(checkPrepared(lifiOver({ announcedNativeFeeRaw: "10000000000000000", nativePriceUsd: null }), ctxFor(NATIVE_REQ)))).toContain("value");
    // a departure chain WCORE has no coin entry for: no supplement at all
    const robinhood = { ...NATIVE_REQ, fromChainId: 4663 };
    expect(reasonsOf(checkPrepared(relayNative({ fromChainId: 4663, steps: [{ ...step("deposit", DEPOSITORY, RELAY_NATIVE_DATA, small), tx: { to: DIAMOND, data: RELAY_NATIVE_DATA, value: small, chainId: 4663 } }], announcedNativeFeeRaw: small }), ctxFor(robinhood, { executableChainIds: new Set([4663]), walletChainId: 4663 })))).toContain("price_unknown");
    // value lower than the amount of a native send
    expect(reasonsOf(checkPrepared(relayNative({ steps: [step("deposit", DEPOSITORY, RELAY_NATIVE_DATA, "9000000000000000")] }), ctxFor(NATIVE_REQ)))).toContain("amount");
    // Relay never accepts any supplement
    expect(reasonsOf(checkPrepared(relayNative({ steps: [step("deposit", DEPOSITORY, RELAY_NATIVE_DATA, over)], announcedNativeFeeRaw: "99999999999999999999" }), ctxFor(NATIVE_REQ)))).toContain("amount");
    // a token send carrying native value that nobody announced
    expect(reasonsOf(checkPrepared(relayUsdc({ steps: [step("deposit", DEPOSITORY, RELAY_ERC20_DATA, "1")] }), ctxFor(USDC_REQ)))).toEqual(expect.arrayContaining(["value"]));
  });

  it("Relay data for another depositor, token or amount", () => {
    const route = (data: string) => relayUsdc({ steps: [step("deposit", DEPOSITORY, data)] });
    expect(reasonsOf(checkPrepared(route(RELAY_ERC20_DATA.replace("dead000000000000000000000000833589", "beef000000000000000000000000833589")), ctxFor(USDC_REQ)))).toContain("calldata");
    expect(reasonsOf(checkPrepared(route(RELAY_ERC20_DATA.replace("833589fcd6edb6e08f4c7c32d4f71b54bda02913", "000000000000000000000000000000000000beef")), ctxFor(USDC_REQ)))).toContain("asset");
    expect(reasonsOf(checkPrepared(route(RELAY_ERC20_DATA.replace("0989680", "09896ff")), ctxFor(USDC_REQ)))).toContain("amount");
    // a native deposit function for a token send, and the reverse
    expect(reasonsOf(checkPrepared(relayUsdc({ steps: [step("deposit", DEPOSITORY, RELAY_NATIVE_DATA)] }), ctxFor(USDC_REQ)))).toContain("calldata");
    expect(reasonsOf(checkPrepared(relayNative({ steps: [step("deposit", DEPOSITORY, RELAY_ERC20_DATA, "10000000000000000")] }), ctxFor(NATIVE_REQ)))).toContain("calldata");
    // native deposit moving a different value than the amount
    expect(reasonsOf(checkPrepared(relayNative({ steps: [step("deposit", DEPOSITORY, RELAY_NATIVE_DATA, "10000000000000001")] }), ctxFor(NATIVE_REQ)))).toContain("amount");
  });

  it("one step too many, a signature step, a deposit address, two items", () => {
    const deposit = step("deposit", DEPOSITORY, RELAY_NATIVE_DATA, "10000000000000000");
    expect(reasonsOf(checkPrepared(relayNative({ steps: [step("approve", USDC_BASE, RELAY_APPROVE_DATA), step("x", USDC_BASE, RELAY_APPROVE_DATA), deposit] }), ctxFor(NATIVE_REQ)))).toContain("steps_shape");
    expect(reasonsOf(checkPrepared(relayNative({ steps: [{ ...deposit, kind: "signature", tx: null }] }), ctxFor(NATIVE_REQ)))).toContain("steps_shape");
    expect(reasonsOf(checkPrepared(relayNative({ steps: [{ ...deposit, depositAddress: true }] }), ctxFor(NATIVE_REQ)))).toContain("steps_shape");
    expect(reasonsOf(checkPrepared(relayNative({ steps: [{ ...deposit, items: 2 }] }), ctxFor(NATIVE_REQ)))).toContain("steps_shape");
    expect(reasonsOf(checkPrepared(relayNative({ steps: [] }), ctxFor(NATIVE_REQ)))).toContain("steps_shape");
  });

  it("a quote that is not for what the user chose, or for this wallet", () => {
    expect(reasonsOf(checkPrepared(relayNative({ toChainId: 137 }), ctxFor(NATIVE_REQ)))).toContain("request_mismatch");
    expect(reasonsOf(checkPrepared(relayNative({ amountRaw: "20000000000000000" }), ctxFor(NATIVE_REQ)))).toContain("request_mismatch");
    expect(reasonsOf(checkPrepared(relayNative({ fromToken: USDC_BASE }), ctxFor(NATIVE_REQ)))).toContain("request_mismatch");
    expect(reasonsOf(checkPrepared(relayNative({ recipient: evil }), ctxFor(NATIVE_REQ)))).toContain("recipient_mismatch");
    expect(reasonsOf(checkPrepared(relayNative({ user: evil }), ctxFor(NATIVE_REQ)))).toContain("wallet_mismatch");
    expect(reasonsOf(checkPrepared(relayNative(), ctxFor(NATIVE_REQ, { walletAddress: evil })))).toContain("wallet_mismatch");
    expect(reasonsOf(checkPrepared(relayNative(), ctxFor(NATIVE_REQ, { now: NOW + 61_000 })))).toContain("stale");
    // a quote stamped in the future is refused too (beyond a small clock skew)
    expect(reasonsOf(checkPrepared(relayNative(), ctxFor(NATIVE_REQ, { now: NOW - 5_001 })))).toContain("stale");
    expect(reasonsOf(checkPrepared(relayNative(), ctxFor(NATIVE_REQ, { now: NOW - 3_600_000 })))).toContain("stale");
    expect(reasonsOf(checkPrepared(relayNative(), ctxFor(NATIVE_REQ, { now: NOW - 4_000 })))).not.toContain("stale");
    expect(reasonsOf(checkPrepared(relayNative({ toAmountMinRaw: "0" }), ctxFor(NATIVE_REQ)))).toContain("minimum");
    expect(reasonsOf(checkPrepared(relayNative({ toAmountMinRaw: "9999999999999999999999" }), ctxFor(NATIVE_REQ)))).toContain("minimum");
  });

  describe("LI.FI is served as links only (review of 2026-12-06)", () => {
    const route = (data: string, extra: Partial<PreparedBridge> = {}) => lifiUsdc({ steps: [step("bridge", DIAMOND, data)], ...extra });
    const linkOnly = (prepared: PreparedBridge, request = USDC_REQ) => expect(checkPrepared(prepared, ctxFor(request))).toEqual({ ok: false, reasons: ["link_only"] });
    const setWord = (data: string, index: number, word: string) => data.slice(0, 10 + index * 64) + word + data.slice(10 + index * 64 + 64);
    const stranger = "abcdef0123456789abcdef0123456789abcdef01";
    it("the recorded calls are not signed, whatever they hold", () => {
      linkOnly(lifiUsdc());
      linkOnly(lifiNative(), NATIVE_REQ);
    });
    it("a raised minimum, another arrival token, other fee parameters: still no signature", () => {
      // minimum shown higher than anything the call can promise (the call does not carry it)
      linkOnly(route(LIFI_USDC_DATA, { toAmountRaw: "9990000", toAmountMinRaw: "9980000" }));
      // another contract with the same symbol and decimals as the arrival token
      linkOnly(lifiUsdc({ toToken: "0x000000000000000000000000000000000000bEEF" }), { ...USDC_REQ, toToken: "0x000000000000000000000000000000000000bEEF" });
      // fee recipient replaced by the token contract, a fee word raised to 2^64-1, a facet word replaced
      linkOnly(route(LIFI_USDC_DATA.replace("c06ebbefd94032b85424d51906e2a335efae264b", USDC_BASE.slice(2))));
      linkOnly(route(LIFI_USDC_DATA.replace(/0{60}61a8/, "0".repeat(48) + "ffffffffffffffff")));
      linkOnly(route(setWord(LIFI_USDC_DATA, 33, "0".repeat(48) + "ffffffffffffffff")));
      linkOnly(route(setWord(LIFI_USDC_DATA, 33 + 5, "0".repeat(24) + stranger)));
    });
    it("a transaction aimed at the LI.FI contract is never part of a plan", () => {
      for (const data of [LIFI_USDC_DATA, LIFI_USDC_DATA.slice(0, -64), LIFI_USDC_DATA + "00".repeat(32), "0xdeadbeef" + LIFI_USDC_DATA.slice(10)]) linkOnly(route(data));
    });
    it("no contract is pinned for LI.FI", () => {
      expect(pinnedContract("lifi", 8453)).toBeNull();
      expect(pinnedContract("relay", 8453)).toBe(DEPOSITORY);
    });
  });

  it("garbage data, truncated data, and an unknown provider", () => {
    for (const data of ["0x", "0x1234", "0xzz", "0x49290c1c", "0x49290c1c" + "00".repeat(33), RELAY_NATIVE_DATA.slice(0, 40), RELAY_NATIVE_DATA + "00".repeat(32)]) {
      expect(checkPrepared(relayNative({ steps: [step("deposit", DEPOSITORY, data, "10000000000000000")] }), ctxFor(NATIVE_REQ)).ok).toBe(false);
    }
    expect(checkPrepared(relayNative({ steps: [step("deposit", DEPOSITORY, "0xdeadbeef", "10000000000000000")] }), ctxFor(NATIVE_REQ)).ok).toBe(false);
    expect(checkPrepared({ ...relayNative(), provider: "other" as never }, ctxFor(NATIVE_REQ))).toEqual({ ok: false, reasons: ["provider_unknown"] });
    expect(checkPrepared({ ...relayNative(), steps: null as never }, ctxFor(NATIVE_REQ)).ok).toBe(false);
  });
});

describe("the order the deposit commits to (Relay)", () => {
  const check = (p: PreparedBridge) => checkPrepared(p, ctxFor(NATIVE_REQ));
  /** A hostile server keeps everything consistent: it tampers with the order AND puts the new hash in the deposit. */
  const tampered = (change: (o: RelayOrder["orderData"]) => void): PreparedBridge => {
    const p = relayNative();
    const order = structuredClone(p.relayOrder!);
    change(order.orderData);
    order.orderId = relayOrderId(order.orderData) ?? "0x" + "ee".repeat(32);
    return { ...p, relayOrder: order, steps: [step("deposit", DEPOSITORY, RELAY_NATIVE_DATA.slice(0, -64) + order.orderId.slice(2), "10000000000000000")] };
  };
  const refusedByOrder = (p: PreparedBridge) => expect(reasonsOf(check(p))).toContain("order");

  it("the honest order is accepted", () => {
    expect(check(relayNative()).ok).toBe(true);
    expect(checkPrepared(relayUsdc(), ctxFor(USDC_REQ)).ok).toBe(true);
  });

  it("an order that names another recipient, a higher or lower minimum, another token or chain is refused", () => {
    refusedByOrder(tampered((o) => { o.output.payments[0]!.recipient = "0x000000000000000000000000000000000000bEEF"; }));
    refusedByOrder(tampered((o) => { o.output.payments[0]!.minimumAmount = "1"; }));
    refusedByOrder(tampered((o) => { o.output.payments[0]!.minimumAmount = "9873720000000001"; }));
    refusedByOrder(tampered((o) => { o.output.payments[0]!.expectedAmount = "9972750000000001"; }));
    refusedByOrder(tampered((o) => { o.output.payments[0]!.currency = USDC_ARB; }));
    refusedByOrder(tampered((o) => { o.output.chainId = "optimism"; }));
    refusedByOrder(tampered((o) => { o.inputs[0]!.payment.amount = "10000000000000001"; }));
    refusedByOrder(tampered((o) => { o.inputs[0]!.payment.currency = USDC_BASE; }));
    refusedByOrder(tampered((o) => { o.inputs[0]!.payment.chainId = "ethereum"; }));
  });

  it("a call on the arrival chain, a fee line, a second payment or input, a refund elsewhere: refused", () => {
    refusedByOrder(tampered((o) => { o.output.calls = ["0x1234"]; }));
    refusedByOrder(tampered((o) => { o.fees = [{ recipientChainId: "base", recipient: "0x000000000000000000000000000000000000bEEF", currencyChainId: "base", currency: NATIVE, amount: "1" }]; }));
    refusedByOrder(tampered((o) => { o.output.payments.push({ ...o.output.payments[0]! }); }));
    refusedByOrder(tampered((o) => { o.inputs.push(structuredClone(o.inputs[0]!)); }));
    refusedByOrder(tampered((o) => { o.inputs[0]!.refunds[0]!.recipient = "0x000000000000000000000000000000000000bEEF"; }));
    refusedByOrder(tampered((o) => { o.inputs[0]!.refunds[0]!.chainId = "arbitrum"; }));
    refusedByOrder(tampered((o) => { o.inputs[0]!.refunds = []; }));
  });

  it("an expired order, a chain or an address WCORE cannot read: refused", () => {
    refusedByOrder(tampered((o) => { o.output.deadline = Math.floor(NOW / 1000) - 5; }));
    refusedByOrder(tampered((o) => { o.output.chainId = "solana"; }));
    refusedByOrder(tampered((o) => { o.output.payments[0]!.recipient = "bc1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqmql8k8"; }));
    refusedByOrder(tampered((o) => { o.salt = "not a number"; }));
  });

  it("the deposit must commit to this very order", () => {
    const p = relayNative();
    // the right order, a deposit id of another order
    refusedByOrder({ ...p, steps: [step("deposit", DEPOSITORY, RELAY_NATIVE_DATA.slice(0, -64) + "ab".repeat(32), "10000000000000000")] });
    // an order id that is not the hash of its data (the data is honest, the claimed id is not)
    refusedByOrder({ ...p, relayOrder: { ...p.relayOrder!, orderId: "0x" + "cd".repeat(32) } });
    // a deposit id equal to the tampered claim but not to the real hash of the order
    const other = tampered((o) => { o.output.payments[0]!.recipient = "0x000000000000000000000000000000000000bEEF"; });
    refusedByOrder({ ...other, relayOrder: { ...other.relayOrder!, orderId: p.relayOrder!.orderId } });
    // no order at all
    refusedByOrder({ ...p, relayOrder: null });
    refusedByOrder({ ...p, relayOrder: undefined });
    refusedByOrder({ ...p, relayOrder: { orderId: p.relayOrder!.orderId, orderData: null as never } });
  });

  it("the minimum shown is the minimum the order enforces", () => {
    // a server that shows a higher minimum than the order carries
    refusedByOrder({ ...relayNative(), toAmountMinRaw: "9900000000000000" });
  });
});

describe("relayOrderId follows the published SDK", () => {
  // Vectors computed with @relay-protocol/settlement-sdk 0.0.164 (getOrderId) on this very order.
  const order = (): RelayOrder["orderData"] => ({
    version: "v1",
    solverChainId: "base",
    solver: "0xf70da97812cb96acdf810712aa562db8dfa3dbef",
    salt: "0xfd839ebcf726a1569c120b0038f705432a151a7f586aefce852bb7b5428d057b",
    inputs: [{ payment: { chainId: "ethereum", currency: NATIVE, amount: "100000000000000000", weight: "1" }, refunds: [{ chainId: "ethereum", recipient: "0xf3d63166F0Ca56C3c1A3508FcE03Ff0Cf3Fb691e", currency: NATIVE, minimumAmount: "100000000000000000", deadline: 1788888266, extraData: "0x" }] }],
    output: { chainId: "base", payments: [{ recipient: "0xf3d63166F0Ca56C3c1A3508FcE03Ff0Cf3Fb691e", currency: NATIVE, minimumAmount: "97991321030687428", expectedAmount: "99991143908864722" }], calls: [], deadline: 1788888266, extraData: "0x000000000000000000000000b92fe925dc43a0ecde6c8b1a2709c170ec4fff4f" },
    fees: [],
  });
  it("same hashes as the SDK, for the order and for each single change", () => {
    expect(relayOrderId(order())).toBe("0x2151c5dfcdce70933505f620373ae773e6a296f38c40dc710c195b4c9b34865e");
    const change = (f: (o: RelayOrder["orderData"]) => void) => { const o = order(); f(o); return relayOrderId(o); };
    expect(change((o) => { o.output.payments[0]!.minimumAmount = "97991321030687429"; })).toBe("0x5db2c819d6745bd85ea5d51622902db0997602f5dec6869c910c03ff120accf0");
    expect(change((o) => { o.output.payments[0]!.recipient = "0x000000000000000000000000000000000000bEEF"; })).toBe("0x225703402f0c589cb827a24fd0bde2271575ac0623b89599b538bad16d88f7c6");
    expect(change((o) => { o.output.extraData = "0x"; })).toBe("0xb69c8a959ff41e3aa20419a3dac56580bddc13fe43df20592d11753887b25248");
    expect(change((o) => { o.output.calls = ["0x1234"]; })).toBe("0xda2cd4103147d05817df0bd7ebc4290c452d23a17ccaa13fd231f707d59628e4");
    expect(change((o) => { o.inputs[0]!.refunds.push({ ...o.inputs[0]!.refunds[0]!, chainId: "base" }); })).toBe("0xc6183945739218d15ce0198d821fd4bf61bd450179de55c92b99ffeb13cdb286");
    expect(change((o) => { o.fees = [{ recipientChainId: "base", recipient: "0x000000000000000000000000000000000000bEEF", currencyChainId: "ethereum", currency: NATIVE, amount: "1" }]; })).toBe("0x52a436cb1046fdce84b91187d5948e5c69007cfc215013994a5db2543dc06009");
  });
  it("a salt in decimal gives the same hash; unreadable input gives null, never a throw", () => {
    expect(change_salt()).toBe("0x2151c5dfcdce70933505f620373ae773e6a296f38c40dc710c195b4c9b34865e");
    for (const bad of [null, undefined, 1, "x", [], {}, { ...order(), inputs: "no" }, { ...order(), salt: "-1" }]) expect(relayOrderId(bad)).toBeNull();
  });
  function change_salt() {
    const o = order();
    o.salt = BigInt(o.salt).toString();
    return relayOrderId(o);
  }
});

describe("orders published by Relay's documentation", () => {
  // Real examples (docs.relay.link): the ids are the documentation's own, which Relay's SDK reproduces.
  const docs = (JSON.parse(readFileSync(new URL("./fixtures/relay-doc-orders.json", import.meta.url), "utf8")) as { orders: RelayOrder[] }).orders;
  const chainId = (slug: string) => Number(Object.entries(RELAY_PROTOCOL_CHAINS).find(([, v]) => v === slug)![0]);
  const wantFor = (o: RelayOrder, over: Partial<RelayOrderExpectation> = {}): RelayOrderExpectation => {
    const d = o.orderData;
    const pay = d.output.payments[0]!;
    return {
      fromChainId: chainId(d.inputs[0]!.payment.chainId),
      toChainId: chainId(d.output.chainId),
      fromToken: d.inputs[0]!.payment.currency,
      toToken: pay.currency,
      amountRaw: d.inputs[0]!.payment.amount,
      user: pay.recipient,
      toAmountMinRaw: pay.minimumAmount,
      toAmountRaw: pay.expectedAmount,
      depositId: o.orderId,
      now: (d.output.deadline - 600) * 1000,
      ...over,
    };
  };
  const tamper = (o: RelayOrder, change: (d: RelayOrder["orderData"]) => void): RelayOrder => {
    const orderData = structuredClone(o.orderData);
    change(orderData);
    return { orderId: relayOrderId(orderData) ?? "0x" + "ee".repeat(32), orderData };
  };

  it("the hash of each documented order is the documented id", () => {
    expect(docs.length).toBe(4);
    for (const o of docs) expect(relayOrderId(o.orderData)).toBe(o.orderId.toLowerCase());
  });

  it("the real orders pass (native and token routes), and the fill contract is the one they all carry", () => {
    for (const o of docs) {
      expect(checkRelayOrder(o, wantFor(o))).toBeNull();
      expect(o.orderData.output.extraData).toBe(RELAY_FILL_EXTRA_DATA);
    }
  });

  it("another fill contract, anywhere, is refused even when the hash is recomputed", () => {
    const evil = "0x000000000000000000000000000000000000000000000000000000000000beef";
    for (const o of docs) {
      expect(checkRelayOrder(tamper(o, (d) => { d.output.extraData = evil; }), wantFor(o, { depositId: tamper(o, (d) => { d.output.extraData = evil; }).orderId }))).toBe("output extraData");
      for (const i of [0, 1]) {
        const t = tamper(o, (d) => { d.inputs[0]!.refunds[i]!.extraData = evil; });
        expect(checkRelayOrder(t, wantFor(o, { depositId: t.orderId }))).toBe("refund extraData");
        const empty = tamper(o, (d) => { d.inputs[0]!.refunds[i]!.extraData = "0x"; });
        expect(checkRelayOrder(empty, wantFor(o, { depositId: empty.orderId }))).toBe("refund extraData");
      }
      const none = tamper(o, (d) => { d.output.extraData = "0x"; });
      expect(checkRelayOrder(none, wantFor(o, { depositId: none.orderId }))).toBe("output extraData");
    }
  });

  it("refund conditions that could cost the user are refused even when the hash is recomputed", () => {
    const o = docs[2]!; // USDC on Base to USDT on Arbitrum: refunds in two different currencies
    const refused = (change: (d: RelayOrder["orderData"]) => void, label: string) => {
      const t = tamper(o, change);
      expect(checkRelayOrder(t, wantFor(o, { depositId: t.orderId }))).toBe(label);
    };
    const junk = "0x000000000000000000000000000000000000bEEF";
    refused((d) => { d.inputs[0]!.refunds[0]!.currency = junk; }, "refund currency"); // another token back on the departure chain
    refused((d) => { d.inputs[0]!.refunds[1]!.currency = NATIVE; }, "refund currency"); // another token on the arrival chain
    refused((d) => { d.inputs[0]!.refunds[0]!.minimumAmount = "100000001"; }, "refund minimum"); // a floor above what was sent
    refused((d) => { d.inputs[0]!.refunds[1]!.minimumAmount = "99999999999999999999"; }, "refund minimum");
    // a floor equal to the whole deposit or to the whole estimated output, or merely positive, could block a partial refund
    refused((d) => { d.inputs[0]!.refunds[0]!.minimumAmount = "100000000"; }, "refund minimum");
    refused((d) => { d.inputs[0]!.refunds[1]!.minimumAmount = d.output.payments[0]!.expectedAmount; }, "refund minimum");
    refused((d) => { d.inputs[0]!.refunds[0]!.minimumAmount = "1"; }, "refund minimum");
    refused((d) => { d.inputs[0]!.refunds[1]!.minimumAmount = "1"; }, "refund minimum");
    refused((d) => { d.inputs[0]!.refunds[0]!.deadline = 0; }, "refund deadline"); // a null deadline
    refused((d) => { d.inputs[0]!.refunds[1]!.deadline = d.output.deadline - 1; }, "refund deadline"); // ends before the order
    refused((d) => { d.inputs[0]!.refunds[0]!.recipient = junk; }, "refund recipient");
    refused((d) => { d.inputs[0]!.refunds[1]!.chainId = "optimism"; }, "refund"); // a chain that is not part of the route (the arrival refund is then missing)
    refused((d) => { d.inputs[0]!.refunds.push({ ...d.inputs[0]!.refunds[0]! }); }, "refund"); // three refunds
    refused((d) => { d.inputs[0]!.refunds = [d.inputs[0]!.refunds[1]!]; }, "refund"); // none on the departure chain
    refused((d) => { d.inputs[0]!.refunds[1]!.chainId = "base"; }, "refund"); // the same chain twice
    // zero floors and deadlines equal to the order's are what Relay really sends: they pass
    expect(checkRelayOrder(o, wantFor(o))).toBeNull();
    expect(o.orderData.inputs[0]!.refunds.every((r) => r.minimumAmount === "0" && r.deadline === o.orderData.output.deadline)).toBe(true);
  });
});

describe("deadlines, versions and unreadable expectations (review of 2026-12-06)", () => {
  const docs = (JSON.parse(readFileSync(new URL("./fixtures/relay-doc-orders.json", import.meta.url), "utf8")) as { orders: RelayOrder[] }).orders;
  const o = docs[0]!; // native, Base to Optimism
  const d = o.orderData;
  const want = (over: Partial<RelayOrderExpectation> = {}): RelayOrderExpectation => ({
    fromChainId: 8453, toChainId: 10, fromToken: NATIVE, toToken: NATIVE, amountRaw: d.inputs[0]!.payment.amount, user: d.output.payments[0]!.recipient,
    toAmountMinRaw: d.output.payments[0]!.minimumAmount, toAmountRaw: d.output.payments[0]!.expectedAmount, depositId: o.orderId, now: (d.output.deadline - 600) * 1000, ...over,
  });
  const sealed = (change: (x: RelayOrder["orderData"]) => void) => {
    const orderData = structuredClone(d);
    change(orderData);
    const orderId = relayOrderId(orderData) ?? "0x" + "ee".repeat(32);
    return { order: { orderId, orderData }, over: { depositId: orderId } };
  };

  it("the order as Relay publishes it passes with a margin, and the constants are what the review asked for", () => {
    expect(checkRelayOrder(o, want())).toBeNull();
    expect(RELAY_FILL_EXTRA_DATA).toBe(RELAY_FILL_EXTRA_DATA.toLowerCase());
    expect(ORDER_MIN_REMAINING_SEC).toBeGreaterThanOrEqual(60);
    expect(ORDER_MAX_LIFETIME_SEC).toBe(86_400);
    expect(REFUND_MAX_EXTRA_SEC).toBe(7 * 86_400);
  });

  it("an order about to expire, or open until 2106, is refused", () => {
    expect(checkRelayOrder(o, want({ now: (d.output.deadline - 1) * 1000 }))).toBe("refund deadline"); // 1 s left: the refunds end with it
    expect(checkRelayOrder(o, want({ now: (d.output.deadline - ORDER_MIN_REMAINING_SEC + 1) * 1000 }))).toBe("refund deadline");
    expect(checkRelayOrder(o, want({ now: (d.output.deadline - ORDER_MIN_REMAINING_SEC) * 1000 }))).toBeNull();
    const far = sealed((x) => { x.output.deadline = 4_294_967_295; for (const r of x.inputs[0]!.refunds) r.deadline = 4_294_967_295; });
    expect(checkRelayOrder(far.order, want(far.over))).toBe("deadline too far");
    const dayAndMore = sealed((x) => { x.output.deadline += ORDER_MAX_LIFETIME_SEC; for (const r of x.inputs[0]!.refunds) r.deadline = x.output.deadline; });
    expect(checkRelayOrder(dayAndMore.order, want(dayAndMore.over))).toBe("deadline too far");
    const expired = sealed((x) => { x.output.deadline = 1; for (const r of x.inputs[0]!.refunds) r.deadline = 1; });
    expect(checkRelayOrder(expired.order, want(expired.over))).toBe("refund deadline");
  });

  it("a refund that stays open for weeks after the order, or ends before it, is refused", () => {
    const long = sealed((x) => { x.inputs[0]!.refunds[1]!.deadline = x.output.deadline + REFUND_MAX_EXTRA_SEC + 1; });
    expect(checkRelayOrder(long.order, want(long.over))).toBe("refund deadline");
    const okLater = sealed((x) => { x.inputs[0]!.refunds[1]!.deadline = x.output.deadline + 3600; });
    expect(checkRelayOrder(okLater.order, want(okLater.over))).toBeNull();
    const early = sealed((x) => { x.inputs[0]!.refunds[0]!.deadline = x.output.deadline - 1; });
    expect(checkRelayOrder(early.order, want(early.over))).toBe("refund deadline");
  });

  it("another order version or input weight, or a salt of 2^256 or more, is not understood", () => {
    const v2 = sealed((x) => { x.version = "v2"; });
    expect(checkRelayOrder(v2.order, want(v2.over))).toBe("order version");
    const heavy = sealed((x) => { x.inputs[0]!.payment.weight = "2"; });
    expect(checkRelayOrder(heavy.order, want(heavy.over))).toBe("input weight");
    const zero = sealed((x) => { x.inputs[0]!.payment.weight = "0"; });
    expect(checkRelayOrder(zero.order, want(zero.over))).toBe("input weight");
    const salt = structuredClone(d);
    salt.salt = (1n << 256n).toString();
    expect(relayOrderId(salt)).toBeNull();
    salt.salt = ((1n << 256n) - 1n).toString();
    expect(relayOrderId(salt)).not.toBeNull();
  });

  it("an unreadable expectation is a refusal, never an exception", () => {
    for (const over of [{ amountRaw: "" }, { amountRaw: "0" }, { amountRaw: "-1" }, { amountRaw: "1.5" }, { amountRaw: "abc" }, { toAmountMinRaw: "" }, { toAmountMinRaw: "0x10" }, { toAmountRaw: "nope" }, { depositId: "0x12" }, { depositId: "" }, { now: Number.NaN }]) {
      expect(() => checkRelayOrder(o, want(over as Partial<RelayOrderExpectation>))).not.toThrow();
      expect(checkRelayOrder(o, want(over as Partial<RelayOrderExpectation>))).not.toBeNull();
    }
    expect(checkRelayOrder(o, want({ amountRaw: undefined as never }))).not.toBeNull();
    expect(checkRelayOrder({ orderId: o.orderId, orderData: { ...d, inputs: [{ payment: null as never, refunds: [] }] } }, want())).not.toBeNull();
  });
});

describe("solver, settlement chains, expectations and the link to the signed deposit (review of 2026-12-06, second)", () => {
  const docs = (JSON.parse(readFileSync(new URL("./fixtures/relay-doc-orders.json", import.meta.url), "utf8")) as { orders: RelayOrder[] }).orders;
  const o = docs[0]!;
  const d = o.orderData;
  const want = (over: Partial<RelayOrderExpectation> = {}): RelayOrderExpectation => ({
    fromChainId: 8453, toChainId: 10, fromToken: NATIVE, toToken: NATIVE, amountRaw: d.inputs[0]!.payment.amount, user: d.output.payments[0]!.recipient,
    toAmountMinRaw: d.output.payments[0]!.minimumAmount, toAmountRaw: d.output.payments[0]!.expectedAmount, depositId: o.orderId, now: (d.output.deadline - 600) * 1000, ...over,
  });
  const sealed = (change: (x: RelayOrder["orderData"]) => void) => {
    const orderData = structuredClone(d);
    change(orderData);
    const orderId = relayOrderId(orderData) ?? "0x" + "ee".repeat(32);
    return { order: { orderId, orderData }, over: { depositId: orderId } };
  };

  it("the solver is the one Relay documents, on the chain it documents", () => {
    for (const x of docs) expect([x.orderData.solver, x.orderData.solverChainId]).toEqual([RELAY_SOLVER, "base"]);
    for (const solver of [NATIVE, "0x000000000000000000000000000000000000bEEF", USER]) {
      const t = sealed((x) => { x.solver = solver; });
      expect(checkRelayOrder(t.order, want(t.over))).toBe("solver");
    }
    for (const chain of ["ethereum", "optimism", "arbitrum"]) {
      const t = sealed((x) => { x.solverChainId = chain; });
      expect(checkRelayOrder(t.order, want(t.over))).toBe("solver");
    }
  });

  it("a chain whose settlement contract is not established is not served (linea, mantle, cronos, metis, worldchain)", () => {
    for (const [slug, id] of [["linea", 59144], ["mantle", 5000], ["cronos", 25], ["metis", 1088], ["worldchain", 480]] as const) {
      expect(RELAY_PROTOCOL_CHAINS[id]).toBe(slug);
      const dep = sealed((x) => {
        x.inputs[0]!.payment.chainId = slug;
        x.inputs[0]!.refunds[0]!.chainId = slug;
      });
      expect(checkRelayOrder(dep.order, want({ ...dep.over, fromChainId: id }))).toBe("chain");
      const arr = sealed((x) => {
        x.output.chainId = slug;
        x.inputs[0]!.refunds[1]!.chainId = slug;
      });
      expect(checkRelayOrder(arr.order, want({ ...arr.over, toChainId: id }))).toBe("chain");
    }
  });

  it("expectations that make no sense are refused: zero wallet, no clock, bad token address", () => {
    expect(checkRelayOrder(o, want())).toBeNull();
    for (const over of [{ user: NATIVE }, { user: "0x1234" }, { now: 0 }, { now: -5 }, { fromToken: "ETH" }, { toToken: "" }]) {
      expect(checkRelayOrder(o, want(over as Partial<RelayOrderExpectation>))).toBe("expectation");
    }
  });

  it("the transaction that is signed is the one the order commits to: contract, value, depositor, token, amount and id", () => {
    const honest = relayUsdc();
    expect(checkPrepared(honest, ctxFor(USDC_REQ)).ok).toBe(true);
    const dep = honest.steps[1]!;
    const withData = (data: string, over: Partial<PreparedStep["tx"] & object> = {}) => ({ ...honest, steps: [honest.steps[0]!, { ...dep, tx: { ...dep.tx!, data, ...over } }] });
    const data = dep.tx!.data;
    const idOf = (id: string) => data.slice(0, -64) + id;
    const mutations: Array<[string, PreparedBridge, string]> = [
      ["another contract", withData(data, { to: "0x000000000000000000000000000000000000bEEF" }), "contract_not_listed"],
      ["native value on a token deposit", withData(data, { value: "1" }), "value"],
      ["another depositor", withData(data.replace("dead000000000000000000000000833589", "beef000000000000000000000000833589")), "calldata"],
      ["another token", withData(data.replace("833589fcd6edb6e08f4c7c32d4f71b54bda02913", "000000000000000000000000000000000000beef")), "asset"],
      ["another amount", withData(data.replace("0989680", "09896ff")), "amount"],
      ["another order id", withData(idOf("ab".repeat(32))), "order"],
      ["no order id (zero)", withData(idOf("00".repeat(32))), "order"],
    ];
    for (const [label, prepared, reason] of mutations) expect(reasonsOf(checkPrepared(prepared, ctxFor(USDC_REQ))), label).toContain(reason);
    // the same for a native send: value must be the amount
    const n = relayNative();
    const nd = n.steps[0]!;
    for (const value of ["0", "9999999999999999", "10000000000000001"]) {
      expect(reasonsOf(checkPrepared({ ...n, steps: [{ ...nd, tx: { ...nd.tx!, value } }] }, ctxFor(NATIVE_REQ))), value).not.toEqual([]);
    }
  });
});

describe("solver case, minimum output and the arrival refund (review of 2026-12-06, third)", () => {
  const docs = (JSON.parse(readFileSync(new URL("./fixtures/relay-doc-orders.json", import.meta.url), "utf8")) as { orders: RelayOrder[] }).orders;
  const o = docs[0]!;
  const d = o.orderData;
  const want = (over: Partial<RelayOrderExpectation> = {}): RelayOrderExpectation => ({
    fromChainId: 8453, toChainId: 10, fromToken: NATIVE, toToken: NATIVE, amountRaw: d.inputs[0]!.payment.amount, user: d.output.payments[0]!.recipient,
    toAmountMinRaw: d.output.payments[0]!.minimumAmount, toAmountRaw: d.output.payments[0]!.expectedAmount, depositId: o.orderId, now: (d.output.deadline - 600) * 1000, ...over,
  });
  const sealed = (change: (x: RelayOrder["orderData"]) => void) => {
    const orderData = structuredClone(d);
    change(orderData);
    const orderId = relayOrderId(orderData) ?? "0x" + "ee".repeat(32);
    return { order: { orderId, orderData }, orderId };
  };

  it("the real solver constant is accepted whatever the case in the order, and is itself lowercase", () => {
    expect(RELAY_SOLVER).toBe(RELAY_SOLVER.toLowerCase());
    for (const solver of [RELAY_SOLVER, RELAY_SOLVER.toUpperCase().replace("0X", "0x"), "0xf70dA97812cB96acDF810712Aa562db8dfA3dbEF"]) {
      const t = sealed((x) => { x.solver = solver; });
      expect(checkRelayOrder(t.order, want({ depositId: t.orderId }))).toBeNull();
    }
  });

  it("a minimum of 1 wei, or far below the estimate, is refused even when the quote and the order agree on it", () => {
    const low = (min: string) => {
      const t = sealed((x) => { x.output.payments[0]!.minimumAmount = min; });
      return checkRelayOrder(t.order, want({ depositId: t.orderId, toAmountMinRaw: min }));
    };
    expect(low("1")).toBe("output minimum");
    expect(low("0")).toBe("output minimum");
    const estimate = BigInt(d.output.payments[0]!.expectedAmount);
    const edge = (estimate * BigInt(MIN_OUTPUT_PERCENT) + 99n) / 100n; // smallest minimum that reaches the share
    expect(low((edge - 1n).toString())).toBe("output minimum");
    expect(low(edge.toString())).toBeNull();
    // what Relay really sends (about 98 %) passes
    expect(checkRelayOrder(o, want())).toBeNull();
  });

  it("an order with no refund on the arrival chain is refused", () => {
    const noArrival = sealed((x) => { x.inputs[0]!.refunds = [x.inputs[0]!.refunds[0]!]; });
    expect(checkRelayOrder(noArrival.order, want({ depositId: noArrival.orderId }))).toBe("refund");
    // and every published order has both
    for (const x of docs) expect(x.orderData.inputs[0]!.refunds.length).toBe(2);
  });
});

describe("the settlement contract is identified, not just present", () => {
  it("is the one the orders name, with a pinned bytecode hash and only chains that carry it", () => {
    expect(RELAY_FILL_CONTRACT).toBe("0x" + RELAY_FILL_EXTRA_DATA.slice(-40));
    expect(RELAY_FILL_CODE_SHA256).toMatch(/^[0-9a-f]{64}$/);
    expect(RELAY_FILL_CHAINS.length).toBe(44);
    const known = new Set(Object.values(RELAY_PROTOCOL_CHAINS));
    for (const c of RELAY_FILL_CHAINS) expect(known.has(c)).toBe(true);
    for (const c of ["cronos", "metis", "mantle", "linea", "worldchain"]) expect(RELAY_FILL_CHAINS).not.toContain(c);
  });
});

describe("an independent floor for the minimum, and the leftovers of the 9th review", () => {
  const amount = 10_000_000_000_000_000n;
  it("a minimum of 1 wei with an order that agrees on it is refused for the same native coin", () => {
    const r = checkPrepared(relayNative({ toAmountMinRaw: "1", toAmountRaw: "1" }), ctxFor(NATIVE_REQ));
    expect(r.ok).toBe(false);
    expect(reasonsOf(r)).toContain("minimum_floor");
  });
  it("the floor is ${SAME_ASSET_MIN_PERCENT} percent of the amount sent: just under is refused, the edge is signed", () => {
    const edge = (amount * SAME_ASSET_MIN_PERCENT) / 100n;
    expect(reasonsOf(checkPrepared(relayNative({ toAmountMinRaw: String(edge - 1n), toAmountRaw: String(edge + 1000n) }), ctxFor(NATIVE_REQ)))).toContain("minimum_floor");
    const ok = checkPrepared(relayNative({ toAmountMinRaw: String(edge), toAmountRaw: String(amount) }), ctxFor(NATIVE_REQ));
    expect(ok).toMatchObject({ ok: true, plan: { minVerified: true } });
  });
  it("another asset or a token cannot be bounded: the plan says so, and the caller needs a confirmation", () => {
    expect(sameNativeAsset(NATIVE_REQ)).toBe(true);
    expect(sameNativeAsset(USDC_REQ)).toBe(false);
    expect(sameNativeAsset({ ...NATIVE_REQ, toChainId: 137 })).toBe(false);
    expect(sameNativeAsset({ ...NATIVE_REQ, toChainId: 999999 })).toBe(false);
    expect(checkPrepared(relayUsdc(), ctxFor(USDC_REQ))).toMatchObject({ ok: true, plan: { minVerified: false } });
  });
  it("a missing, NaN or infinite timestamp is stale, and a zero amount is refused", () => {
    for (const preparedAt of [Number.NaN, Number.POSITIVE_INFINITY, undefined as unknown as number]) {
      expect(reasonsOf(checkPrepared(relayNative({ preparedAt }), ctxFor(NATIVE_REQ)))).toContain("stale");
    }
    expect(reasonsOf(checkPrepared(relayNative({ amountRaw: "0" }), ctxFor({ ...NATIVE_REQ, amountRaw: "0" })))).toContain("amount");
  });
  it("a chain whose settlement contract is not verified is not served, even when its deposit contract is listed", () => {
    for (const toChainId of [59144, 25, 1088]) {
      expect(reasonsOf(checkPrepared(relayNative({ toChainId }), ctxFor({ ...NATIVE_REQ, toChainId })))).toContain("chain_not_served");
    }
  });
});
