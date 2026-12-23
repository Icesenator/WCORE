import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryCacheStore, type CacheStore } from "@wcore/core";
import { chargeScanWork, createScanGate, consumeScanBudget, SCAN_HISTORY_DAILY_ITEMS, SCAN_IP_LIMIT_FACTOR, scanHistoryHasRoom, DEEP_SCAN_COST_FACTOR, scanRequestCost } from "./server-helpers.js";

test("scanRequestCost counts chain-checks, not requests", () => {
  assert.equal(scanRequestCost(1), 1);
  assert.equal(scanRequestCost(120), 120);
  assert.equal(scanRequestCost(120, 20), 2400);
  assert.equal(scanRequestCost(0), 1);
  assert.equal(scanRequestCost(Number.NaN, Number.NaN), 1);
});

test("a deep scan costs DEEP_SCAN_COST_FACTOR times a normal one", () => {
  // Literal values: a wrong factor (2 instead of 10) must fail here, not only "greater than 1".
  assert.equal(DEEP_SCAN_COST_FACTOR, 10);
  assert.equal(scanRequestCost(12, 1, false), 12);
  assert.equal(scanRequestCost(12, 1, true), 120);
  assert.equal(scanRequestCost(12, 3, true), 360);
  assert.equal(scanRequestCost(0, 1, true), 10);
});

test("consumeScanBudget lets normal use through", async () => {
  const cache = new MemoryCacheStore();
  assert.equal(await consumeScanBudget(cache, "k", scanRequestCost(182, 9), 5000), true);
});

test("consumeScanBudget rejects work that would exceed the limit without overshoot", async () => {
  const cache = new MemoryCacheStore();
  const maximalBatch = scanRequestCost(120, 20);

  assert.equal(await consumeScanBudget(cache, "k", maximalBatch, 5000), true);
  assert.equal(await consumeScanBudget(cache, "k", maximalBatch, 5000), true);
  assert.equal(await consumeScanBudget(cache, "k", maximalBatch, 5000), false);
  assert.equal(await cache.get<number>("k"), 4800);
});

test("consumeScanBudget rejects an oversized first request without consuming", async () => {
  const cache = new MemoryCacheStore();
  assert.equal(await consumeScanBudget(cache, "k", 5001, 5000), false);
  assert.equal(await cache.get("k"), undefined);
});

test("consumeScanBudget keeps separate identities independent", async () => {
  const cache = new MemoryCacheStore();
  assert.equal(await consumeScanBudget(cache, "user:a", 5000, 5000), true);
  assert.equal(await consumeScanBudget(cache, "user:b", 10, 5000), true);
});

test("consumeScanBudget never overshoots under concurrent requests", async () => {
  const cache = new MemoryCacheStore();
  const results = await Promise.all(Array.from({ length: 100 }, () => consumeScanBudget(cache, "k", 75, 1000)));
  assert.equal(results.filter(Boolean).length, 13);
  assert.equal(await cache.get<number>("k"), 975);
});

test("consumeScanBudget fails closed when atomic consume is unavailable or errors", async () => {
  assert.equal(await consumeScanBudget({} as CacheStore, "k", 1, 10), false);
  const failing = { consume: async () => { throw new Error("cache down"); } } as unknown as CacheStore;
  assert.equal(await consumeScanBudget(failing, "k", 1, 10), false);
});

test("chargeScanWork counts the work of every account behind the same address", async () => {
  const cache = new MemoryCacheStore();
  const limits = { signedIn: 5000, anonymous: 1000 };
  const spend = (userId: string | undefined, ip: string) => chargeScanWork(cache, { userId, ip }, 5000, limits);
  for (let i = 0; i < SCAN_IP_LIMIT_FACTOR; i++) assert.equal(await spend(`user-${i}`, "203.0.113.7"), true);
  assert.equal(await spend("one-more", "203.0.113.7"), false);

  assert.equal(await spend("greedy", "203.0.113.8"), true);
  for (let i = 0; i < 10; i++) assert.equal(await spend("greedy", "203.0.113.8"), false);
  assert.equal(await spend("neighbour", "203.0.113.8"), true, "refused scans of one account leave the address's budget to the others");
  assert.equal(await chargeScanWork(cache, { ip: "203.0.113.9" }, 1000, limits), true);
  assert.equal(await chargeScanWork(cache, { ip: "203.0.113.9" }, 1, limits), false);
});

test("scanHistoryHasRoom bounds what one account, and one address, store in a day", async () => {
  const cache = new MemoryCacheStore();
  const half = SCAN_HISTORY_DAILY_ITEMS / 2;
  const room = (userId: string, ip = "203.0.113.7") => scanHistoryHasRoom(cache, { userId, ip }, half);
  assert.deepEqual([await room("a"), await room("a"), await room("a")], [true, true, false]);
  assert.equal(await room("a", "203.0.113.8"), false, "the account's limit follows it");
  for (let i = 0; i < 4; i++) await room(`other-${i}`);
  assert.equal(await room("late"), false, "the address has its own limit");
});

test("scanRequestCost counts the custom tokens read on each chain", () => {
  assert.equal(scanRequestCost(20, 1, false, 9), 20);
  assert.equal(scanRequestCost(20, 1, false, 100), 220);
  assert.ok(scanRequestCost(120, 20, false, 100) <= 5000, "the widest batch of a signed-in user still fits");
});

test("createScanGate bounds the scans of the whole process, and says when its queue is full", async () => {
  const gate = createScanGate(2, 1);
  let running = 0;
  let peak = 0;
  let open: () => void = () => undefined;
  const door = new Promise<void>((resolve) => { open = resolve; });
  const scan = () => gate.run(async () => { running += 1; peak = Math.max(peak, running); await door; running -= 1; });
  assert.equal(gate.isFull(), false);
  const all = [scan(), scan(), scan()];
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(gate.isFull(), true);
  open();
  await Promise.all(all);
  assert.equal(peak, 2);
  assert.equal(gate.isFull(), false);
});
