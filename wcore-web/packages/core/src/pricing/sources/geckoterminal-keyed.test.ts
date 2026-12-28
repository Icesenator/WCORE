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
  assert.equal(seen.length, 6);
  for (const call of seen.filter((c) => c.key !== null)) {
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
  assert.equal(seen.length, 8);
});

test("a refusal from the keyed address records no refusal of the token", async () => {
  markers.length = 0;
  const { fetchImpl } = spy();
  await make(fetchImpl, { demoKey: "fake-key", demoCallsPerHour: 10 }).getTokenPriceUsd(token(true));
  assert.deepEqual(markers, []);
});

for (const failure of [401, 404, 429, 500, "network"] as const) {
  test(`a keyed call that fails (${failure}) is asked again on the public address, whose answer counts`, async () => {
    markers.length = 0;
    const seen: Seen[] = [];
    const fetchImpl = (async (input: string, init?: RequestInit) => {
      const key = new Headers(init?.headers).get("x-cg-demo-api-key");
      seen.push({ url: String(input), key });
      if (key && failure === "network") throw new Error("cut");
      return new Response("", { status: key && failure !== "network" ? failure : 429 });
    }) as unknown as typeof fetch;
    await make(fetchImpl, { demoKey: "fake-key", demoCallsPerHour: 10 }).getTokenPriceUsd(token(true));
    assert.equal(seen.filter((call) => call.key !== null).length, 3);
    assert.equal(seen.filter((call) => call.url.startsWith("https://api.geckoterminal.com/")).length, 3);
    assert.deepEqual(markers, []);
  });
}

const simplePrice = () => Response.json({ data: { attributes: { token_prices: { [`0x${"1".repeat(40)}`]: "2" } } } });

test("a keyed answer that reads well is used and the public address is not asked", async () => {
  const seen: Seen[] = [];
  const fetchImpl = (async (input: string, init?: RequestInit) => {
    seen.push({ url: String(input), key: new Headers(init?.headers).get("x-cg-demo-api-key") });
    return simplePrice();
  }) as unknown as typeof fetch;
  await make(fetchImpl, { demoKey: "fake-key", demoCallsPerHour: 10 }).getTokenPriceUsd(token(true));
  assert.ok(seen.length > 0);
  assert.equal(seen.filter((call) => call.key === null).length, 0);
});

for (const broken of ["not json", "interrupted"] as const) {
  test(`a keyed answer whose body is ${broken} is asked again on the public address`, async () => {
    const seen: Seen[] = [];
    const fetchImpl = (async (input: string, init?: RequestInit) => {
      const key = new Headers(init?.headers).get("x-cg-demo-api-key");
      seen.push({ url: String(input), key });
      if (!key) return new Response("", { status: 429 });
      const body = broken === "not json" ? "<html>busy</html>" : new ReadableStream({ start: (c) => c.error(new Error("cut")) });
      return new Response(body, { status: 200 });
    }) as unknown as typeof fetch;
    await make(fetchImpl, { demoKey: "fake-key", demoCallsPerHour: 10 }).getTokenPriceUsd(token(true));
    assert.equal(seen.filter((call) => call.key === null).length, 3);
  });
}

test("a spent public allowance does not stop the keyed calls", async () => {
  const { seen, fetchImpl } = spy();
  const source = new GeckoTerminalPriceSource(cache, fetchImpl, { maxCallsPerWindow: 0, demoKey: "fake-key", demoCallsPerHour: 10 });
  await source.getTokenPriceUsd(token(true));
  assert.equal(seen.length, 3, "the three keyed calls leave");
  assert.ok(seen.every((call) => call.key === "fake-key"));
});
