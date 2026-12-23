// Run: node --import tsx --test packages/core/src/tokens/log-discovery.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { TRANSFER_EVENT_TOPIC } from "./abi.js";
import { discoverTokensByTransferLogs, topicForAddress } from "./log-discovery.js";

const OWNER = "0xd8da6bf26964af9d7eed9e03e53415d37aa96045";
const TOKEN_A = "0x1111111111111111111111111111111111111111";
const TOKEN_B = "0x2222222222222222222222222222222222222222";

test("topicForAddress pads an EVM address for indexed topics", () => {
  assert.equal(topicForAddress(OWNER), "0x000000000000000000000000d8da6bf26964af9d7eed9e03e53415d37aa96045");
});

test("discoverTokensByTransferLogs deduplicates from/to Transfer logs", async () => {
  const calls: unknown[][] = [];
  const dispatcher = {
    async run<T>(_endpoints: ReadonlyArray<string>, call: (endpoint: string) => Promise<T>) {
      const value = await call("https://rpc.example");
      return { consensus: true, value, votes: 1, total: 1, attempts: [] };
    },
  };
  const rpc = {
    async call(_endpoint: string, method: string, params: unknown[]): Promise<unknown> {
      assert.equal(method, "eth_getLogs");
      calls.push(params);
      return [
        { address: TOKEN_A, topics: [TRANSFER_EVENT_TOPIC, topicForAddress(OWNER), topicForAddress("0x0000000000000000000000000000000000000001")] },
        { address: TOKEN_A, topics: [TRANSFER_EVENT_TOPIC, topicForAddress("0x0000000000000000000000000000000000000002"), topicForAddress(OWNER)] },
        { address: TOKEN_B, topics: [TRANSFER_EVENT_TOPIC, topicForAddress("0x0000000000000000000000000000000000000003"), topicForAddress(OWNER)] },
      ];
    },
  };

  const result = await discoverTokensByTransferLogs({
    address: OWNER,
    endpoints: ["https://rpc.example"],
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    fromBlock: "0x1",
    toBlock: "0x2",
  });

  assert.deepEqual(result.contracts, [TOKEN_A, TOKEN_B]);
  assert.deepEqual(result.errors, []);
  assert.equal(calls.length, 2, "from and to filters should be queried");
});

test("discoverTokensByTransferLogs returns non-blocking errors on RPC failure", async () => {
  const dispatcher = {
    async run() {
      return { consensus: false, value: null, votes: 0, total: 1, attempts: [] };
    },
  };

  const result = await discoverTokensByTransferLogs({
    address: OWNER,
    endpoints: ["https://rpc.example"],
    dispatcher: dispatcher as never,
    rpc: {} as never,
  });

  assert.deepEqual(result.contracts, []);
  assert.equal(result.errors.length, 2);
});

test("discoverTokensByTransferLogs queries from/to directions concurrently", async () => {
  let active = 0;
  let maxActive = 0;
  const dispatcher = {
    async run<T>(_endpoints: ReadonlyArray<string>, call: (endpoint: string) => Promise<T>) {
      const value = await call("https://rpc.example");
      return { consensus: true, value, votes: 1, total: 1, attempts: [] };
    },
  };
  const rpc = {
    async call(): Promise<unknown> {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active--;
      return [];
    },
  };

  await discoverTokensByTransferLogs({
    address: OWNER,
    endpoints: ["https://rpc.example"],
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    fromBlock: "0x1",
    toBlock: "0x2",
  });

  assert.equal(maxActive, 2);
});

function countingDiscovery() {
  const ranges: Array<[string, string]> = [];
  const dispatcher = {
    async run<T>(_endpoints: ReadonlyArray<string>, call: (endpoint: string) => Promise<T>) {
      const value = await call("https://rpc.example");
      return { consensus: true, value, votes: 1, total: 1, attempts: [] };
    },
  };
  const rpc = {
    async call(_endpoint: string, _method: string, params: unknown[]): Promise<unknown> {
      const filter = params[0] as { fromBlock: string; toBlock: string };
      ranges.push([filter.fromBlock, filter.toBlock]);
      ranges.sort((a, b) => parseInt(a[0], 16) - parseInt(b[0], 16)); // the newest chunk is asked first
      return [];
    },
  };
  return { ranges, dispatcher: dispatcher as never, rpc: rpc as never };
}

