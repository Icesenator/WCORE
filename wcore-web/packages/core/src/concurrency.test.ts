import { test } from "node:test";
import assert from "node:assert/strict";
import { mapWithConcurrencyLimit } from "./concurrency.js";

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

test("keeps order and never exceeds the limit", async () => {
  let active = 0;
  let peak = 0;
  const out = await mapWithConcurrencyLimit([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
    active++;
    peak = Math.max(peak, active);
    await tick();
    active--;
    return n * 10;
  });
  assert.deepEqual(out, [10, 20, 30, 40, 50, 60, 70]);
  assert.equal(peak, 3);
});

test("a limit below 1 or not a number runs one at a time", async () => {
  for (const limit of [0, -2, Number.NaN]) {
    let active = 0;
    let peak = 0;
    const out = await mapWithConcurrencyLimit([1, 2, 3], limit, async (n) => {
      active++;
      peak = Math.max(peak, active);
      await tick();
      active--;
      return n;
    });
    assert.deepEqual(out, [1, 2, 3], String(limit));
    assert.equal(peak, 1, String(limit));
  }
});

test("after the first failure no new item starts, running calls finish, then the first error is thrown", async () => {
  const started: number[] = [];
  const finished: number[] = [];
  const err = await mapWithConcurrencyLimit([1, 2, 3, 4, 5, 6], 2, async (n) => {
    started.push(n);
    if (n === 1) throw new Error("first");
    await tick();
    if (n === 2) {
      finished.push(n);
      throw new Error("second");
    }
    finished.push(n);
    return n;
  }).then(() => null, (e: unknown) => e);
  assert.ok(err instanceof Error);
  assert.equal(err.message, "first");
  assert.deepEqual(started, [1, 2]);
  assert.deepEqual(finished, [2]);
  // Nothing is still running once the promise has settled.
  await tick();
  await tick();
  assert.deepEqual(started, [1, 2]);
});

test("an empty list resolves to an empty list without calling fn", async () => {
  let calls = 0;
  assert.deepEqual(await mapWithConcurrencyLimit([], 4, async () => { calls++; return 1; }), []);
  assert.equal(calls, 0);
});
