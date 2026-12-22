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
