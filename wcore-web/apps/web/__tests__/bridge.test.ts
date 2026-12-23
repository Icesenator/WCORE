import { test } from "node:test";
import assert from "node:assert/strict";
import type { BridgeProviderResult, BridgeQuoteRequest } from "@wcore/shared";
import { formatReceived, minutesLabel, noKnownRoute, quoteKey, sameTicker, statusMessage, tokenLabel, visibleResults } from "../lib/bridge";

const usdc = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const other = "0x4200000000000000000000000000000000000006";
const a: BridgeQuoteRequest = { fromChainId: 8453, toChainId: 10, fromToken: usdc, toToken: usdc, amountRaw: "1" };
const b: BridgeQuoteRequest = { ...a, toChainId: 137 };
const res: BridgeProviderResult[] = [{ provider: "lifi", status: "no_route", routes: [] }];

test("a stale answer is never shown under a new pair", () => {
  const answer = { key: quoteKey(a), results: res };
  assert.deepEqual(visibleResults(b, answer), []);
  assert.deepEqual(visibleResults(a, answer), res);
  assert.deepEqual(visibleResults(null, answer), []);
  assert.deepEqual(visibleResults(a, null), []);
});

test("quoteKey changes with chain, token and amount", () => {
  for (const patch of [{ fromChainId: 1 }, { toChainId: 1 }, { fromToken: other }, { toToken: other }, { amountRaw: "2" }]) {
    assert.notEqual(quoteKey({ ...a, ...patch }), quoteKey(a));
  }
});

test("each status has its own message", () => {
  assert.equal(statusMessage("no_route"), "No route for this pair and amount");
  assert.equal(statusMessage("unavailable"), "Provider unavailable, try again");
  assert.equal(statusMessage("quota"), "Quote limit reached, try again later");
  assert.equal(statusMessage("disabled"), "Not enabled yet");
  assert.equal(statusMessage("unsupported"), "Chain not supported");
});

test("minutesLabel", () => assert.deepEqual([null, 40, 150].map(minutesLabel), ["—", "~40 s", "~3 min"]));

test("formatReceived truncates, never rounds up, never turns an amount into zero", () => {
  assert.equal(formatReceived("1999999999999999999", 18), "1.99999999");
  assert.equal(formatReceived("2500000", 6), "2.5");
  assert.equal(formatReceived("3000000", 6), "3");
  assert.equal(formatReceived("1", 18), "0.000000000000000001");
});

test("no known route is only claimed when the provider lists are up to date", () => {
  assert.equal(noKnownRoute(0, [], []), true);
  assert.equal(noKnownRoute(0, ["lifi"], []), false);
  assert.equal(noKnownRoute(1, [], []), false);
  const route = { provider: "lifi", routeId: "r", tool: "t", toAmountRaw: "1", toAmountMinRaw: "1", fees: [], gasUsd: null, etaSec: null } as const;
  assert.equal(noKnownRoute(0, [], [{ provider: "lifi", status: "ok", routes: [{ ...route, fees: [] }] }]), false);
});

test("a token WCORE does not know shows its contract, and is never picked by its ticker", () => {
  const t = (symbol: string, digit: string, verified?: boolean) => ({ address: `0x${digit.repeat(40)}`, symbol, decimals: 6, native: digit === "0", ...(verified === undefined ? {} : { verified }) });
  assert.equal(tokenLabel(t("ETH", "0", true)), "ETH (native)");
  assert.equal(tokenLabel(t("USDC", "1", true)), "USDC");
  assert.equal(tokenLabel(t("USDC", "2", false)), "USDC · 0x2222…2222");
  assert.equal(tokenLabel(t("USDC", "2")), "USDC · 0x2222…2222");
  const usdc = t("USDC", "9", true);
  assert.equal(sameTicker([t("ETH", "0", true), t("USDC", "2", false), t("USDC", "1", true)], usdc)?.address, `0x${"1".repeat(40)}`);
  assert.equal(sameTicker([t("ETH", "0", true), t("USDC", "2", false)], usdc), undefined);
});
