import { describe, expect, it } from "vitest";

import { LIFI_DIAMONDS, RELAY_DEPOSITORIES } from "./bridge-contracts";
import {
  buildAllowanceData,
  buildApproveData,
  checkPrepared,
  checkWalletChain,
  parseApprove,
  parseLifiBridgeData,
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
const RELAY_NATIVE_DATA = "0x49290c1c000000000000000000000000000000000000000000000000000000000000dead3510d0e6ff1a735c61d17a13982817abfc8b45e4036f6c7302c6b19a9be53f67";
const RELAY_APPROVE_DATA = "0x095ea7b30000000000000000000000004cd00e387622c35bddb9b4c962c136462338bc310000000000000000000000000000000000000000000000000000000000989680";
const RELAY_ERC20_DATA =
  "0xe8017952000000000000000000000000000000000000000000000000000000000000dead000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda029130000000000000000000000000000000000000000000000000000000000989680a6697922e6b0855594fa40f147866248bbce8b7fd16a703bfec9f3297053e250";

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
const relayNative = (over: Partial<PreparedBridge> = {}) =>
  base(NATIVE_REQ, { provider: "relay", tool: "relay", includedSteps: null, includedFeesRaw: "0", steps: [step("deposit", DEPOSITORY, RELAY_NATIVE_DATA, "10000000000000000")], ...over });
const relayUsdc = (over: Partial<PreparedBridge> = {}) =>
  base(USDC_REQ, {
    provider: "relay",
    tool: "relay",
    includedSteps: null,
    includedFeesRaw: "0",
    toAmountRaw: "9990000",
    toAmountMinRaw: "9800000",
    steps: [step("approve", USDC_BASE, RELAY_APPROVE_DATA), step("deposit", DEPOSITORY, RELAY_ERC20_DATA)],
    ...over,
  });
const lifiUsdcLike = (over: Partial<PreparedBridge> = {}) => {
  // A token route needs token calldata: the native recording with the sending asset and the amount words swapped (same layout).
  const data = LIFI_ETH_DATA;
  return base(USDC_REQ, {
    includedFeesRaw: "25000",
    approvalAddress: DIAMOND,
    steps: [step("bridge", DIAMOND, setWord(setWord(data, 7, USDC_BASE.slice(2).padStart(64, "0")), 9, (9_975_000n).toString(16).padStart(64, "0")))],
    ...over,
  });
};

/** Replace word `index` (counted after the 4-byte selector) of a calldata string. */
function setWord(data: string, index: number, word: string): string {
  const at = 10 + index * 64;
  return data.slice(0, at) + word + data.slice(at + 64);
}
const addrWord = (address: string) => address.slice(2).toLowerCase().padStart(64, "0");
const uintWord = (value: bigint) => value.toString(16).padStart(64, "0");
// word index of the BridgeData fields in the recorded calldata (tuple starts at word 3)
const W = { sending: 7, receiver: 8, min: 9, dest: 10, swaps: 11, destCall: 12 };

const reasonsOf = (result: ReturnType<typeof checkPrepared>) => (result.ok ? [] : result.reasons);

describe("recorded calldata decodes as expected", () => {
  it("reads the LI.FI BridgeData of a real route", () => {
    expect(parseLifiBridgeData(LIFI_ETH_DATA)).toEqual({
      sendingAssetId: NATIVE,
      receiver: USER.toLowerCase(),
      minAmount: 9975000000000000n,
      destinationChainId: 42161n,
      hasSourceSwaps: true,
      hasDestinationCall: false,
    });
  });
  it("reads approve calldata and builds its own", () => {
    expect(parseApprove(RELAY_APPROVE_DATA)).toEqual({ spender: DEPOSITORY, amountRaw: 10_000_000n });
    expect(buildApproveData(DEPOSITORY, 10_000_000n)).toBe(RELAY_APPROVE_DATA);
    expect(buildAllowanceData(USER, DEPOSITORY)).toBe(`0xdd62ed3e${"0".repeat(60)}dead${"0".repeat(24)}4cd00e387622c35bddb9b4c962c136462338bc31`);
  });
});

describe("checkPrepared accepts the real shapes", () => {
  it("LI.FI native route", () => {
    const result = checkPrepared(lifiNative(), ctxFor(NATIVE_REQ));
    expect(result).toMatchObject({ ok: true, plan: { approve: null, minLowered: false, nativeSupplementRaw: "0" } });
  });
  it("LI.FI token route: WCORE builds the exact approval itself", () => {
    const result = checkPrepared(lifiUsdcLike(), ctxFor(USDC_REQ));
    expect(result).toMatchObject({ ok: true, plan: { approve: { token: USDC_BASE, spender: DIAMOND, amountRaw: "10000000" } } });
  });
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
    expect(reasonsOf(checkPrepared(lifiNative({ steps: [step("bridge", evil, LIFI_ETH_DATA, "10000000000000000")] }), ctxFor(NATIVE_REQ)))).toContain("contract_not_listed");
    expect(reasonsOf(checkPrepared(relayNative({ steps: [step("deposit", evil, RELAY_NATIVE_DATA, "10000000000000000")] }), ctxFor(NATIVE_REQ)))).toContain("contract_not_listed");
    // a listed contract of another chain or another provider is no better
    expect(reasonsOf(checkPrepared(lifiNative({ steps: [step("bridge", DEPOSITORY, LIFI_ETH_DATA, "10000000000000000")] }), ctxFor(NATIVE_REQ)))).toContain("contract_not_listed");
  });

  it("wrong chain, in the transaction or in the wallet", () => {
    const wrongTx = lifiNative({ steps: [{ ...step("bridge", DIAMOND, LIFI_ETH_DATA, "10000000000000000"), tx: { to: DIAMOND, data: LIFI_ETH_DATA, value: "10000000000000000", chainId: 1 } }] });
    expect(reasonsOf(checkPrepared(wrongTx, ctxFor(NATIVE_REQ)))).toContain("tx_chain");
    expect(reasonsOf(checkPrepared(lifiNative(), ctxFor(NATIVE_REQ, { walletChainId: 1 })))).toContain("wallet_chain");
    expect(reasonsOf(checkPrepared(lifiNative(), ctxFor(NATIVE_REQ, { executableChainIds: new Set([1]) })))).toContain("disabled_chain");
    expect(checkWalletChain(null, 8453)).toBe(false);
    expect(checkWalletChain(10, 8453)).toBe(false);
    expect(checkWalletChain(8453, 8453)).toBe(true);
  });

  it("an authorization to another contract, or one the provider asks for beyond its listed contract", () => {
    const badSpender = RELAY_APPROVE_DATA.replace("4cd00e387622c35bddb9b4c962c136462338bc31", "000000000000000000000000000000000000beef");
    expect(reasonsOf(checkPrepared(relayUsdc({ steps: [step("approve", USDC_BASE, badSpender), step("deposit", DEPOSITORY, RELAY_ERC20_DATA)] }), ctxFor(USDC_REQ)))).toContain("approval");
    expect(reasonsOf(checkPrepared(lifiUsdcLike({ approvalAddress: evil }), ctxFor(USDC_REQ)))).toContain("approval");
    expect(reasonsOf(checkPrepared(lifiUsdcLike({ approvalAddress: null }), ctxFor(USDC_REQ)))).toContain("approval");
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
    const lifiOver = (extra: Partial<PreparedBridge>) => lifiNative({ steps: [step("bridge", DIAMOND, LIFI_ETH_DATA, over)], ...extra });
    expect(reasonsOf(checkPrepared(lifiOver({}), ctxFor(NATIVE_REQ)))).toContain("value");
    expect(reasonsOf(checkPrepared(lifiOver({ announcedNativeFeeRaw: "10000000000000000" }), ctxFor(NATIVE_REQ)))).toEqual([]);
    // 0.01 ETH at 1400 = 14 dollars: fine. At 3000 = 30 dollars: refused although announced.
    expect(reasonsOf(checkPrepared(lifiOver({ announcedNativeFeeRaw: "10000000000000000", nativePriceUsd: 3000 }), ctxFor(NATIVE_REQ)))).toContain("value");
    expect(reasonsOf(checkPrepared(lifiOver({ announcedNativeFeeRaw: "10000000000000000", nativePriceUsd: null }), ctxFor(NATIVE_REQ)))).toContain("price_unknown");
    // value lower than the amount of a native send
    expect(reasonsOf(checkPrepared(lifiNative({ steps: [step("bridge", DIAMOND, LIFI_ETH_DATA, "9000000000000000")] }), ctxFor(NATIVE_REQ)))).toContain("amount");
    // Relay never accepts any supplement
    expect(reasonsOf(checkPrepared(relayNative({ steps: [step("deposit", DEPOSITORY, RELAY_NATIVE_DATA, over)], announcedNativeFeeRaw: "99999999999999999999" }), ctxFor(NATIVE_REQ)))).toContain("amount");
    // a token send carrying native value that nobody announced
    expect(reasonsOf(checkPrepared(relayUsdc({ steps: [step("deposit", DEPOSITORY, RELAY_ERC20_DATA, "1")] }), ctxFor(USDC_REQ)))).toEqual(expect.arrayContaining(["value"]));
  });

  it("LI.FI data that goes to another receiver, chain or asset, or calls on arrival", () => {
    const route = (data: string) => lifiNative({ steps: [step("bridge", DIAMOND, data, "10000000000000000")] });
    expect(reasonsOf(checkPrepared(route(setWord(LIFI_ETH_DATA, W.receiver, addrWord(evil))), ctxFor(NATIVE_REQ)))).toContain("receiver");
    expect(reasonsOf(checkPrepared(route(setWord(LIFI_ETH_DATA, W.dest, uintWord(137n))), ctxFor(NATIVE_REQ)))).toContain("destination_chain");
    expect(reasonsOf(checkPrepared(route(setWord(LIFI_ETH_DATA, W.sending, addrWord(USDC_BASE))), ctxFor(NATIVE_REQ)))).toContain("asset");
    expect(reasonsOf(checkPrepared(route(setWord(LIFI_ETH_DATA, W.destCall, uintWord(1n))), ctxFor(NATIVE_REQ)))).toContain("destination_call");
  });

  it("LI.FI data that sends less than the amount minus the announced fees", () => {
    const route = (data: string) => lifiNative({ steps: [step("bridge", DIAMOND, data, "10000000000000000")] });
    expect(reasonsOf(checkPrepared(route(setWord(LIFI_ETH_DATA, W.min, uintWord(9_000_000_000_000_000n))), ctxFor(NATIVE_REQ)))).toEqual(expect.arrayContaining(["amount", "fees"]));
    expect(reasonsOf(checkPrepared(route(setWord(LIFI_ETH_DATA, W.min, uintWord(10_000_000_000_000_001n))), ctxFor(NATIVE_REQ)))).toContain("amount");
    // announced fees cannot be used to hide a large cut either
    expect(reasonsOf(checkPrepared(lifiNative({ includedFeesRaw: "1000000000000000", steps: [step("bridge", DIAMOND, setWord(LIFI_ETH_DATA, W.min, uintWord(9_000_000_000_000_000n)), "10000000000000000")] }), ctxFor(NATIVE_REQ)))).toContain("fees");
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
    // LI.FI: a source swap, a second bridge, an unknown protocol step, or no included steps at all
    for (const includedSteps of [
      [{ type: "swap", tool: "uniswap" }, { type: "cross", tool: "layerswap" }],
      [{ type: "cross", tool: "a" }, { type: "cross", tool: "b" }],
      [{ type: "protocol", tool: "somethingElse" }, { type: "cross", tool: "layerswap" }],
      [{ type: "protocol", tool: "feeCollection" }],
      null,
    ]) {
      expect(reasonsOf(checkPrepared(lifiNative({ includedSteps }), ctxFor(NATIVE_REQ)))).toContain("steps_shape");
    }
    // LI.FI with two transactions
    expect(reasonsOf(checkPrepared(lifiNative({ steps: [step("approve", USDC_BASE, RELAY_APPROVE_DATA), step("bridge", DIAMOND, LIFI_ETH_DATA, "10000000000000000")] }), ctxFor(NATIVE_REQ)))).toContain("steps_shape");
  });

  it("a quote that is not for what the user chose, or for this wallet", () => {
    expect(reasonsOf(checkPrepared(lifiNative({ toChainId: 137 }), ctxFor(NATIVE_REQ)))).toContain("request_mismatch");
    expect(reasonsOf(checkPrepared(lifiNative({ amountRaw: "20000000000000000" }), ctxFor(NATIVE_REQ)))).toContain("request_mismatch");
    expect(reasonsOf(checkPrepared(lifiNative({ fromToken: USDC_BASE }), ctxFor(NATIVE_REQ)))).toContain("request_mismatch");
    expect(reasonsOf(checkPrepared(lifiNative({ recipient: evil }), ctxFor(NATIVE_REQ)))).toContain("recipient_mismatch");
    expect(reasonsOf(checkPrepared(lifiNative({ user: evil }), ctxFor(NATIVE_REQ)))).toContain("wallet_mismatch");
    expect(reasonsOf(checkPrepared(lifiNative(), ctxFor(NATIVE_REQ, { walletAddress: evil })))).toContain("wallet_mismatch");
    expect(reasonsOf(checkPrepared(lifiNative(), ctxFor(NATIVE_REQ, { now: NOW + 61_000 })))).toContain("stale");
    expect(reasonsOf(checkPrepared(lifiNative({ toAmountMinRaw: "0" }), ctxFor(NATIVE_REQ)))).toContain("minimum");
    expect(reasonsOf(checkPrepared(lifiNative({ toAmountMinRaw: "9999999999999999999999" }), ctxFor(NATIVE_REQ)))).toContain("minimum");
  });

  it("garbage data, truncated data, and an unknown provider", () => {
    for (const data of ["0x", "0x1234", "0xzz", "0x4c279d6b", "0x4c279d6b" + "00".repeat(33), LIFI_ETH_DATA.slice(0, 400), setWord(LIFI_ETH_DATA, 0, uintWord(7n)), setWord(LIFI_ETH_DATA, 0, uintWord(2n ** 200n))]) {
      expect(checkPrepared(lifiNative({ steps: [step("bridge", DIAMOND, data, "10000000000000000")] }), ctxFor(NATIVE_REQ)).ok).toBe(false);
    }
    expect(checkPrepared(relayNative({ steps: [step("deposit", DEPOSITORY, "0xdeadbeef", "10000000000000000")] }), ctxFor(NATIVE_REQ)).ok).toBe(false);
    expect(checkPrepared({ ...lifiNative(), provider: "other" as never }, ctxFor(NATIVE_REQ))).toEqual({ ok: false, reasons: ["provider_unknown"] });
    expect(checkPrepared({ ...lifiNative(), steps: null as never }, ctxFor(NATIVE_REQ)).ok).toBe(false);
  });
});
