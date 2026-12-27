import { test } from "node:test";
import assert from "node:assert/strict";
import { GeckoTerminalPriceSource } from "./geckoterminal.js";
import type { PricingToken } from "../types.js";

type Seen = { url: string; key: string | null };

function spy(status = 429) {
  const seen: Seen[] = [];
  const fetchImpl = (async (input: string, init?: RequestInit) => {
    seen.push({ url: String(input), key: new Headers(init?.headers).get("x-cg-demo-api-key") });
    return new Response("", { status });
  }) as unknown as typeof fetch;
  return { seen, fetchImpl };
}

const token = (vouched: boolean) => ({ chain: { key: "BASE" }, contract: `0x${"1".repeat(40)}`, symbol: "X", vouched }) as unknown as PricingToken;
const markers: unknown[] = [];
const cache = { getMarker: async () => null, setMarker: async (...args: unknown[]) => { markers.push(args); } } as never;
const make = (fetchImpl: typeof fetch, opts: { demoKey?: string; demoCallsPerHour?: number }) =>
  new GeckoTerminalPriceSource(cache, fetchImpl, { maxCallsPerWindow: 100, ...opts });

test("a token we vouch for is asked with the key, sent in a header and never in the address", async () => {
  const { seen, fetchImpl } = spy();
  await make(fetchImpl, { demoKey: "fake-key", demoCallsPerHour: 10 }).getTokenPriceUsd(token(true));
  assert.equal(seen.length, 3);
  for (const call of seen) {
    assert.ok(call.url.startsWith("https://api.coingecko.com/api/v3/onchain/"), call.url);
    assert.equal(call.key, "fake-key");
    assert.ok(!call.url.includes("fake-key"));
  }
});

test("a token nobody vouches for, or no key at all, keeps the public address without a header", async () => {
  for (const [vouched, demoKey] of [[false, "fake-key"], [true, ""]] as const) {
    const { seen, fetchImpl } = spy();
    await make(fetchImpl, { demoKey, demoCallsPerHour: 10 }).getTokenPriceUsd(token(vouched));
    assert.ok(seen.length > 0);
    for (const call of seen) {
      assert.ok(call.url.startsWith("https://api.geckoterminal.com/api/v2/"), call.url);
      assert.equal(call.key, null);
    }
  }
});

test("past the hourly allowance the calls go back to the public address", async () => {
  const { seen, fetchImpl } = spy();
  const source = make(fetchImpl, { demoKey: "fake-key", demoCallsPerHour: 2 });
  await source.getTokenPriceUsd(token(true));
  await source.getTokenPriceUsd(token(true));
  assert.equal(seen.filter((call) => call.key === "fake-key").length, 2);
  assert.equal(seen.length, 6);
});

test("a refusal from the keyed address records no refusal of the token", async () => {
  markers.length = 0;
  const { fetchImpl } = spy();
  await make(fetchImpl, { demoKey: "fake-key", demoCallsPerHour: 10 }).getTokenPriceUsd(token(true));
  assert.deepEqual(markers, []);
});
