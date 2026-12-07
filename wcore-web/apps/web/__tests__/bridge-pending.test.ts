import assert from "node:assert/strict";
import { test } from "node:test";

import { explorerAddressUrl, explorerTxUrl, isFinalState, shortAddress, stateLabel, statusQuery } from "../lib/bridge";
import { addPending, loadPending, PENDING_KEY, type PendingBridge } from "../lib/bridge-pending";

const hash = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const entry = (n: number, over: Partial<PendingBridge> = {}): PendingBridge => ({ provider: "lifi", txHash: hash(n), requestId: "", fromChainId: 8453, toChainId: 42161, label: "0.01 ETH", at: 1_000_000 + n, ...over });
const memory = (initial?: string) => {
  const data = new Map<string, string>(initial === undefined ? [] : [[PENDING_KEY, initial]]);
  return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
};

test("a bridge sent from this browser is kept and found again after a reload", () => {
  const storage = memory();
  addPending(storage, entry(1));
  assert.deepEqual(loadPending(storage, 1_000_100), [entry(1)]);
});

test("the same transaction is kept once, the newest first, ten at most", () => {
  const storage = memory();
  for (let i = 1; i <= 12; i++) addPending(storage, entry(i));
  addPending(storage, entry(12, { label: "again" }));
  const list = loadPending(storage, 1_000_100);
  assert.equal(list.length, 10);
  assert.equal(list[0]!.label, "again");
  assert.equal(list.filter((e) => e.txHash === hash(12)).length, 1);
});

test("stored data that is damaged, forged or old is ignored", () => {
  for (const raw of ["not json", "{}", '[{"provider":"x"}]', JSON.stringify([entry(1, { txHash: "0x12" })]), JSON.stringify([entry(1, { requestId: "abc" })]), JSON.stringify([entry(1, { label: "x".repeat(200) })])]) {
    assert.deepEqual(loadPending(memory(raw), 1_000_100), [], raw);
  }
  assert.deepEqual(loadPending(memory(JSON.stringify([entry(1)])), 1_000_001 + 8 * 24 * 3_600_000), []);
  assert.deepEqual(loadPending({ getItem: () => { throw new Error("blocked"); } }), []);
});

test("a full or blocked storage does not break sending", () => {
  const out = addPending({ getItem: () => null, setItem: () => { throw new Error("quota"); } }, entry(1));
  assert.equal(out.length, 1);
});

test("status queries carry the right reference for each provider", () => {
  assert.equal(statusQuery(entry(1)), `provider=lifi&fromChainId=8453&toChainId=42161&txHash=${hash(1)}`);
  assert.equal(statusQuery(entry(1, { provider: "relay", requestId: hash(9) })), `provider=relay&fromChainId=8453&toChainId=42161&requestId=${hash(9)}`);
});

test("labels and links", () => {
  assert.equal(stateLabel("completed"), "Completed");
  assert.deepEqual(["pending", "unknown"].map((s) => isFinalState(s as "pending")), [false, false]);
  assert.deepEqual(["completed", "refunded", "failed"].map((s) => isFinalState(s as "failed")), [true, true, true]);
  assert.equal(explorerTxUrl("https://basescan.org/", hash(1)), `https://basescan.org/tx/${hash(1)}`);
  assert.equal(explorerTxUrl("javascript:alert(1)", hash(1)), null);
  assert.equal(explorerTxUrl(undefined, hash(1)), null);
  assert.equal(explorerAddressUrl("https://basescan.org", "0xabc"), "https://basescan.org/address/0xabc");
  assert.equal(shortAddress("0x1234567890123456789012345678901234567890"), "0x1234…7890");
});
