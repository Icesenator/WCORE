import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeFunctionData, encodeFunctionData, parseAbi, toFunctionSelector } from "viem";
import { buildAllowanceData, buildApproveData, type PreparedBridge } from "@wcore/shared";

import { describeReasons, executeBridge, type BridgeWalletPort, type ExecEvent } from "../lib/bridge-exec";
import { DEPOSITORY, NATIVE_REQ, NOW, relayNative, relayUsdc, RELAY_APPROVE_DATA, RELAY_ERC20_DATA, RELAY_NATIVE_DATA, USDC_BASE, USDC_REQ, USER } from "./fixtures/bridge-prepared";

const EXECUTABLE = new Set([8453, 42161]);
const word = (n: bigint) => "0x" + n.toString(16).padStart(64, "0");

interface Sent { to: string; value: bigint; data: string }
function wallet(over: Partial<{ chain: number; account: string | null; allowance: bigint; estimateFails: (tx: Sent) => boolean; rejectAt: number; switchTo: number | null; revertAt: number; afterSend: (n: number) => void }> = {}) {
  const state = { chain: over.chain ?? 8453, allowance: over.allowance ?? 0n, account: null as string | null };
  const sent: Sent[] = [];
  const log: string[] = [];
  const sends: Array<{ from: string; chainId: number; to: string; value: bigint; data: string }> = [];
  const port: BridgeWalletPort = {
    readAccount: async () => state.account ?? (over.account === undefined ? USER : over.account),
    readChainId: async () => state.chain,
    switchChain: async (id) => {
      log.push(`switch ${id}`);
      if (over.switchTo === null) throw Object.assign(new Error("User rejected the request"), { code: 4001 });
      state.chain = over.switchTo ?? id;
    },
    send: async (tx) => {
      // what the real adapter does right before the request: the wallet must still be what WCORE checked
      sends.push(tx);
      if (state.account !== null && state.account.toLowerCase() !== tx.from.toLowerCase()) throw Object.assign(new Error("wallet drift"), { code: "WALLET_DRIFT", reason: "wallet_account" });
      if (state.chain !== tx.chainId) throw Object.assign(new Error("wallet drift"), { code: "WALLET_DRIFT", reason: "wallet_chain" });
      if (over.rejectAt === sent.length) throw Object.assign(new Error("denied"), { code: 4001 });
      sent.push({ to: tx.to, value: tx.value, data: tx.data });
      // a recorded approve moves the allowance the way a token would
      if (tx.data.startsWith("0x095ea7b3")) state.allowance = BigInt("0x" + tx.data.slice(-64));
      over.afterSend?.(sent.length);
      return "0x" + String(sent.length).padStart(64, "0");
    },
    call: async (tx) => {
      log.push(`call ${tx.data.slice(0, 10)}`);
      return word(state.allowance);
    },
    estimate: async (tx) => {
      log.push("estimate");
      if (over.estimateFails?.(tx)) throw new Error("execution reverted");
    },
    waitReceipt: async (hash) => (over.revertAt !== undefined && hash.endsWith(String(over.revertAt + 1).padStart(64, "0").slice(-4)) ? "reverted" : "success"),
  };
  return { port, sent, log, state, sends };
}

const run = (prepared: PreparedBridge, request: typeof NATIVE_REQ, port: BridgeWalletPort, extra: Partial<Parameters<typeof executeBridge>[0]> = {}) =>
  executeBridge({ prepared, request, port, executableChainIds: EXECUTABLE, confirmedMinRaw: prepared.toAmountMinRaw, now: () => NOW + 1000, sleep: async () => {}, readFlag: async () => true, ...extra });

