// Audit 11/11, A5 (P2-REL-GM-ONCHAIN-LONG-REQUEST) : POST /api/gm/onchain attendait environ 2 minutes
// un reçu introuvable. pollGmReceipt borne l'attente totale, temps des RPC compris (horloge simulée).
import { test } from "node:test";
import assert from "node:assert/strict";
import { GM_RECEIPT_BUDGET_MS, pollGmReceipt } from "./gm-onchain.js";

type R = { status: string };
function clock() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => { t += ms; }, advance: (ms: number) => { t += ms; } };
}

test("a receipt that never appears stops the wait within the budget, RPC time included", async () => {
  const c = clock();
  const timeouts: number[] = [];
  const receipt = await pollGmReceipt<R>(async (timeoutMs) => {
    timeouts.push(timeoutMs);
    c.advance(timeoutMs); // worst case: every RPC hangs until its timeout
    return { accepted: null, settled: [null] };
  }, { now: c.now, sleep: c.sleep });
  assert.equal(receipt, undefined);
  assert.ok(c.now() <= GM_RECEIPT_BUDGET_MS, `waited ${c.now()} ms`);
  assert.ok(GM_RECEIPT_BUDGET_MS <= 45_000, "no longer than the site's longest call");
  assert.ok(timeouts.every((ms) => ms > 0 && ms <= 8_000));
});

test("a receipt with no RPC delay is polled again and again until the budget runs out", async () => {
  const c = clock();
  let calls = 0;
  await pollGmReceipt<R>(async () => { calls++; return { accepted: null, settled: [null] }; }, { now: c.now, sleep: c.sleep });
  assert.ok(calls >= 5, `${calls} lookups`);
  assert.ok(c.now() <= GM_RECEIPT_BUDGET_MS);
});

test("a successful receipt ends the wait at once", async () => {
  const c = clock();
  let calls = 0;
  const receipt = await pollGmReceipt<R>(async () => {
    calls++;
    const r = calls === 3 ? { status: "0x1" } : null;
    return { accepted: r, settled: [r] };
  }, { now: c.now, sleep: c.sleep });
  assert.deepEqual(receipt, { status: "0x1" });
  assert.equal(calls, 3);
  assert.equal(c.now(), 1500 + 4000, "slept 1.5 s then 4 s, as before");
});

test("a reverted receipt is returned when nothing better arrives", async () => {
  const c = clock();
  const receipt = await pollGmReceipt<R>(async () => ({ accepted: null, settled: [{ status: "0x0" }] }), { now: c.now, sleep: c.sleep, budgetMs: 10_000 });
  assert.deepEqual(receipt, { status: "0x0" });
  assert.ok(c.now() <= 10_000);
});
