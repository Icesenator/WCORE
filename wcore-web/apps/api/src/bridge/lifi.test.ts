import { rankBridgeTokens } from "./tokens.js";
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

const at = (digit: string) => `0x${digit.repeat(40)}`;

test("lifi lists the readable token rows only", async () => {
  const t = (symbol: string, address: string, decimals = 18) => ({ symbol, address, decimals });
  const rows = [t("AAA", at("1")), t("ETH", ZERO), { symbol: "BAD", address: at("5") }, t("SHORT", "0x1"), t("HUGE", at("6"), 5000), t("L".repeat(200), at("7"))];
  const tokens = await createLifiAdapter({ fetch: reply(200, { tokens: { "8453": rows } }), apiKey: undefined }).listTokens(8453, signal());
  assert.deepEqual(tokens, [{ address: at("1"), symbol: "AAA", decimals: 18, native: false }, { address: ZERO, symbol: "ETH", decimals: 18, native: true }]);
});

test("a ticker alone never puts a token ahead of the contract WCORE knows", () => {
  const t = (symbol: string, address: string) => ({ symbol, address, decimals: 6, native: address === ZERO });
  const list = rankBridgeTokens([t("AAA", at("1")), t("USDC", at("2")), t("USDC", at("3")), t("DAI", at("4")), t("ETH", ZERO)], new Set([at("3")]));
  assert.deepEqual(list.map((x) => [x.symbol, x.address, x.verified]), [
    ["ETH", ZERO, true], ["USDC", at("3"), true], ["USDC", at("2"), false], ["DAI", at("4"), false], ["AAA", at("1"), false],
  ]);
});

// ---- Lot 2: executable quotes and status ------------------------------------------------------------------

const USER = "0x000000000000000000000000000000000000dEaD";
const USDC_BASE = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const ethReq = { fromChainId: 8453, toChainId: 42161, fromToken: ZERO, toToken: ZERO, amountRaw: "10000000000000000", user: USER };
const usdcReq = { fromChainId: 8453, toChainId: 42161, fromToken: USDC_BASE, toToken: "0xaf88d065e77c8cc2239327c5edb3a432268e5831", amountRaw: "10000000", user: USER };
const prepare = (fetch: typeof globalThis.fetch, request: typeof ethReq & { tool?: string; fee?: { bps: number; collector: null } | null; integrator?: string }) =>
  createLifiAdapter({ fetch, apiKey: undefined }).prepare(request, signal());

test("lifi prepares a real native quote", async () => {
  const f = reply(200, fixture("lifi-quote-eth.json"));
  const out = await prepare(f, ethReq);
  assert.equal(out.status, "ok");
  if (out.status !== "ok") return;
  assert.equal(out.prepared.steps.length, 1);
  assert.equal(out.prepared.announcedNativeFeeRaw, "0");
  assert.equal(out.prepared.includedFeesRaw, "27250000000000");
  assert.equal(out.prepared.nativePriceUsd, 1407.41);
  assert.equal(out.prepared.steps[0]!.tx!.value, "10000000000000000");
  const url = new URL(f.url());
  assert.equal(url.pathname, "/v1/quote");
  assert.equal(url.searchParams.get("fromAddress"), USER);
  assert.equal(url.searchParams.get("toAddress"), USER);
  // lot 2 without a WCORE fee: no fee, no integrator
  assert.equal(url.searchParams.has("fee") || url.searchParams.has("integrator"), false);
});

test("lifi token quote carries the approval address of its contract", async () => {
  const out = await prepare(reply(200, fixture("lifi-quote-usdc.json")), usdcReq);
  assert.equal(out.status, "ok");
  if (out.status === "ok") assert.equal(out.prepared.approvalAddress, "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE");
});

test("lifi restricts the bridge to the route the user looked at, and sends a fee only when configured", async () => {
  const f = reply(200, fixture("lifi-quote-eth.json"));
  await prepare(f, { ...ethReq, tool: "layerswap", fee: { bps: 50, collector: null }, integrator: "wcore" });
  const url = new URL(f.url());
  assert.equal(url.searchParams.get("allowBridges"), "layerswap");
  assert.equal(url.searchParams.get("fee"), "0.005");
  assert.equal(url.searchParams.get("integrator"), "wcore");
  // a fee without an integrator is not sent
  const g = reply(200, fixture("lifi-quote-eth.json"));
  await prepare(g, { ...ethReq, fee: { bps: 50, collector: null } });
  assert.equal(new URL(g.url()).searchParams.has("fee"), false);
});