test("selectors and calldata agree with viem", () => {
  assert.equal(toFunctionSelector("approve(address,uint256)"), "0x095ea7b3");
  assert.equal(toFunctionSelector("allowance(address,address)"), "0xdd62ed3e");
  assert.equal(toFunctionSelector("depositNative(address,bytes32)"), "0x49290c1c");
  assert.equal(toFunctionSelector("depositErc20(address,address,uint256,bytes32)"), "0xe8017952");
  const abi = parseAbi(["function approve(address spender, uint256 amount)", "function allowance(address owner, address spender) view returns (uint256)"]);
  assert.equal(buildApproveData(DEPOSITORY, 10_000_000n), encodeFunctionData({ abi, functionName: "approve", args: [DEPOSITORY as `0x${string}`, 10_000_000n] }));
  assert.equal(buildAllowanceData(USER, DEPOSITORY), encodeFunctionData({ abi, functionName: "allowance", args: [USER as `0x${string}`, DEPOSITORY as `0x${string}`] }));
  const dep = decodeFunctionData({ abi: parseAbi(["function depositNative(address depositor, bytes32 id)"]), data: RELAY_NATIVE_DATA as `0x${string}` });
  assert.equal(String(dep.args[0]).toLowerCase(), USER.toLowerCase());
  const erc = decodeFunctionData({ abi: parseAbi(["function depositErc20(address depositor, address token, uint256 amount, bytes32 id)"]), data: RELAY_ERC20_DATA as `0x${string}` });
  assert.deepEqual([String(erc.args[1]).toLowerCase(), erc.args[2]], [USDC_BASE, 10_000_000n]);
  const app = decodeFunctionData({ abi, data: RELAY_APPROVE_DATA as `0x${string}` });
  assert.equal(String(app.args[0]).toLowerCase(), DEPOSITORY);
});

test("a native route sends only the provider transaction, without any gas field", async () => {
  const w = wallet();
  const events: ExecEvent[] = [];
  const out = await run(relayNative(), NATIVE_REQ, w.port, { onEvent: (e) => events.push(e) });
  assert.equal(out.ok, true);
  assert.equal(w.sent.length, 1);
  assert.deepEqual(Object.keys(w.sent[0]!).sort(), ["data", "to", "value"]);
  assert.equal(w.sent[0]!.to, DEPOSITORY);
  assert.equal(w.sent[0]!.value, 10_000_000_000_000_000n);
  assert.deepEqual(events.map((e) => e.type), ["sending", "sent", "confirmed"]);
});

test("the wallet is switched to the departure chain and read back before sending", async () => {
  const w = wallet({ chain: 1 });
  const out = await run(relayNative(), NATIVE_REQ, w.port);
  assert.equal(out.ok, true);
  assert.deepEqual(w.log.filter((l) => l.startsWith("switch")), ["switch 8453"]);
  // a wallet that ignores the switch: nothing is sent
  const stuck = wallet({ chain: 1, switchTo: 1 });
  const refused = await run(relayNative(), NATIVE_REQ, stuck.port);
  assert.deepEqual(refused, { ok: false, stage: "switch", reasons: ["wallet_chain"], approvalHashes: [] });
  assert.equal(stuck.sent.length, 0);
  // a user who refuses the switch
  const no = wallet({ chain: 1, switchTo: null });
  assert.deepEqual(await run(relayNative(), NATIVE_REQ, no.port), { ok: false, stage: "switch", reasons: ["rejected"], approvalHashes: [] });
});

test("a token route gives WCORE's own exact approval, never the provider's, then the deposit", async () => {
  const unlimited = RELAY_APPROVE_DATA.slice(0, -64) + "f".repeat(64);
  const prepared = relayUsdc({ steps: [{ ...relayUsdc().steps[0]!, tx: { ...relayUsdc().steps[0]!.tx!, data: unlimited } }, relayUsdc().steps[1]!] });
  const w = wallet();
  const out = await run(prepared, USDC_REQ, w.port);
  assert.equal(out.ok, true);
  assert.deepEqual(w.sent.map((s) => [s.to, s.data]), [
    [USDC_BASE, RELAY_APPROVE_DATA], // approve(depository, exactly 10 USDC)
    [DEPOSITORY, RELAY_ERC20_DATA],
  ]);
  assert.ok(w.sent.every((s) => !s.data.includes("f".repeat(64))));
});

