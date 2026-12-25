import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { getRpcEndpoints } from "@wcore/core";
import { getChainbaseLocked, getChainbaseRpcEndpoints, getChainbaseStaking, isChainbaseContract } from "./chainbase-staking.js";

test("Chainbase staking uses project BASE RPC endpoints", () => {
  assert.deepEqual(getChainbaseRpcEndpoints(), getRpcEndpoints("BASE"));
});

test("API Docker image includes the Chainbase airdrop config next to compiled plugins", () => {
  const dockerfile = fs.readFileSync(path.resolve(import.meta.dirname, "../../Dockerfile.railway"), "utf8");
  assert.match(dockerfile, /chainbase-airdrop\.json/);
});

test("Chainbase locked call uses the verified getDelegationAmount selector", async () => {
  const previousFetch = globalThis.fetch;
  let data = "";
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}"));
    data = String(body.params?.[0]?.data || "");
    return new Response(JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: "0x" + (58_581_439_720_000_000_000n).toString(16),
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const locked = await getChainbaseLocked("0x17d518736Ee9341dcDc0A2498e013D33CFCDD080");
    assert.equal(data.slice(0, 10), "0x15c4642e");
    assert.equal(locked, 58.58143972);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("Chainbase staking becomes flex when every undelegate request is mature", async () => {
  const previousFetch = globalThis.fetch;
  const responses = [
    // getDelegationAmount(address)
    58_581_439_720_000_000_000n,
    // balanceOf(address) -> one delegation NFT
    1n,
    // tokenOfOwnerByIndex(address, 0) -> tokenId 42
    42n,
    // undelegateRequests(42) -> amount, unlockTime in the past
    [58_581_439_720_000_000_000n, 1_700_000_000n],
  ];
  // Several nodes are asked the same thing: each new question takes the next answer.
  const asked: string[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const { data } = JSON.parse(String(init?.body)).params[0];
    if (!asked.includes(data)) asked.push(data);
    const next = responses[asked.indexOf(data)];
    if (next === undefined) throw new Error("unexpected extra RPC call");
    const result = Array.isArray(next)
      ? "0x" + next.map((value) => value.toString(16).padStart(64, "0")).join("")
      : "0x" + next.toString(16).padStart(64, "0");
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const staking = await getChainbaseStaking("0x17d518736Ee9341dcDc0A2498e013D33CFCDD080");
    assert.equal(staking.locked, 58.58143972);
    assert.equal(staking.liquidityStatus, "flex");
    assert.equal(asked.length, responses.length);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("Chainbase locked amount is the one two nodes give alike", async () => {
  const previousFetch = globalThis.fetch;
  const nodes = getChainbaseRpcEndpoints().map((url) => new URL(url).href);
  let liars = 1;
  globalThis.fetch = (async (url: unknown) => {
    const wei = nodes.indexOf(new URL(String(url)).href) < liars ? 10n ** 30n + BigInt(nodes.indexOf(new URL(String(url)).href)) : 5n * 10n ** 18n;
    return Response.json({ jsonrpc: "2.0", id: 1, result: "0x" + wei.toString(16) });
  }) as typeof fetch;
  try {
    assert.equal(await getChainbaseLocked("0x" + "11".repeat(20)), 5);
    liars = nodes.length;
    await assert.rejects(getChainbaseLocked("0x" + "11".repeat(20)));
  } finally { globalThis.fetch = previousFetch; }
});

test("Chainbase staking keeps to one time budget, however many delegations the nodes tell of", async () => {
  const previousFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    calls++;
    const { data } = JSON.parse(String(init?.body)).params[0];
    await new Promise((resolve) => setTimeout(resolve, 20));
    if (init?.signal?.aborted) throw new Error("aborted");
    const words = data.startsWith("0x70a08231") ? [100n] : [1n, 1_700_000_000n];
    return Response.json({ jsonrpc: "2.0", id: 1, result: "0x" + words.map((w) => w.toString(16).padStart(64, "0")).join("") });
  }) as typeof fetch;
  try {
    const staking = await getChainbaseStaking("0x" + "11".repeat(20), 200);
    assert.equal(staking.liquidityStatus, "lock");
    assert.ok(calls < 40, `${calls} calls`);
  } finally { globalThis.fetch = previousFetch; }
});

test("the two Chainbase lines are told apart from tokens, whatever their case", () => {
  const lines = ["0x0297E997b56017164110f75F71ecd58dA823085B", "0x3f2061547174d206613bc70869a454c25f84a0df"];
  assert.deepEqual([...lines, "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"].filter(isChainbaseContract), lines);
});
