import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchGoPlusVerdicts, parseGoPlusResponse } from "./goplus-enrichment.js";

const SAMPLE = {
  code: 1, message: "OK",
  result: {
    "0xaaa0000000000000000000000000000000000001": {
      is_honeypot: "1", can_take_back_ownership: "0", is_blacklisted: "1",
      slippage_modifiable: "0", owner_percent: "0.62", is_open_source: "0", is_in_dex: "1",
    },
  },
};

function withFetch(impl: typeof fetch): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  return () => { globalThis.fetch = original; };
}

test("parseGoPlusResponse maps string booleans and percentages", () => {
  const m = parseGoPlusResponse(SAMPLE);
  const v = m.get("0xaaa0000000000000000000000000000000000001");
  assert.ok(v);
  assert.equal(v.available, true);
  assert.equal(v.isHoneypot, true);
  assert.equal(v.isBlacklisted, true);
  assert.equal(v.canTakeBackOwnership, false);
  assert.equal(v.ownerPercent, 62);
});

test("parseGoPlusResponse missing contract -> no entry (fetch layer fills UNAVAILABLE)", () => {
  const m = parseGoPlusResponse({ code: 1, message: "OK", result: {} });
  assert.equal(m.has("0xaaa0000000000000000000000000000000000001"), false);
});

const ADDRS = Array.from({ length: 5 }, (_, i) => `0x${String(i + 1).padStart(40, "0")}`);
const answer = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));

test("fetchGoPlusVerdicts asks one address per call: the free service only answers for the first", async () => {
  // Since 2026-12-21 a list gets the first address only; the others looked unknown and were stored clean.
  const restore = withFetch(((url: string | URL | Request) => {
    const first = new URL(String(url)).searchParams.get("contract_addresses")!.split(",")[0]!;
    return answer({ code: 1, message: "OK", result: { [first]: { is_honeypot: "1" } } });
  }) as typeof fetch);
  try {
    const m = await fetchGoPlusVerdicts(1, ADDRS);
    for (const a of ADDRS) assert.equal(m.get(a)?.isHoneypot, true, a);
    assert.deepEqual([...m.answered], ADDRS);
  } finally { restore(); }
});

test("fetchGoPlusVerdicts stops at the rate limit, sent as HTTP 200, and does not call it an answer", async () => {
  let calls = 0;
  const restore = withFetch((() => {
    calls += 1;
    return answer(calls <= 2 ? { code: 1, message: "OK", result: {} } : { code: 4029, message: "too many requests" });
  }) as typeof fetch);
  try {
    const m = await fetchGoPlusVerdicts(1, ADDRS);
    assert.equal(calls, 3);
    assert.equal(m.size, ADDRS.length);
    assert.deepEqual([...m.answered], ADDRS.slice(0, 2));
  } finally { restore(); }
});

test("fetchGoPlusVerdicts: one address that always fails does not hide the next ones", async () => {
  const restore = withFetch(((url: string | URL | Request) => String(url).includes(ADDRS[0]!)
    ? Promise.resolve(new Response("", { status: 500 }))
    : answer({ code: 1, message: "OK", result: {} })) as typeof fetch);
  try {
    const m = await fetchGoPlusVerdicts(1, ADDRS);
    assert.deepEqual([...m.answered], ADDRS.slice(1));
    assert.deepEqual([...m.failed], ADDRS.slice(0, 1));
  } finally { restore(); }
});

test("fetchGoPlusVerdicts: a chain GoPlus does not cover is an answer for every address, in one call", async () => {
  let calls = 0;
  const restore = withFetch((() => { calls += 1; return answer({ code: 2022, message: "The main chain is not supported" }); }) as typeof fetch);
  try {
    assert.deepEqual([...(await fetchGoPlusVerdicts(42793, ADDRS)).answered], ADDRS);
    assert.equal(calls, 1);
  } finally { restore(); }
});

test("fetchGoPlusVerdicts stops asking once its time is spent", async () => {
  let calls = 0;
  const restore = withFetch((() => {
    calls += 1;
    return new Promise((resolve) => setTimeout(resolve, 60)).then(() => answer({ code: 1, message: "OK", result: {} }));
  }) as typeof fetch);
  try {
    const m = await fetchGoPlusVerdicts(1, ADDRS, { timeBudgetMs: 100 });
    assert.ok(calls >= 1 && calls < ADDRS.length, `calls=${calls}`);
    assert.equal(m.answered.size, calls);
    assert.equal(m.size, ADDRS.length);
  } finally { restore(); }
});

test("fetchGoPlusVerdicts falls back to api.gopluslabs.com when .io fails", async () => {
  const urls: string[] = [];
  const restore = withFetch(((url: string | URL | Request) => {
    urls.push(String(url));
    if (String(url).includes("api.gopluslabs.io")) return Promise.reject(new Error("TLS failed"));
    return Promise.resolve(new Response(JSON.stringify(SAMPLE), { status: 200 }));
  }) as typeof fetch);
  try {
    const addr = "0xaaa0000000000000000000000000000000000001";
    const m = await fetchGoPlusVerdicts(480, [addr]);
    assert.equal(m.get(addr)?.isHoneypot, true);
    assert.equal(urls.length, 2);
    assert.match(urls[1] ?? "", /api\.gopluslabs\.com/);
  } finally { restore(); }
});

test("fetchGoPlusVerdicts tolerates network failure (fail-graceful)", async () => {
  const restore = withFetch((() => Promise.reject(new Error("SSL/TLS dead"))) as typeof fetch);
  try {
    const m = await fetchGoPlusVerdicts(1, ["0xabc0000000000000000000000000000000000001"]);
    assert.equal(m.get("0xabc0000000000000000000000000000000000001")?.available, false);
  } finally { restore(); }
});

test("fetchGoPlusVerdicts times out (AbortController)", async () => {
  const restore = withFetch((_url: any, init?: any) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    }) as typeof fetch);
  try {
    const m = await fetchGoPlusVerdicts(1, ["0xabc0000000000000000000000000000000000001"], { timeoutMs: 50 });
    assert.equal(m.get("0xabc0000000000000000000000000000000000001")?.available, false);
  } finally { restore(); }
});

test("GoPlus announces the owner's share as a fraction, and says nothing of a token it did not test", () => {
  const verdicts = parseGoPlusResponse({ result: { "0xa": { owner_percent: "0.62", is_honeypot: "0" }, "0xb": { owner_percent: "" } } });
  assert.equal(verdicts.get("0xa")!.ownerPercent, 62);
  assert.equal(verdicts.get("0xa")!.isHoneypot, false);
  assert.equal(verdicts.get("0xb")!.isHoneypot, undefined);
  assert.equal(verdicts.get("0xb")!.ownerPercent, undefined);
});