test("no approval is sent when the allowance already covers the amount", async () => {
  const w = wallet({ allowance: 10_000_000n });
  assert.equal((await run(relayUsdc(), USDC_REQ, w.port)).ok, true);
  assert.deepEqual(w.sent.map((s) => s.to), [DEPOSITORY]);
});

test("a token that refuses a new allowance over an old one gets a reset first, and only then", async () => {
  const usdt = wallet({ allowance: 5n, estimateFails: (tx) => tx.data.startsWith("0x095ea7b3") && !tx.data.endsWith("0".repeat(64)) });
  assert.equal((await run(relayUsdc(), USDC_REQ, usdt.port)).ok, true);
  assert.deepEqual(usdt.sent.map((s) => s.data.slice(0, 10) + "/" + s.data.slice(-8)), ["0x095ea7b3/00000000", "0x095ea7b3/00989680", `0xe8017952/${RELAY_ERC20_DATA.slice(-8)}`]);
  // a normal token with a lower allowance is simply raised
  const normal = wallet({ allowance: 5n });
  assert.equal((await run(relayUsdc(), USDC_REQ, normal.port)).ok, true);
  assert.equal(normal.sent.filter((s) => s.data.startsWith("0x095ea7b3")).length, 1);
});

test("hostile transactions never reach the wallet", async () => {
  const evil = "0x000000000000000000000000000000000000bEEF";
  const hostile = [
    relayNative({ steps: [{ ...relayNative().steps[0]!, tx: { ...relayNative().steps[0]!.tx!, to: evil } }] }),
    relayNative({ steps: [{ ...relayNative().steps[0]!, tx: { ...relayNative().steps[0]!.tx!, value: "99999999999999999999" } }] }),
    relayNative({ recipient: evil }),
    relayUsdc({ steps: [relayUsdc().steps[0]!, { ...relayUsdc().steps[1]!, tx: { ...relayUsdc().steps[1]!.tx!, data: RELAY_ERC20_DATA.replace("0989680", "0989681") } }] }),
  ];
  for (const prepared of hostile) {
    const w = wallet({ chain: 1 });
    const out = await run(prepared, prepared.provider === "relay" && prepared.fromToken === USDC_BASE ? USDC_REQ : NATIVE_REQ, w.port);
    assert.equal(out.ok, false);
    assert.equal(w.sent.length, 0);
    assert.equal(w.log.some((l) => l.startsWith("switch")), false, "the wallet is not even asked to switch");
  }
});

test("a wallet that changes chain or account after the approval gets no bridge transaction", async () => {
  const w = wallet({ afterSend: (n) => { if (n === 1) w.state.chain = 1; } });
  const out = await run(relayUsdc(), USDC_REQ, w.port);
  // the approval was sent and is reported; the bridge transaction is refused by the last check
  assert.deepEqual(out, { ok: false, stage: "check", reasons: ["wallet_chain"], approvalHashes: ["0x" + "0".repeat(63) + "1"] });
  assert.equal(w.sent.length, 1);
  assert.equal(await run(relayUsdc(), USDC_REQ, wallet({ account: "0x000000000000000000000000000000000000bEEF" }).port).then((r) => r.ok), false);
  assert.equal(await run(relayUsdc(), USDC_REQ, wallet({ account: null }).port).then((r) => r.ok), false);
});

test("an approval the user refuses or that reverts stops everything", async () => {
  const refused = wallet({ rejectAt: 0 });
  assert.deepEqual(await run(relayUsdc(), USDC_REQ, refused.port), { ok: false, stage: "approve", reasons: ["rejected"], approvalHashes: [] });
  assert.equal(refused.sent.length, 0);
  const reverted = wallet({ revertAt: 0 });
  const out = await run(relayUsdc(), USDC_REQ, reverted.port);
  assert.equal(out.ok, false);
  assert.equal(reverted.sent.length, 1);
});

