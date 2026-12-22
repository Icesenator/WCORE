import assert from "node:assert/strict";
import { test } from "node:test";
import { EvmRpc, getRpcEndpoints, readChainHead } from "./index.js";

const NOW = Date.parse("2026-12-22T16:17:00Z");
const HOUR = 3_600_000;
/** Ages in hours, in endpoint order; null: the node fails. Endpoints past the list fail too. */
const rpcWithAges = (chain: string, ages: Array<number | null>) => {
  const endpoints = getRpcEndpoints(chain, { useHealth: false, includeDynamic: false });
  const asked: string[] = [];
  const rpc = new EvmRpc((async (url: string, init: { body: string }) => {
    asked.push(url);
    assert.equal(JSON.parse(init.body).method, "eth_getBlockByNumber");
    const age = ages[endpoints.indexOf(url)];
    if (age == null) return new Response("bad gateway", { status: 502 });
    const timestamp = "0x" + Math.floor((NOW - age * HOUR) / 1000).toString(16);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { number: "0x1", timestamp } }));
  }) as never);
  return { rpc, asked };
};
const read = async (chain: string, ages: Array<number | null>) => {
  const { rpc, asked } = rpcWithAges(chain, ages);
  return { head: await readChainHead(chain, { rpc, now: NOW }), calls: asked.length };
};

test("a live chain costs one call and is not halted", async () => {
  assert.deepEqual(await read("HARMONY", [0]), { head: { lastBlockAt: "2026-12-22T16:17:00.000Z" }, calls: 1 });
});

test("a chain whose nodes all stopped at the same block is halted (Harmony, 103 days)", async () => {
  const { head } = await read("HARMONY", [2473, 2473, null, 2473]);
  assert.equal(head?.halted, true);
});

test("one node far behind does not halt a live chain (zkLink Nova, Gravity, Shido)", async () => {
  for (const lag of [1300, 47]) {
    assert.deepEqual((await read("HARMONY", [lag, 0])).head, { lastBlockAt: "2026-12-22T16:17:00.000Z" });
  }
});

test("a quiet chain is not halted (AppChain stayed 43 h without a block)", async () => {
  const { head } = await read("HARMONY", [43, 43]);
  assert.equal(head?.lastBlockAt, "2026-12-20T21:17:00.000Z");
  assert.equal(head?.halted, undefined);
});

test("a single old node gives its date but proves nothing", async () => {
  const { head } = await read("HARMONY", [null, 300]);
  assert.equal(head?.lastBlockAt, "2026-12-10T04:17:00.000Z");
  assert.equal(head?.halted, undefined);
});

test("a time in the future is ignored: it would hide a halt, or break the answer when absurd", async () => {
  assert.equal((await read("HARMONY", [-48, 300, 300, 300])).head?.halted, true);
  assert.equal((await read("HARMONY", [-1e12])).head, null);
});

test("late nodes do not halt a live chain when its good nodes are silent: they stopped at different blocks", async () => {
  const { head } = await read("HARMONY", [300, 290, null]);
  assert.equal(head?.lastBlockAt, "2026-12-10T14:17:00.000Z");
  assert.equal(head?.halted, undefined);
  assert.equal((await read("HARMONY", [2600, 300, 300, 300])).head?.halted, true, "a node left further behind does not hide a halt");
});

test("two nodes stopped at the same block prove nothing when most nodes are silent (missed upgrade)", async () => {
  assert.equal((await read("HARMONY", [300, 300])).head?.halted, undefined);
  assert.equal((await read("ZETACHAIN", [300, 300])).head?.halted, true, "both nodes of a chain that has two");
});

test("each node gets two seconds and the scan's cancellation, and a failure is never thrown", async () => {
  const signal = AbortSignal.abort();
  const seen: unknown[] = [];
  const rpc = { call: async (_endpoint: string, _method: string, _params: unknown, opts: unknown) => { seen.push(opts); throw new Error("aborted"); } };
  assert.equal(await readChainHead("HARMONY", { rpc: rpc as never, signal, now: NOW }), null);
  assert.ok(seen.length > 1);
  for (const opts of seen) assert.deepEqual(opts, { signal, timeoutMs: 2000 });
});

test("no readable block, a zero timestamp or a non-EVM chain gives nothing", async () => {
  assert.equal((await read("HARMONY", [])).head, null);
  assert.equal((await read("HARMONY", [NOW / HOUR, NOW / HOUR])).head, null);
  assert.deepEqual(await read("SOLANA", [0]), { head: null, calls: 0 });
  assert.equal((await read("NO_SUCH_CHAIN", [0])).head, null);
});
