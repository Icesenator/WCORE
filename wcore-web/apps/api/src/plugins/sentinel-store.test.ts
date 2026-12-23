// Run: node --import tsx --test apps/api/src/plugins/sentinel-store.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { exposuresForUser } from "./sentinel-store.js";

test("exposuresForUser picks the latest scan of each address before reading any result", async () => {
  const calls: Array<{ select: Record<string, unknown>; where: Record<string, unknown> }> = [];
  const db = { walletScan: { findMany: async (args: never) => {
    const call = args as unknown as (typeof calls)[number];
    calls.push(call);
    return call.select.result ? [{ result: { chains: [] } }] : [{ id: "s1" }, { id: "s2" }];
  } } };
  await exposuresForUser(db as never, "u1", ["BASE"]);
  assert.deepEqual(calls.map((call) => Object.keys(call.select)), [["id"], ["result"]]);
  assert.deepEqual(calls[1]!.where, { id: { in: ["s1", "s2"] } });
  calls.length = 0;
  await exposuresForUser({ walletScan: { findMany: async (args: never) => { calls.push(args); return []; } } } as never, "u1", ["BASE"]);
  assert.equal(calls.length, 1);
});