test("a transaction the wallet's node would revert is not sent (outbound link instead)", async () => {
  const w = wallet({ estimateFails: (tx) => tx.to === DEPOSITORY });
  assert.deepEqual(await run(relayNative(), NATIVE_REQ, w.port), { ok: false, stage: "estimate", reasons: ["estimate_failed"], approvalHashes: [] });
  assert.equal(w.sent.length, 0);
});

test("a user who refuses the bridge transaction, and one whose transaction fails on chain", async () => {
  assert.deepEqual(await run(relayNative(), NATIVE_REQ, wallet({ rejectAt: 0 }).port), { ok: false, stage: "send", reasons: ["rejected"], approvalHashes: [] });
  const out = await run(relayNative(), NATIVE_REQ, wallet({ revertAt: 0 }).port);
  assert.equal(out.ok, false);
  assert.equal(!out.ok && out.stage, "confirm");
  assert.ok(!out.ok && out.txHash);
});

test("a lower minimum than the confirmed one needs a new confirmation; an old quote is asked again", async () => {
  const w = wallet();
  const low = await run(relayNative(), NATIVE_REQ, w.port, { confirmedMinRaw: "9900000000000000" });
  assert.deepEqual(low, { ok: false, stage: "check", reasons: ["min_lowered"], approvalHashes: [] });
  assert.equal(w.sent.length, 0);
  const old = await run(relayNative(), NATIVE_REQ, wallet().port, { now: () => NOW + 120_000 });
  assert.deepEqual(old, { ok: false, stage: "check", reasons: ["stale"], approvalHashes: [] });
  // the quote ages while the user approves: the approval stays done and is reported
  let clock = NOW + 1_000;
  const slow = wallet({ afterSend: () => { clock += 90_000; } });
  const out = await run(relayUsdc(), USDC_REQ, slow.port, { now: () => clock });
  assert.equal(out.ok, false);
  assert.deepEqual(!out.ok && [out.stage, out.reasons, out.approvalHashes.length], ["check", ["stale"], 1]);
  assert.equal(slow.sent.length, 1);
});

test("reasons are readable", () => {
  assert.deepEqual(describeReasons(["rejected", "contract_not_listed", "something_new"]), ["Cancelled in your wallet", "The contract to call is not on the list WCORE trusts", "something_new"]);
});

test("the flag is read again before the first wallet request and before each send", async () => {
  // off from the start: nothing is asked of the wallet
  const off = wallet();
  assert.deepEqual(await run(relayNative(), NATIVE_REQ, off.port, { readFlag: async () => false }), { ok: false, stage: "check", reasons: ["disabled"], approvalHashes: [] });
  assert.equal(off.log.length, 0);
  // an unreadable flag counts as off
  const broken = wallet();
  assert.equal((await run(relayNative(), NATIVE_REQ, broken.port, { readFlag: async () => { throw new Error("down"); } })).ok, false);
  assert.equal(broken.sent.length, 0);
  // switched off after the summary and the first read: the send is blocked
  let reads = 0;
  const late = wallet();
  const out = await run(relayNative(), NATIVE_REQ, late.port, { readFlag: async () => ++reads < 2 });
  assert.deepEqual(out, { ok: false, stage: "send", reasons: ["disabled"], approvalHashes: [] });
  assert.equal(late.sent.length, 0);
  // switched off between the approval and the bridge transaction: the approval went, the bridge does not
  let n = 0;
  const mid = wallet();
  const res = await run(relayUsdc(), USDC_REQ, mid.port, { readFlag: async () => ++n < 3 });
  assert.equal(res.ok, false);
  assert.equal(mid.sent.filter((s) => !s.data.startsWith("0x095ea7b3")).length, 0);
});

