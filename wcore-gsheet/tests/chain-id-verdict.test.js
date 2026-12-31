"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../tools/chain-id-verdict.mjs");

test("an endpoint serving the configured chainId matches", async () => {
  const { verdictForServedChainId } = await load();
  assert.equal(verdictForServedChainId("SOMNIA", 5031, 5031), "match");
});

test("a retired network whose endpoint serves its announced successor is not an error", async () => {
  const { verdictForServedChainId } = await load();
  assert.equal(verdictForServedChainId("GRAVITY", 1625, 127001), "successor");
});

test("any other contradiction still fails, on that network too", async () => {
  const { verdictForServedChainId } = await load();
  assert.equal(verdictForServedChainId("GRAVITY", 1625, 1), "mismatch");
  assert.equal(verdictForServedChainId("SOMNIA", 50311, 5031), "mismatch");
  assert.equal(verdictForServedChainId("SOMNIA", 5031, 127001), "mismatch");
});
