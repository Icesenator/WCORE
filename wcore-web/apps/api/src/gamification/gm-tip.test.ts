import assert from "node:assert/strict";
import { test } from "node:test";
import { GM_DEPLOY_FEE_USD, GM_TIP_USD, isBelowAnnounced, priceInTime } from "./gm-tip.js";

test("an amount counts from half of what the site announces, whatever the coin", () => {
  const announced = 25_000_000_000_000n; // $0.05 at $2,000
  assert.equal(isBelowAnnounced(announced * 49n / 100n, GM_TIP_USD, 2_000), true);
  assert.equal(isBelowAnnounced(announced * 51n / 100n, GM_TIP_USD, 2_000), false);
  assert.equal(isBelowAnnounced(announced * 98n / 100n, GM_DEPLOY_FEE_USD, 2_000), true);
  assert.equal(isBelowAnnounced(5_000_000_000_000_000_000_000n, GM_TIP_USD, 0.00001), false);
  assert.equal(isBelowAnnounced(1n, GM_TIP_USD, null), false, "no price, no refusal");
});

test("a price that fails or takes too long is unknown", async () => {
  assert.equal(await priceInTime(async () => 3), 3);
  assert.equal(await priceInTime(async () => { throw new Error("down"); }), null);
  assert.equal(await priceInTime(() => { throw new Error("down"); }), null);
  assert.equal(await priceInTime(() => new Promise(() => {}), 5), null);
});
