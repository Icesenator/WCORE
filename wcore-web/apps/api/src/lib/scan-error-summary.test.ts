import { test } from "node:test";
import assert from "node:assert/strict";
import { summarizeScanErrors } from "./scan-error-summary.js";

test("summarizeScanErrors keeps fixed labels and the public mint prefix only", () => {
  const out = summarizeScanErrors([
    "7cDVnLvy: decimals unavailable",
    "ABC price: NO_PRICE",
    "XYZ price: NO_PRICE",
    "token accounts: TOKEN-2022 skipped on https://rpc.example/key-abc (RPC failed)",
    "native balance failed on all 3 RPCs: upstream said api_key=sk-live-12 balance 1234.56",
    "something new with secret-token-99 and 5000 EUR",
  ]);

  assert.deepEqual(out, {
    "7cDVnLvy: decimals unavailable": 1,
    "token price: NO_PRICE": 2,
    "TOKEN-2022 accounts skipped": 1,
    "native balance failed": 1,
    other: 1,
  });
  assert.doesNotMatch(JSON.stringify(out), /key-abc|sk-live|1234|secret|5000|ABC|XYZ/);
});

test("summarizeScanErrors tells a rate limit and a timeout apart when no host gave the token accounts", () => {
  assert.deepEqual(summarizeScanErrors([
    "token accounts: no data from any RPC endpoint (429, 429, 403, error)",
    "token accounts: no data from any RPC endpoint (timeout, 403, 403, error)",
    "token accounts: no data from any RPC endpoint (403, 403)",
  ]), {
    "token accounts unavailable (429)": 1,
    "token accounts unavailable (timeout)": 1,
    "token accounts unavailable": 1,
  });
});

test("summarizeScanErrors names a failed token discovery instead of hiding it under other", () => {
  const out = summarizeScanErrors([
    "explorer HTTP 402 for BASE",
    "explorer cooldown active for BASE",
    "explorer tokenlist too large for ARBITRUM_ONE: 812",
    "explorer API NOTOK for OPTIMISM",
    "explorer error GNOSIS: fetch https://api.example/v2?apikey=sk-live-12 failed",
    "https://rpc.example/v1/key-abc: HTTP 429",
    "https://rpc.example/v1/key-abc: RPC error -32000: maximum [from, to] blocks distance: 1024",
    "https://rpc.example/v1/key-abc: This operation was aborted",
    "[logs] PARTIAL coverage none of 0x1-0x9; pending 0x1-0x9; chunks 0/2",
    "[DEGRADED] ABC balance: no_consensus, using cache fallback",
  ]);

  assert.deepEqual(out, {
    "explorer HTTP 402": 1,
    "explorer on cooldown": 1,
    "explorer list too large": 1,
    "explorer API error": 1,
    "explorer unreachable": 1,
    "node HTTP 429 on the log scan": 1,
    "node refused the log scan": 1,
    "node unreachable for the log scan": 1,
    "log scan incomplete": 1,
    "degraded token balance": 1,
  });
  assert.doesNotMatch(JSON.stringify(out), /key-abc|sk-live|rpc\.example|812|ABC/);
});

test("summarizeScanErrors keeps a price error a price error even when its symbol looks like a URL", () => {
  assert.deepEqual(summarizeScanErrors(["https://claim.example: ABC price: NO_PRICE"]), { "token price: NO_PRICE": 1 });
});

test("summarizeScanErrors names the RealT tokens left without a price, without their address", () => {
  const out = summarizeScanErrors(["REALTOKEN-S-1-TEST-ST price: REALT_PRICE_UNAVAILABLE", "REALTOKEN-S-2-TEST-ST price: REALT_PRICE_UNAVAILABLE"]);
  assert.deepEqual(out, { "token price: REALT_PRICE_UNAVAILABLE": 2 });
});
