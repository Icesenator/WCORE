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
  const f = reply(200, [{ symbol: "USDC", address: `0x${"3".repeat(40)}`, decimals: 6 }, { symbol: "ETH", address: ZERO, decimals: 18 }]);
  const tokens = await createRelayAdapter({ fetch: f, apiKey: undefined }).listTokens(8453, signal());
  assert.deepEqual(f.body(), { chainIds: [8453], defaultList: true, limit: 100 });
  assert.deepEqual(tokens.map((t) => t.symbol), ["USDC", "ETH"]);
});

// ---- Lot 2: executable quotes and status ------------------------------------------------------------------

const USER = "0x000000000000000000000000000000000000dEaD";
const USDC_BASE = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const loadFx = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const ethReq = { fromChainId: 8453, toChainId: 42161, fromToken: ZERO, toToken: ZERO, amountRaw: "10000000000000000", user: USER };
const usdcReq = { fromChainId: 8453, toChainId: 42161, fromToken: USDC_BASE, toToken: "0xaf88d065e77c8cc2239327c5edb3a432268e5831", amountRaw: "10000000", user: USER };
const down = (message: string) => (async () => { throw new Error(message); }) as typeof fetch;
const prep = (fetch: typeof globalThis.fetch, request: typeof ethReq & { fee?: { bps: number; collector: string } | null }, apiKey: string | null = "k") =>
  createRelayAdapter({ fetch, apiKey: apiKey ?? undefined }).prepare(request, new AbortController().signal);

test("relay prepares real quotes from the documented v3 layout", async () => {
  const f = reply(200, loadFx("relay-quote-v3.usdc.converted.json"));
  const out = await prep(f, usdcReq);
  assert.equal(out.status, "ok");
  if (out.status !== "ok") return;
  assert.deepEqual(out.prepared.steps.map((s) => [s.id, s.items, s.depositAddress, s.tx?.chainId]), [["approve", 1, false, 8453], ["deposit", 1, false, 8453]]);
  // tracking follows the order id the deposit commits to, not the id the provider returns beside it
  assert.equal(out.prepared.requestId, loadFx("relay-quote-v3.usdc.converted.json").protocol.v2.orderId);
  assert.notEqual(out.prepared.requestId, loadFx("relay-quote-v3.usdc.converted.json").requestId);
  assert.equal(out.prepared.relayOrder?.orderId, out.prepared.requestId);
  assert.equal(out.prepared.wcoreFee, null);
  const sent = f.body();
  assert.equal(f.url(), "https://api.relay.link/quote/v3");
  assert.equal(sent.user, USER);
  assert.equal(sent.recipient, USER);
  assert.equal(sent.refundTo, USER);
  assert.equal(sent.explicitDeposit, true);
  assert.equal(sent.includeProtocolData, true);
  assert.equal("indicativeQuote" in sent, false);
  assert.equal("appFees" in sent, false);
  assert.equal(f.headers()["x-api-key"], "k");
  const native = await prep(reply(200, loadFx("relay-quote-v3.eth.converted.json")), ethReq);
  assert.equal(native.status, "ok");
  if (native.status === "ok") assert.ok(native.prepared.nativePriceUsd !== null && native.prepared.nativePriceUsd > 100);
});

test("relay sends appFees only with a configured fee and collector", async () => {
  const f = reply(200, loadFx("relay-quote-v3.eth.converted.json"));
  const out = await prep(f, ethReq, "k");
  assert.equal("appFees" in f.body(), false);
  assert.equal(out.status, "ok");
  const g = reply(200, loadFx("relay-quote-v3.eth.converted.json"));
  const fee = await prep(g, { ...ethReq, fee: { bps: 50, collector: "0x000000000000000000000000000000000000beef" } });
  assert.deepEqual(g.body().appFees, [{ recipient: "0x000000000000000000000000000000000000beef", fee: "50" }]);
  assert.equal(fee.status === "ok" && fee.prepared.wcoreFee?.bps, 50);
});

test("relay without a key does not prepare, and does not call the network", async () => {
  const f = reply(200, {});
  assert.deepEqual(await prep(f, ethReq, null), { status: "unsupported" });
  assert.equal(f.count(), 0);
});

test("relay drops a quote made for another sender or recipient, and unreadable ones", async () => {
  for (const key of ["sender", "recipient"] as const) {
    const bad = loadFx("relay-quote-v3.eth.converted.json");
    bad.details[key] = "0x000000000000000000000000000000000000bEEF";
    assert.deepEqual(await prep(reply(200, bad), ethReq), { status: "unavailable" });
  }
  const noSteps = loadFx("relay-quote-v3.eth.converted.json");
  delete noSteps.steps;
  assert.deepEqual(await prep(reply(200, noSteps), ethReq), { status: "unavailable" });
  assert.deepEqual(await prep(reply(200, "not json"), ethReq), { status: "unavailable" });
});

