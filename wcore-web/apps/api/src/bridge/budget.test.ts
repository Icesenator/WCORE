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
