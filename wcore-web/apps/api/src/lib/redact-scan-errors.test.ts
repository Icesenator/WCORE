import { test } from "node:test";
import assert from "node:assert/strict";
import { redactScanErrors } from "./redact-scan-errors.js";

test("redactScanErrors masks URLs and addresses and keeps mint prefixes", () => {
  const out = redactScanErrors([
    "7cDVnLvy: decimals unavailable",
    "token accounts: TOKEN-2022 skipped on https://rpc.example/key-abc (RPC failed)",
    "owner AxU68jEGjXMj3YGRPSPVXg4qpYmUWhoBUfsbuhrFyDe4 and 0x1111111111111111111111111111111111111111 failed",
  ]);

  assert.deepEqual(out, [
    "7cDVnLvy: decimals unavailable",
    "token accounts: TOKEN-2022 skipped on [url] (RPC failed)",
    "owner [addr] and [addr] failed",
  ]);
});

test("redactScanErrors caps the number and length of texts", () => {
  const out = redactScanErrors(Array.from({ length: 30 }, () => "e ".repeat(300)));

  assert.equal(out.length, 20);
  assert.ok(out.every((s) => s.length <= 200));
});