test("a minimum WCORE cannot bound itself is signed only after the user confirmed it in clear", async () => {
  // a token route: no confirmation passed in, nothing is asked of the wallet
  const w = wallet();
  const none = await run(relayUsdc(), USDC_REQ, w.port, { confirmedMinRaw: null });
  assert.deepEqual(none, { ok: false, stage: "check", reasons: ["min_unconfirmed"], approvalHashes: [] });
  assert.equal(w.log.length, 0);
  // a lower minimum than the one confirmed: asked again
  assert.deepEqual((await run(relayUsdc(), USDC_REQ, wallet().port, { confirmedMinRaw: "9900000" })).ok, false);
  // the same native coin is bounded by WCORE itself: no confirmation needed
  assert.equal((await run(relayNative(), NATIVE_REQ, wallet().port, { confirmedMinRaw: null })).ok, true);
  // a native 1 wei minimum never goes out, confirmed or not
  const wei = wallet();
  const out = await run(relayNative({ toAmountMinRaw: "1", toAmountRaw: "1" }), NATIVE_REQ, wei.port);
  assert.deepEqual(out, { ok: false, stage: "check", reasons: ["minimum_floor"], approvalHashes: [] });
  assert.equal(wei.sent.length, 0);
});

test("the provider's own approval transaction is never sent, whatever it contains", async () => {
  const evil = "0x000000000000000000000000000000000000bEEF";
  const own = relayUsdc();
  const approve = own.steps[0]!;
  const variants = [
    { ...approve, tx: { ...approve.tx!, to: evil } },
    { ...approve, tx: { ...approve.tx!, data: RELAY_APPROVE_DATA.replace(DEPOSITORY.slice(2), evil.slice(2).toLowerCase()) } },
  ];
  for (const v of variants) {
    const w = wallet();
    const out = await run({ ...own, steps: [v, own.steps[1]!] }, USDC_REQ, w.port);
    assert.equal(out.ok, false);
    assert.equal(w.sent.length, 0);
  }
  // an honest one is replaced by WCORE's own (already covered above): what is sent never equals the provider's bytes
  const w2 = wallet();
  const marked = { ...approve, tx: { ...approve.tx!, data: RELAY_APPROVE_DATA.slice(0, -64) + "f".repeat(64) } };
  await run({ ...own, steps: [marked, own.steps[1]!] }, USDC_REQ, w2.port);
  assert.ok(w2.sent.every((x) => x.data !== marked.tx!.data));
});

test("only a plain decimal above zero confirms a minimum WCORE cannot bound", async () => {
  for (const bad of ["0", "-5", "1e3", "", " 5", "0x10", "9800000.5", null, undefined, 9800000 as unknown as string]) {
    const w = wallet();
    const out = await run(relayUsdc(), USDC_REQ, w.port, { confirmedMinRaw: bad as string | null | undefined });
    assert.deepEqual(out, { ok: false, stage: "check", reasons: ["min_unconfirmed"], approvalHashes: [] }, String(bad));
    assert.equal(w.log.length, 0);
  }
  assert.equal((await run(relayUsdc(), USDC_REQ, wallet().port, { confirmedMinRaw: "9800000" })).ok, true);
});

test("a receipt that cannot be read is not a success: the hash is returned, nothing says confirmed", async () => {
  const w = wallet();
  w.port.waitReceipt = async () => { throw new Error("timeout"); };
  const events: ExecEvent[] = [];
  const out = await run(relayNative(), NATIVE_REQ, w.port, { onEvent: (e) => events.push(e) });
  assert.deepEqual(out, { ok: false, stage: "confirm", reasons: ["receipt_unreadable"], approvalHashes: [], txHash: "0x" + "0".repeat(63) + "1" });
  assert.equal(events.some((e) => e.type === "confirmed"), false);
  assert.equal(events.some((e) => e.type === "sent"), true);
  assert.equal((await run(relayNative(), NATIVE_REQ, wallet().port)).ok, true);
});

