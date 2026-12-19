import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const scriptUrl = new URL("./audit-chain-lifecycle.mjs", import.meta.url).href;
const generatedAt = "2026-12-17T10:00:00Z";
const good = { url: "https://correct.invalid", ok: true, ms: 1, chainId: 1 };
const bad = { url: "https://wrong.invalid", ok: false, ms: 2, chainId: 999, error: "chain_id_mismatch expected=1 got=999" };
const active = { key: "ETHEREUM", chainId: 1, disabled: false, total: 2, alive: 1, mismatched: 1, endpoints: [good, bad] };

function audit(t, rows, { failOnCandidates = "", chains = [], listed = rows.map((row) => ({ chainId: row.chainId, name: row.key })), sentinelStatus = 200 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wcore-chain-audit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const outJson = path.join(dir, "report.json");
  const outText = path.join(dir, "report.txt");
  const responses = {
    "https://audit.invalid/api/admin/chains/rpc-audit": { body: { generatedAt, rows }, status: 200 },
    "https://chainid.network/chains.json": { body: listed, status: 200 },
    "https://audit.invalid/api/sentinel/chains": { body: { chains }, status: sentinelStatus },
  };
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    const responses = ${JSON.stringify(responses)};
    globalThis.fetch = async (url) => {
      const response = responses[url];
      if (!response) throw new Error("Unexpected fetch: " + url);
      return new Response(JSON.stringify(response.body), { status: response.status });
    };
    await import(${JSON.stringify(scriptUrl)});
  `], {
    encoding: "utf8",
    timeout: 15_000,
    env: { ...process.env, ADMIN_TOKEN: "test-only", WCORE_API_URL: "https://audit.invalid", CHAIN_AUDIT_JSON: outJson, CHAIN_AUDIT_TEXT: outText, CHAIN_AUDIT_FAIL_ON_CANDIDATES: failOnCandidates },
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  if (sentinelStatus !== 200) return result;
  assert.equal(result.stderr, "");
  return { ...result, report: JSON.parse(fs.readFileSync(outJson, "utf8")), text: fs.readFileSync(outText, "utf8") };
}

test("an active chain with healthy and mismatched RPCs is listed and exits 3", (t) => {
  const { status, report, text } = audit(t, [active]);
  assert.equal(status, 3);
  assert.equal(report.scanned, 1);
  assert.equal(report.candidates.length, 0);
  assert.equal(report.mismatched[0].known_retired, false);
  assert.deepEqual(report.mismatched[0].endpoints, [good, bad]);
  assert.match(text, /Chain ID mismatches\nETHEREUM chainId=1\n  KO https:\/\/wrong.invalid chain_id_mismatch expected=1 got=999/);
  assert.doesNotMatch(text, /known_retired/);
});

test("a RETIRED chain from Sentinel stays visible without failing (Gravity)", (t) => {
  const row = { ...active, key: "GRAVITY", chainId: 1625, alive: 0, total: 1, endpoints: [{ ...bad, chainId: 127001, error: "chain_id_mismatch expected=1625 got=127001" }] };
  const { status, report, text } = audit(t, [row], { chains: [{ chainKey: "gravity", chainId: 1625, status: "RETIRED" }] });
  assert.equal(status, 0);
  assert.equal(report.mismatched[0].known_retired, true);
  assert.equal(report.rows.length, 1);
  assert.match(text, /GRAVITY chainId=1625 known_retired/);
  assert.match(text, /KO https:\/\/wrong.invalid chain_id_mismatch expected=1625 got=127001/);
});

test("local tombstones also exempt mismatches, even without a Sentinel record", (t) => {
  const { status, report, text } = audit(t, [{ ...active, key: "SUPERSEED", chainId: 5330 }]);
  assert.equal(status, 0);
  assert.equal(report.mismatched[0].known_retired, true);
  assert.match(text, /Chain ID mismatches\nSUPERSEED chainId=5330 known_retired/);
});

test("a healthy audit exits 0", (t) => {
  const { status, report, text } = audit(t, [{ ...active, total: 1, mismatched: 0, endpoints: [good] }]);
  assert.equal(status, 0);
  assert.deepEqual(report.mismatched, []);
  assert.deepEqual(report.candidates, []);
  assert.match(text, /Removal candidates: 0/);
  assert.match(text, /Chain ID mismatches\n$/);
});

for (const failOnCandidates of ["", "1"]) {
  test(`disabled removal candidates retain opt-in failure (${failOnCandidates || "unset"})`, (t) => {
    const row = { ...active, key: "OFFLINE", chainId: 999999, disabled: true, alive: 0, total: 1, mismatched: 0, endpoints: [{ ...bad, error: "offline" }] };
    const { status, report, text } = audit(t, [row], { failOnCandidates, listed: [] });
    assert.equal(status, failOnCandidates === "1" ? 2 : 0);
    assert.equal(report.candidates[0].key, "OFFLINE");
    assert.deepEqual(report.mismatched, []);
    assert.match(text, /OFFLINE chainId=999999 alive=0\/1 reasons=removed_from_chainlist,all_rpcs_dead/);
    assert.match(text, /KO https:\/\/wrong.invalid offline/);
  });
}

test("disabled mismatches are listed and code 3 takes precedence over candidate code 2", (t) => {
  const { status, report, text } = audit(t, [{ ...active, disabled: true }], { failOnCandidates: "1", chains: [{ chainId: 1, status: "WINDING_DOWN" }] });
  assert.equal(status, 3);
  assert.equal(report.candidates.length, 1);
  assert.equal(report.mismatched.length, 1);
  assert.equal(report.mismatched[0].known_retired, false);
  assert.match(text, /reasons=chain_id_mismatch/);
  assert.match(text, /Chain ID mismatches\nETHEREUM chainId=1/);
});

test("a known retired mismatch remains a candidate when disabled", (t) => {
  const { status, report, text } = audit(t, [{ ...active, key: "SUPERSEED", chainId: 5330, disabled: true }], { failOnCandidates: "1" });
  assert.equal(status, 2);
  assert.equal(report.candidates[0].known_retired, true);
  assert.equal(report.mismatched.length, 1);
  assert.match(text, /Chain ID mismatches\nSUPERSEED chainId=5330 known_retired/);
});

test("an unavailable lifecycle source cannot silently exempt chains", (t) => {
  const result = audit(t, [active], { sentinelStatus: 503 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Sentinel failed: HTTP 503/);
});

test("a RETIRED chain whose Sentinel chainId is a string is still recognised", (t) => {
  const row = { ...active, key: "GRAVITY", chainId: 1625, alive: 0, total: 1, endpoints: [{ ...bad, chainId: 127001, error: "chain_id_mismatch expected=1625 got=127001" }] };
  const { report } = audit(t, [row], { chains: [{ chainKey: "gravity", chainId: "1625", status: "RETIRED" }] });
  assert.equal(report.rows[0].known_retired, true);
});

test("only the ids of the RETIRED_CHAINS list exempt a chain, never another ids array", async () => {
  const { retiredIdsFromSource } = await import("./chain-lifecycle-ids.mjs");
  const source = [
    "const OTHER = [{ ids: [\"ethereum\", \"1\"] }];",
    "const RETIRED_CHAINS: ReadonlyArray<{ ids: readonly string[] }> = [",
    "  { label: \"Superseed\", ids: [\"superseed\", \"5330\"] },",
    "  // ids: [\"optimism\"]",
    "  /* ids: [\"arbitrum\"] */ // ids: [\"linea\"]",
    "];",
    "const LATER = [{ ids: [\"base\", \"8453\"] }];",
  ].join("\n");
  assert.deepEqual([...retiredIdsFromSource(source)].sort(), ["5330", "superseed"]);
  assert.throws(() => retiredIdsFromSource("const OTHER = [{ ids: [\"1\"] }];"), /RETIRED_CHAINS list not found/);
  const real = retiredIdsFromSource(fs.readFileSync(new URL("../packages/shared/src/chain-lifecycle.ts", import.meta.url), "utf8"));
  assert.ok(real.has("superseed") && real.has("5330"));
});