test("a 500,000-block window is split into 10,000-block chunks, its last block included", async () => {
  const d = countingDiscovery();
  await discoverTokensByTransferLogs({ address: OWNER, endpoints: ["https://rpc.example"], dispatcher: d.dispatcher, rpc: d.rpc, fromBlock: "0x0", toBlock: `0x${(500_000).toString(16)}`, maxBlockRange: 10_000, maxChunksPerDirection: 100 });
  // 0..500,000 is 500,001 blocks: 50 full chunks plus one block, at the old end. The old loop skipped the last block.
  assert.equal(d.ranges.length, 2 * 51);
  assert.deepEqual([d.ranges[0], d.ranges.at(-1)], [["0x0", "0x0"], ["0x77a11", "0x7a120"]]);
});

test("a range one block larger than the chunk is split: nodes count both bounds", async () => {
  const d = countingDiscovery();
  await discoverTokensByTransferLogs({ address: OWNER, endpoints: ["https://rpc.example"], dispatcher: d.dispatcher, rpc: d.rpc, fromBlock: "0x1", toBlock: `0x${(5_001).toString(16)}`, maxBlockRange: 5_000 });
  assert.deepEqual([d.ranges[0], d.ranges.at(-1)], [["0x1", "0x1"], ["0x2", "0x1389"]]);
  assert.equal(d.ranges.length, 2 * 2);
});

test("a chain chunk size lets an RPC that serves the whole range answer in one call per direction", async () => {
  const d = countingDiscovery();
  await discoverTokensByTransferLogs({ address: OWNER, endpoints: ["https://rpc.example"], dispatcher: d.dispatcher, rpc: d.rpc, fromBlock: "0x0", toBlock: `0x${(500_000).toString(16)}`, maxBlockRange: 1_000_000 });
  assert.deepEqual(d.ranges, [["0x0", "0x7a120"], ["0x0", "0x7a120"]]);
});

test("chunks cover the whole window without gaps or overlaps for any chunk size", async () => {
  const d = countingDiscovery();
  await discoverTokensByTransferLogs({ address: OWNER, endpoints: ["https://rpc.example"], dispatcher: d.dispatcher, rpc: d.rpc, fromBlock: "0x64", toBlock: `0x${(1_000_099).toString(16)}`, maxBlockRange: 300_000 });
  // Both directions read the same chunks.
  const one = [...new Set(d.ranges.map(String))].map((r) => r.split(",").map((hex) => parseInt(hex, 16)));
  assert.equal(d.ranges.length, 2 * one.length);
  assert.equal(one[0][0], 100);
  assert.equal(one.at(-1)![1], 1_000_099);
  for (let i = 1; i < one.length; i++) assert.equal(one[i][0], one[i - 1][1] + 1);
});

test("discoverTokensByTransferLogs stops with the scan", async () => {
  const scan = new AbortController();
  const signals: Array<AbortSignal | undefined> = [];
  const rpc = { async call(_e: string, _m: string, _p: unknown[], opts?: { signal?: AbortSignal }) { signals.push(opts?.signal); scan.abort(); throw new Error("aborted"); } };
  const result = await discoverTokensByTransferLogs({
    address: OWNER, endpoints: ["https://a.example", "https://b.example", "https://c.example"], dispatcher: {} as never, rpc: rpc as never,
    fromBlock: "0x1", toBlock: "0x64", maxBlockRange: 10, maxChunksPerDirection: 10, signal: scan.signal,
  });
  assert.ok(signals.length <= 4, `${signals.length} calls`);
  assert.ok(signals.every((signal) => signal === scan.signal));
  assert.equal(result.coverage?.complete, false);
});
