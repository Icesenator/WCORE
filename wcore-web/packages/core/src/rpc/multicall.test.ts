import { test } from "node:test";
import assert from "node:assert/strict";
import { RpcDispatcher } from "./dispatcher.js";
import { RpcHealth } from "./health.js";
import { multicall, type MulticallResult } from "./multicall.js";

const NODES = ["https://a.example", "https://b.example", "https://c.example"];
const FAILED = { success: false, returnData: "0x" };
const word = (value: number) => "0x" + value.toString(16).padStart(64, "0");
const read = (value: number): MulticallResult => ({ success: true, returnData: word(value) });

/** ABI encoding of the (bool success, bytes returnData)[] answer of Multicall3. */
function answer(results: MulticallResult[]): string {
  const hex = (value: number) => value.toString(16).padStart(64, "0");
  const heads: string[] = [];
  let tails = "";
  for (const { success, returnData } of results) {
    heads.push(hex(results.length * 32 + tails.length / 2));
    const data = returnData.slice(2);
    tails += hex(success ? 1 : 0) + hex(64) + hex(data.length / 2) + data.padEnd(Math.ceil(data.length / 64) * 64, "0");
  }
  return "0x" + hex(32) + hex(results.length) + heads.join("") + tails;
}

function run(byNode: Array<MulticallResult[] | null>, count: number, nodes = NODES) {
  const rpc = {
    async call(endpoint: string) {
      const results = byNode[NODES.indexOf(endpoint)];
      if (!results) throw new Error("timeout");
      return answer(results);
    },
  };
  const calls = Array.from({ length: count }, (_, i) => ({ target: "0x" + String(i + 1).repeat(40), callData: "0x70a08231" }));
  return multicall(rpc as never, new RpcDispatcher(new RpcHealth()), nodes, calls);
}

test("a balance that moves between two nodes does not reject the others", async () => {
  // An interest-bearing token reads differently on two nodes one block apart; the third node is silent.
  assert.deepEqual(
    await run([[read(5), read(1000), FAILED], [read(5), read(1001), FAILED], null], 3),
    [read(5), FAILED, FAILED],
  );
  assert.deepEqual(
    await run([[read(5), read(1000)], [read(5), read(1001)], [read(5), read(1002)]], 2),
    [read(5), FAILED],
  );
});

test("each call still needs a strict majority of the nodes asked", async () => {
  assert.deepEqual(await run([[read(5), read(7)], null, null], 2), [FAILED, FAILED], "one node alone proves nothing");
  assert.deepEqual(await run([[read(5), read(7)], null], 2, NODES.slice(0, 2)), [FAILED, FAILED], "one of two is not a majority");
  assert.deepEqual(await run([[read(5), read(7)], [read(5), read(8)]], 2, NODES.slice(0, 2)), [read(5), FAILED]);
  assert.deepEqual(await run([null, null, null], 2), [FAILED, FAILED]);
  // Three different answers: each call keeps the value two nodes agree on.
  assert.deepEqual(
    await run([[read(1), read(2), read(9)], [read(1), read(8), read(3)], [read(7), read(2), read(3)]], 3),
    [read(1), read(2), read(3)],
  );
});

test("a short answer is never read as a balance", async () => {
  assert.deepEqual(await run([[read(5)], [read(5), read(6)], null], 2), [read(5), FAILED]);
});
