import assert from "node:assert/strict";
import { test } from "node:test";

import { MAX_FEE_BPS, readFeeConfig } from "./fees.js";

const OWNER = "0x000000000000000000000000000000000000bEEF";

test("no fee by default, whatever else is set", () => {
  assert.deepEqual(readFeeConfig({}), { lifi: null, relay: null, lifiIntegrator: undefined });
  assert.equal(readFeeConfig({ BRIDGE_FEE_RELAY_ADDRESS: OWNER, LIFI_INTEGRATOR: "wcore" }).relay, null);
  assert.equal(readFeeConfig({ BRIDGE_FEE_RELAY_BPS: "0", BRIDGE_FEE_RELAY_ADDRESS: OWNER }).relay, null);
});

test("a fee needs its rate and its collector or integrator", () => {
  assert.deepEqual(readFeeConfig({ BRIDGE_FEE_RELAY_BPS: "25", BRIDGE_FEE_RELAY_ADDRESS: OWNER }).relay, { bps: 25, collector: OWNER.toLowerCase() });
  assert.equal(readFeeConfig({ BRIDGE_FEE_RELAY_BPS: "25" }).relay, null);
  assert.equal(readFeeConfig({ BRIDGE_FEE_RELAY_BPS: "25", BRIDGE_FEE_RELAY_ADDRESS: "not-an-address" }).relay, null);
  assert.deepEqual(readFeeConfig({ BRIDGE_FEE_LIFI_BPS: "30", LIFI_INTEGRATOR: "wcore" }).lifi, { bps: 30, collector: null });
  assert.equal(readFeeConfig({ BRIDGE_FEE_LIFI_BPS: "30" }).lifi, null);
});

test("above the ceiling, or not a plain integer, the fee is switched off instead of clamped", () => {
  for (const raw of [String(MAX_FEE_BPS + 1), "1000", "-5", "1.5", "1e2", "abc", " "]) {
    assert.equal(readFeeConfig({ BRIDGE_FEE_RELAY_BPS: raw, BRIDGE_FEE_RELAY_ADDRESS: OWNER }).relay, null, raw);
  }
  assert.equal(readFeeConfig({ BRIDGE_FEE_RELAY_BPS: String(MAX_FEE_BPS), BRIDGE_FEE_RELAY_ADDRESS: OWNER }).relay?.bps, MAX_FEE_BPS);
});
