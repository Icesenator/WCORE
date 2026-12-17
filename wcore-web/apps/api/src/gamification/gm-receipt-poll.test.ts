import { test } from "node:test";
import assert from "node:assert/strict";
import { pollGmReceipt } from "./gm-onchain.js";

type Receipt = { status: string };

// Simulated clock: a null answer costs nullCostMs (default: the full RPC timeout), a receipt
// 50 ms, each sleep its duration.
function harness(results: Array<Receipt | null>, nullCostMs?: number) {
  let clock = 0;
  const attempts: number[] = [];
  const sleeps: number[] = [];
  const attempt = async (timeoutMs: number) => {
    attempts.push(timeoutMs);
    const value = results.length > attempts.length - 1 ? results[attempts.length - 1]! : null;
    clock += value ? 50 : (nullCostMs ?? timeoutMs);
    return { accepted: value?.status === "0x1" ? value : null, settled: [value] };
  };
  const options = { now: () => clock, sleep: async (ms: number) => { sleeps.push(ms); clock += ms; } };
  return { attempt, options, attempts, sleeps, elapsed: () => clock };
}

test("a transaction that never appears is given up within 12 s, not about 2 minutes (audit A5)", async () => {
  for (const nullCostMs of [undefined, 100]) {
    const h = harness([], nullCostMs);
    const receipt = await pollGmReceipt(h.attempt, h.options);
    assert.equal(receipt, undefined);
    assert.ok(h.elapsed() <= 12_000, `held ${h.elapsed()} ms`);
    assert.ok(h.attempts.length >= 2, `only ${h.attempts.length} attempt(s)`);
    assert.ok(h.attempts.every((t) => t > 0 && t <= 8_000), `RPC timeouts ${h.attempts}`);
  }
});

test("a receipt indexed late, within the window, is still found", async () => {
  // RPCs answer null at once while the receipt is not indexed: three attempts fit in the window.
  const h = harness([null, null, { status: "0x1" }], 100);
  const receipt = await pollGmReceipt(h.attempt, h.options);
  assert.equal(receipt?.status, "0x1");
  assert.equal(h.attempts.length, 3);
});

test("the first successful receipt stops at once, without sleeping", async () => {
  const h = harness([{ status: "0x1" }]);
  const receipt = await pollGmReceipt(h.attempt, h.options);
  assert.equal(receipt?.status, "0x1");
  assert.deepEqual(h.sleeps, []);
});

test("a reverted receipt is returned after the window, so the route answers 400", async () => {
  const h = harness([{ status: "0x0" }, { status: "0x0" }, { status: "0x0" }, { status: "0x0" }, { status: "0x0" }]);
  const receipt = await pollGmReceipt(h.attempt, h.options);
  assert.equal(receipt?.status, "0x0");
  assert.ok(h.elapsed() <= 12_000);
});
