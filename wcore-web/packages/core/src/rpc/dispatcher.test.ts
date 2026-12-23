// Run: node --import tsx --test packages/core/src/rpc/dispatcher.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { RpcDispatcher } from "./dispatcher.js";

test("RpcDispatcher requires strict majority across attempted RPCs", async () => {
  const dispatcher = new RpcDispatcher(undefined, { minRpcs: 3, maxRpcs: 3 });
  const result = await dispatcher.run(
    ["rpc-a", "rpc-b", "rpc-c"],
    async (endpoint) => {
      if (endpoint === "rpc-a") return "A";
      throw new Error("RPC unavailable");
    },
  );

  assert.equal(result.consensus, false);
  assert.equal(result.value, null);
  assert.equal(result.votes, 1);
  assert.equal(result.total, 3);
});

test("a contract that refuses is no failure of the node, and the quorum never falls to one node", async () => {
  const nodes = ["rpc-a", "rpc-b", "rpc-c"];
  const reverts = new RpcDispatcher(undefined, { minRpcs: 2, maxRpcs: 3 });
  for (let i = 0; i < 3; i++) await reverts.run(nodes, async () => { throw new Error("RPC error 3: execution reverted"); });
  assert.deepEqual(reverts.pickEndpoints(nodes), nodes);

  const down = new RpcDispatcher(undefined, { minRpcs: 2, maxRpcs: 3 });
  for (let i = 0; i < 3; i++) await down.run(nodes, async (endpoint) => { if (endpoint !== "rpc-c") throw new Error("HTTP 503"); return "x"; });
  assert.deepEqual(down.pickEndpoints(nodes), ["rpc-c", "rpc-a"], "the healthy one, and another to confirm it");
  assert.deepEqual(down.pickEndpoints(["rpc-c"]), ["rpc-c"], "a chain with a single node");
});