test("lifi drops a quote made for another sender, another amount or without a transaction", async () => {
  const other = fixture("lifi-quote-eth.json");
  other.transactionRequest.from = "0x000000000000000000000000000000000000bEEF";
  assert.deepEqual(await prepare(reply(200, other), ethReq), { status: "unavailable" });
  const amount = fixture("lifi-quote-eth.json");
  amount.action.fromAmount = "20000000000000000";
  assert.deepEqual(await prepare(reply(200, amount), ethReq), { status: "unavailable" });
  const none = fixture("lifi-quote-eth.json");
  delete none.transactionRequest;
  assert.deepEqual(await prepare(reply(200, none), ethReq), { status: "unavailable" });
  const nan = fixture("lifi-quote-eth.json");
  nan.estimate.toAmountMin = "abc";
  assert.deepEqual(await prepare(reply(200, nan), ethReq), { status: "unavailable" });
});

test("lifi prepare statuses: no route, quota, down, and no key in what is thrown", async () => {
  assert.deepEqual(await prepare(reply(404, { code: 1002 }), ethReq), { status: "no_route" });
  assert.deepEqual(await prepare(reply(429, {}), ethReq), { status: "quota" });
  assert.deepEqual(await prepare(reply(500, {}), ethReq), { status: "unavailable" });
  assert.deepEqual(await prepare(down("secret-header x-lifi-api-key"), ethReq), { status: "unavailable" });
});

const statusOf = (body: unknown, over: Partial<{ txHash: string; fromChainId: number }> = {}) =>
  createLifiAdapter({ fetch: reply(200, body), apiKey: undefined }).status({ fromChainId: 8453, toChainId: 42161, txHash: "0x" + "ab".repeat(32), ...over }, signal());
const sendingOf = (txHash = "0x" + "ab".repeat(32)) => ({ txHash, chainId: 8453 });

test("lifi status: terminal states need the provider's confirmation, and the right transaction", async () => {
  const dest = "0x" + "cd".repeat(32);
  assert.deepEqual(await statusOf({ sending: sendingOf(), status: "DONE", substatus: "COMPLETED", receiving: { txHash: dest } }), { state: "completed", destTxHash: dest });
  // DONE without a destination hash is not "completed"
  assert.equal((await statusOf({ sending: sendingOf(), status: "DONE", substatus: "COMPLETED" })).state, "unknown");
  assert.equal((await statusOf({ sending: sendingOf(), status: "DONE", substatus: "PARTIAL", receiving: { txHash: dest } })).state, "unknown");
  assert.equal((await statusOf({ sending: sendingOf(), status: "DONE", substatus: "REFUNDED" })).state, "refunded");
  assert.equal((await statusOf({ sending: sendingOf(), status: "FAILED" })).state, "failed");
  assert.equal((await statusOf({ sending: sendingOf(), status: "PENDING" })).state, "pending");
  assert.equal((await statusOf({ sending: sendingOf(), status: "INVALID" })).state, "unknown");
});

test("lifi status: a record about another transaction or chain is unknown", async () => {
  // the provider answers unrelated records for unknown hashes
  assert.equal((await statusOf({ sending: sendingOf("0x" + "11".repeat(32)), status: "DONE", substatus: "COMPLETED", receiving: { txHash: "0x" + "cd".repeat(32) } })).state, "unknown");
  assert.equal((await statusOf({ sending: { txHash: "0x" + "ab".repeat(32), chainId: 1 }, status: "DONE", substatus: "COMPLETED", receiving: { txHash: "0x" + "cd".repeat(32) } })).state, "unknown");
  assert.equal((await statusOf({ status: "DONE" })).state, "unknown");
  assert.equal((await createLifiAdapter({ fetch: reply(404, {}), apiKey: undefined }).status({ fromChainId: 8453, toChainId: 42161, txHash: "0x" + "ab".repeat(32) }, signal())).state, "unknown");
});
