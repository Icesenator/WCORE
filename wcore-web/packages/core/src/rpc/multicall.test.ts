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

function run(byNode: Array<MulticallResult[] | string | null>, count: number, nodes = NODES) {
  const rpc = {
    async call(endpoint: string) {
      const results = byNode[NODES.indexOf(endpoint)];
      if (!results) throw new Error("timeout");
      return typeof results === "string" ? results : answer(results);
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

test("a long list is read in groups, so that one bad contract only spoils its own", async () => {
  const CALLS = 1_100, BAD = "0x" + "bad".padStart(40, "0");
  const sizes: number[] = [];
  const rpc = {
    async call(_endpoint: string, _method: string, params: [{ data: string }]) {
      const data = params[0].data;
      const count = parseInt(data.slice(10 + 128, 10 + 192), 16);
      sizes.push(count);
      if (data.includes(BAD.slice(2))) throw new Error("out of gas");
      return answer(Array.from({ length: count }, () => read(7)));
    },
  };
  const dispatcher = new RpcDispatcher(new RpcHealth());
  const calls = Array.from({ length: CALLS }, (_, i) => ({ target: i === CALLS - 1 ? BAD : "0x" + "1".repeat(40), callData: "0x70a08231" }));
  const results = await multicall(rpc as never, dispatcher, NODES, calls);
  assert.equal(results.length, CALLS);
  assert.ok(Math.max(...sizes) <= 500, `${Math.max(...sizes)}`);
  assert.deepEqual(results[0], read(7));
  assert.deepEqual(results[CALLS - 1], FAILED);
  assert.equal(results.filter((r) => r.success).length, 1_000);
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

test("an answer that is not laid out as the contract writes it never votes", async () => {
  // First offset pointing at the second entry: both nodes would give token 1 the balance of token 2.
  const crossed = (first: number) => {
    const words = answer([read(first), read(7)]).slice(2).match(/.{64}/g)!;
    words[2] = words[3]!;
    return "0x" + words.join("");
  };
  assert.deepEqual(await run([crossed(5), crossed(6), null], 2), [FAILED, FAILED]);
  assert.deepEqual(await run([crossed(5), crossed(5), crossed(5)], 2), [FAILED, FAILED], "even when every node says the same");

  const cut = (last: number) => answer([read(5), read(last)]).slice(0, -2);
  assert.deepEqual(await run([cut(256), cut(512), null], 2), [FAILED, FAILED], "truncated");
  assert.deepEqual(await run([[read(5)], [read(5), read(6)], null], 2), [FAILED, FAILED], "one entry missing");
  assert.deepEqual(await run(["0x", [read(5), read(6)], [read(5), read(7)]], 2), [read(5), FAILED], "a broken node only loses its own vote");
});

test("a refusal whose data does not fill whole words keeps the group readable", async () => {
  // Custom error: 4 bytes of selector alone, or 36 with one argument. The contract pads both to whole words.
  const bare: MulticallResult = { success: false, returnData: "0x7939f424" };
  const withArgument: MulticallResult = { success: false, returnData: "0x7939f424" + word(7).slice(2) };
  const agreed = [read(5), bare, withArgument, read(6)];
  assert.deepEqual(await run([agreed, agreed, agreed], 4), agreed);
  assert.deepEqual(
    await run([[read(5), bare, withArgument, read(6)], [read(5), bare, withArgument, read(8)], null], 4),
    [read(5), bare, withArgument, FAILED],
  );
});
