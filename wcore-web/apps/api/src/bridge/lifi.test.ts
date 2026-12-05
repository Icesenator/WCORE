import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { createLifiAdapter } from "./lifi.js";
import { reply } from "./test-support.js";

const fx = JSON.parse(readFileSync(new URL("./fixtures/lifi-routes.json", import.meta.url), "utf8"));
const ZERO = "0x0000000000000000000000000000000000000000";
const req = { fromChainId: 8453, toChainId: 10, fromToken: ZERO, toToken: ZERO, amountRaw: "10000000000000000" };
const signal = () => new AbortController().signal;
const run = (fetch: typeof globalThis.fetch, apiKey?: string) => createLifiAdapter({ fetch, apiKey }).quote(req, signal());
const down = (message: string) => (async () => { throw new Error(message); }) as typeof fetch;

test("lifi maps a recorded route", async () => {
  const r = await run(reply(200, fx));
  assert.equal(r.status, "ok");
  assert.equal(r.routes[0]!.toAmountRaw, fx.routes[0].toAmount);
  assert.equal(r.routes[0]!.toAmountMinRaw, fx.routes[0].toAmountMin);
  assert.equal(r.routes[0]!.gasUsd, Number(fx.routes[0].gasCostUSD));
  assert.equal(r.routes[0]!.tool, fx.routes[0].steps[0].tool);
  assert.equal(r.routes[0]!.etaSec, fx.routes[0].steps[0].estimate.executionDuration);
  assert.ok(r.routes[0]!.fees.length > 0 && r.routes[0]!.fees.every((f) => typeof f.included === "boolean"));
});

test("lifi sends no user address and no fee", async () => {
  const f = reply(200, fx);
  await run(f);
  assert.deepEqual(Object.keys(f.body()).sort(), ["fromAmount", "fromChainId", "fromTokenAddress", "toChainId", "toTokenAddress"]);
  assert.equal("x-lifi-api-key" in f.headers(), false);
});

test("lifi drops a route without a valid minimum", async () => {
  for (const min of [undefined, "abc", "0"]) {
    const bad = structuredClone(fx);
    bad.routes = [bad.routes[0]];
    bad.routes[0].steps[0].estimate.toAmountMin = min;
    assert.deepEqual(await run(reply(200, bad)), { provider: "lifi", status: "unavailable", routes: [] });
  }
});

test("lifi drops a route made of several transactions", async () => {
  const two = structuredClone(fx);
  two.routes = [two.routes[0]];
  two.routes[0].steps.push(two.routes[0].steps[0]);
  // A normal answer WCORE does not offer: not a provider failure, so no "try again".
  assert.equal((await run(reply(200, two))).status, "no_route");
});

test("lifi tells no_route, quota and unavailable apart", async () => {
  assert.equal((await run(reply(200, { routes: [] }))).status, "no_route");
  assert.equal((await run(reply(429, {}))).status, "quota");
  for (const f of [reply(500, {}), reply(200, "not json"), reply(200, {}), down("down")]) {
    assert.equal((await run(f)).status, "unavailable");
  }
});

test("lifi never echoes the key", async () => {
  const f = reply(200, fx);
  const ok = await run(f, "SECRET-K");
  assert.equal(f.headers()["x-lifi-api-key"], "SECRET-K");
  const ko = await run(down("SECRET-K"), "SECRET-K");
  assert.doesNotMatch(JSON.stringify([ok, ko]), /SECRET-K/);
});

test("lifi lists EVM chains", async () => {
  const f = reply(200, { chains: [{ id: 8453, key: "bas" }, { id: "x" }, { id: 10, key: "opt" }] });
  assert.deepEqual([...(await createLifiAdapter({ fetch: f, apiKey: undefined }).listChains(signal()))], [[8453, "bas"], [10, "opt"]]);
  await assert.rejects(createLifiAdapter({ fetch: reply(500, {}), apiKey: undefined }).listChains(signal()));
});

test("lifi lists tokens with the native one and the main stables first", async () => {
  const t = (symbol: string, address: string, decimals = 18) => ({ symbol, address, decimals });
  const f = reply(200, { tokens: { "8453": [t("AAA", "0x1"), t("DAI", "0x2"), t("USDC", "0x3", 6), t("ETH", ZERO), t("USDT", "0x4", 6), { symbol: "BAD", address: "0x5" }] } });
  const tokens = await createLifiAdapter({ fetch: f, apiKey: undefined }).listTokens(8453, signal());
  assert.deepEqual(tokens.map((x) => x.symbol), ["ETH", "USDC", "USDT", "DAI", "AAA"]);
  assert.deepEqual(tokens[0], { address: ZERO, symbol: "ETH", decimals: 18, native: true });
});
