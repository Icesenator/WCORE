import assert from "node:assert/strict";
import { test } from "node:test";

import { createBudget, PROVIDER_LIMITS } from "./budget.js";

test("budget slides and separates keys", () => {
  let t = 0;
  const b = createBudget(2, 1000, () => t);
  assert.deepEqual([b.tryTake("a"), b.tryTake("a"), b.tryTake("a"), b.tryTake("b")], [true, true, false, true]);
  t = 999;
  assert.equal(b.tryTake("a"), false);
  t = 1001;
  assert.equal(b.tryTake("a"), true);
});

test("budget at zero never gives", () => assert.equal(createBudget(0, 1000).tryTake(), false));

test("anonymous LI.FI limits stay under the announced quota", () => {
  assert.ok(PROVIDER_LIMITS.lifiAnonymous.limit < 75);
  assert.ok(PROVIDER_LIMITS.visitorQuotesAnonymous.limit < PROVIDER_LIMITS.lifiAnonymous.limit);
});

test("a budget keeps a bounded number of keys, and sweeps them once per window", () => {
  let t = 0;
  const b = createBudget(1, 1000, () => t);
  for (let i = 0; i < 50_010; i++) b.tryTake(`k${i}`);
  assert.equal(b.size(), 50_000);
  assert.equal(b.tryTake("k50009"), false, "a recent key is still counted");
  t = 1001;
  b.tryTake("new");
  assert.equal(b.size(), 1, "expired keys leave at the first call of the next window");
});