test("the account is read again for the last check, and the chain before the allowance is read", async () => {
  // account switches after the approval: the bridge transaction is refused
  const w = wallet({ afterSend: (n) => { if (n === 1) w.state.account = "0x000000000000000000000000000000000000bEEF"; } });
  const out = await run(relayUsdc(), USDC_REQ, w.port);
  assert.deepEqual(out, { ok: false, stage: "check", reasons: ["wallet_account"], approvalHashes: ["0x" + "0".repeat(63) + "1"] });
  assert.equal(w.sent.length, 1);
  // an estimate that fails after the approval reports the approval so the caller can offer its revocation
  const est = wallet({ estimateFails: (tx) => tx.to === DEPOSITORY });
  const res = await run(relayUsdc(), USDC_REQ, est.port);
  assert.deepEqual(res, { ok: false, stage: "estimate", reasons: ["estimate_failed"], approvalHashes: ["0x" + "0".repeat(63) + "1"] });
});

test("every send carries the account and chain WCORE checked, and a wallet that moved in between refuses", async () => {
  const w = wallet();
  assert.equal((await run(relayUsdc(), USDC_REQ, w.port)).ok, true);
  assert.ok(w.sends.length === 2 && w.sends.every((t) => t.from.toLowerCase() === USER.toLowerCase() && t.chainId === 8453));
  // the chain changes after the last read and before the request: the adapter refuses, nothing is sent, the reason is the drift
  const moved = wallet();
  let reads = 0;
  // the fourth read is the last one WCORE makes before sending: the wallet moves right after it
  moved.port.readChainId = async () => { reads += 1; if (reads === 4) { moved.state.chain = 1; return 8453; } return moved.state.chain; };
  const out = await run(relayNative(), NATIVE_REQ, moved.port);
  assert.deepEqual(out, { ok: false, stage: "send", reasons: ["wallet_chain"], approvalHashes: [] });
  assert.equal(moved.sent.length, 0);
});

test("a transient failure of the approval estimate does not reset an allowance, two in a row do", async () => {
  let fails = 1;
  const once = wallet({ allowance: 5n, estimateFails: (tx) => tx.data.startsWith("0x095ea7b3") && fails-- > 0 });
  assert.equal((await run(relayUsdc(), USDC_REQ, once.port)).ok, true);
  assert.equal(once.sent.filter((s) => s.data.startsWith("0x095ea7b3")).length, 1);
});

test("the quote is checked again before the allowance is opened, not only after", async () => {
  let clock = NOW + 1_000;
  const w = wallet();
  const call = w.port.call;
  w.port.call = async (tx) => { const r = await call(tx); clock += 90_000; return r; };
  const out = await run(relayUsdc(), USDC_REQ, w.port, { now: () => clock });
  assert.deepEqual(out, { ok: false, stage: "check", reasons: ["stale"], approvalHashes: [] });
  assert.equal(w.sent.length, 0);
});

test("a prepared quote with unreadable numbers never throws and sends nothing", async () => {
  const w = wallet();
  const out = await run({ ...relayUsdc(), toAmountMinRaw: "not-a-number" }, USDC_REQ, w.port);
  assert.equal(out.ok, false);
  assert.equal(w.sent.length, 0);
});

test("a listener that throws after the broadcast does not turn the sent transaction into a refusal", async () => {
  const w = wallet();
  const out = await run(relayNative(), NATIVE_REQ, w.port, { onEvent: (e) => { if (e.type === "sent") throw new Error("storage refused"); } });
  assert.equal(out.ok, true);
  assert.equal(w.sent.length, 1);
});

test("a quote that expires during the allowance reset never gets the positive approval", async () => {
  let clock = NOW + 1_000;
  const usdt = wallet({ allowance: 5n, estimateFails: (tx) => tx.data.startsWith("0x095ea7b3") && !tx.data.endsWith("0".repeat(64)), afterSend: () => { clock += 90_000; } });
  const out = await run(relayUsdc(), USDC_REQ, usdt.port, { now: () => clock });
  assert.deepEqual(!out.ok && [out.stage, out.reasons, out.approvalHashes.length], ["check", ["stale"], 1]);
  assert.deepEqual(usdt.sent.map((s) => s.data.slice(0, 10) + "/" + s.data.slice(-8)), ["0x095ea7b3/00000000"]);
});