test("relay drops a quote that carries no protocol order (nothing would bind the minimum and the recipient)", async () => {
  for (const change of [(q: any) => { delete q.protocol; }, (q: any) => { delete q.protocol.v2.orderData; }, (q: any) => { q.protocol.v2.orderId = "0x12"; }, (q: any) => { q.protocol.v2.orderData = "text"; }]) {
    const bad = loadFx("relay-quote-v3.eth.converted.json");
    change(bad);
    assert.deepEqual(await prep(reply(200, bad), ethReq), { status: "unavailable" });
  }
});

test("relay drops a quote whose chains, tokens or sent amount are not what was asked", async () => {
  const mutate = (change: (d: any) => void) => {
    const bad = loadFx("relay-quote-v3.eth.converted.json");
    change(bad.details);
    return bad;
  };
  const cases: Array<(d: any) => void> = [
    (d) => { d.currencyOut.currency.chainId = 137; },
    (d) => { d.currencyOut.currency.address = "0x000000000000000000000000000000000000bEEF"; },
    (d) => { d.currencyIn.currency.chainId = 1; },
    (d) => { d.currencyIn.currency.address = "0x000000000000000000000000000000000000bEEF"; },
    (d) => { d.currencyIn.amount = "1"; },
    (d) => { delete d.currencyOut; },
  ];
  for (const change of cases) assert.deepEqual(await prep(reply(200, mutate(change)), ethReq), { status: "unavailable" });
  // the unchanged answer is still accepted
  assert.equal((await prep(reply(200, loadFx("relay-quote-v3.eth.converted.json")), ethReq)).status, "ok");
});

test("relay keeps a deposit address and a two-item step visible so the check can refuse them", async () => {
  const quote = loadFx("relay-quote-v3.eth.converted.json");
  quote.steps[0].depositAddress = { address: "0x000000000000000000000000000000000000beef" };
  let out = await prep(reply(200, quote), ethReq);
  assert.equal(out.status === "ok" && out.prepared.steps[0]!.depositAddress, true);
  const items = loadFx("relay-quote-v3.eth.converted.json");
  items.steps[0] = { id: "deposit", kind: "transaction", items: [{ data: items.steps[0].data }, { data: items.steps[0].data }] };
  out = await prep(reply(200, items), ethReq);
  assert.equal(out.status === "ok" && out.prepared.steps[0]!.items, 2);
});

test("relay prepare statuses and error codes", async () => {
  assert.deepEqual(await prep(reply(429, {}), ethReq), { status: "quota" });
  assert.deepEqual(await prep(reply(400, { errorCode: "NO_SWAP_ROUTES_FOUND" }), ethReq), { status: "no_route" });
  assert.deepEqual(await prep(reply(400, { errorCode: "SOMETHING" }), ethReq), { status: "unavailable" });
  assert.deepEqual(await prep(down("boom"), ethReq), { status: "unavailable" });
});

const ORDER_ID = "0x" + "12".repeat(32);
/** `GET /requests/v2?orderId=` shaped like the documented answer: the request of that order, its status, its out transactions. */
const relayStatus = (body: { status?: unknown; txHashes?: unknown[] }, status = 200, f = reply(status, body.status === undefined && !body.txHashes ? body : { requests: [{ status: body.status, data: { outTxs: (body.txHashes ?? []).map((txHash) => ({ txHash })) } }] })) =>
  createRelayAdapter({ fetch: f, apiKey: "k" }).status({ fromChainId: 8453, toChainId: 42161, requestId: ORDER_ID }, new AbortController().signal);

test("relay status is read by the order id the deposit committed to", async () => {
  const f = reply(200, { requests: [] });
  assert.equal((await relayStatus({}, 200, f)).state, "unknown");
  assert.equal(f.url(), `https://api.relay.link/requests/v2?orderId=${ORDER_ID}`);
  assert.equal(f.headers()["x-api-key"], "k");
});

test("relay status: success needs the destination hash", async () => {
  const dest = "0x" + "ef".repeat(32);
  assert.deepEqual(await relayStatus({ status: "success", txHashes: [dest] }), { state: "completed", destTxHash: dest });
  assert.equal((await relayStatus({ status: "success", txHashes: [] })).state, "unknown");
  assert.equal((await relayStatus({ status: "success" })).state, "unknown");
  assert.equal((await relayStatus({ status: "refund" })).state, "refunded");
  assert.equal((await relayStatus({ status: "failure" })).state, "failed");
  for (const s of ["waiting", "depositing", "pending", "submitted"]) assert.equal((await relayStatus({ status: s })).state, "pending", s);
  assert.equal((await relayStatus({ status: "unknown" })).state, "unknown");
  assert.equal((await relayStatus({}, 500)).state, "unknown");
});
