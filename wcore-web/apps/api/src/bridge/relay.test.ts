import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { createRelayAdapter, RELAY_INDICATIVE_USER, RELAY_NO_ROUTE_CODES } from "./relay.js";
import { reply } from "./test-support.js";

// Written from the documented schema, never seen from the live API (it needs a key).
const fx = JSON.parse(readFileSync(new URL("./fixtures/relay-quote-v3.documented.json", import.meta.url), "utf8"));
const ZERO = "0x0000000000000000000000000000000000000000";
const req = { fromChainId: 8453, toChainId: 10, fromToken: ZERO, toToken: ZERO, amountRaw: "10000000000000000" };
const signal = () => new AbortController().signal;
const run = (fetch: typeof globalThis.fetch, apiKey?: string) => createRelayAdapter({ fetch, apiKey }).quote(req, signal());

test("relay without key is disabled and calls nothing for quotes", async () => {
  const f = reply(200, {});
  assert.equal((await run(f)).status, "disabled");
  assert.equal(f.count(), 0);
  assert.equal(createRelayAdapter({ fetch: f, apiKey: undefined }).enabled, false);
});

test("relay asks an indicative quote with the neutral user and no app fee", async () => {
  const f = reply(200, fx);
  await run(f, "K");
  assert.equal(f.url(), "https://api.relay.link/quote/v3");
  assert.deepEqual(f.body(), {
    user: RELAY_INDICATIVE_USER,
    originChainId: 8453,
    destinationChainId: 10,
    originCurrency: ZERO,
    destinationCurrency: ZERO,
    amount: req.amountRaw,
    tradeType: "EXACT_INPUT",
    indicativeQuote: true,
  });
  assert.equal(f.headers()["x-api-key"], "K");
});

test("relay maps the documented response", async () => {
  const route = (await run(reply(200, fx), "K")).routes[0]!;
  assert.equal(route.routeId, fx.requestId);
  assert.equal(route.toAmountRaw, fx.details.currencyOut.amount);
  assert.equal(route.toAmountMinRaw, fx.details.currencyOut.minimumAmount);
  assert.equal(route.gasUsd, Number(fx.originGas.amountUsd));
  assert.equal(route.etaSec, fx.details.timeEstimate);
  assert.deepEqual(route.fees.map((x) => x.amountUsd), [0.021, 0.006]);
  assert.ok(route.fees.every((x) => x.included === null));
});

test("relay fails closed on a missing or zero amount", async () => {
  for (const value of [undefined, "abc", "0"]) {
    const bad = structuredClone(fx);
    bad.details.currencyOut.minimumAmount = value;
    assert.deepEqual(await run(reply(200, bad), "K"), { provider: "relay", status: "unavailable", routes: [] });
  }
});

test("relay tells errors apart by errorCode", async () => {
  for (const errorCode of RELAY_NO_ROUTE_CODES) assert.equal((await run(reply(400, { errorCode, message: "x" }), "K")).status, "no_route");
  assert.equal((await run(reply(429, {}), "K")).status, "quota");
  for (const [status, errorCode] of [[401, "UNAUTHORIZED_QUOTE"], [400, "INVALID_REQUEST_PARAMS"], [400, "ROUTE_TEMPORARILY_RESTRICTED"], [500, "X"]] as const) {
    assert.equal((await run(reply(status, { errorCode, message: "x" }), "K")).status, "unavailable");
  }
  assert.equal((await run(reply(502, "<html>"), "K")).status, "unavailable");
});

test("relay never echoes the key", async () => {
  const boom = (async () => { throw new Error("SECRET-K"); }) as typeof fetch;
  assert.doesNotMatch(JSON.stringify([await run(reply(200, fx), "SECRET-K"), await run(boom, "SECRET-K")]), /SECRET-K/);
});

test("relay lists chains and skips disabled ones", async () => {
  const f = reply(200, { chains: [{ id: 1, name: "ethereum" }, { id: 2, name: "x", disabled: true }] });
  assert.deepEqual([...(await createRelayAdapter({ fetch: f, apiKey: undefined }).listChains(signal()))], [[1, "ethereum"]]);
  await assert.rejects(createRelayAdapter({ fetch: reply(500, {}), apiKey: undefined }).listChains(signal()));
});

test("relay lists the default tokens of one chain", async () => {
  const f = reply(200, [{ symbol: "USDC", address: "0x3", decimals: 6 }, { symbol: "ETH", address: ZERO, decimals: 18 }]);
  const tokens = await createRelayAdapter({ fetch: f, apiKey: undefined }).listTokens(8453, signal());
  assert.deepEqual(f.body(), { chainIds: [8453], defaultList: true, limit: 100 });
  assert.deepEqual(tokens.map((t) => t.symbol), ["ETH", "USDC"]);
});
