import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { requestLogout } from "../lib/logout";
import { sessionScopeKey } from "../lib/auth-state";
import { activeShareUrl } from "../lib/share-link";
import { clearLinkedWallets, linkedWalletStorageKey } from "../lib/linked-wallet-storage";
import { buildPortfolioCsv } from "../lib/csv-export";
import { adjustForScams, syncScamOverrides } from "../components/scam-detector";

describe("blocked tokens", () => {
  test("the decisions reach every visitor, and a failed reading keeps the last ones", async () => {
    const values = new Map<string, string>();
    const before = (globalThis as { window?: unknown }).window;
    const localStorage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
    (globalThis as { window?: unknown }).window = { localStorage, dispatchEvent: () => true };
    try {
      const asked: string[] = [];
      const answer = (status: number, overrides: unknown[]) => (async (url: string) => { asked.push(url); return Response.json({ overrides }, { status }); }) as never;
      await syncScamOverrides(answer(200, [{ symbol: "FAKE", contract: "0xabc", approved: false }]));
      assert.match(asked[0]!, /\/api\/scam-overrides$/);
      assert.deepEqual(JSON.parse(values.get("wcore_scam_blocked")!), [{ symbol: "FAKE", contract: "0xabc" }]);
      await syncScamOverrides(answer(503, []));
      assert.equal(JSON.parse(values.get("wcore_scam_blocked")!).length, 1);
      await syncScamOverrides(answer(200, []));
      assert.deepEqual(JSON.parse(values.get("wcore_scam_blocked")!), [], "a lifted block is lifted here too");
    } finally { (globalThis as { window?: unknown }).window = before; }
  });
});

describe("logout", () => {
  test("is confirmed only by the server, after one more try", async () => {
    const run = async (answers: Array<number | Error>) => {
      let calls = 0;
      const ok = await requestLogout((async () => {
        const answer = answers[calls++]!;
        if (answer instanceof Error) throw answer;
        return new Response("{}", { status: answer });
      }) as typeof fetch);
      return { ok, calls };
    };
    assert.deepEqual(await run([200]), { ok: true, calls: 1 });
    assert.deepEqual(await run([new Error("offline"), 200]), { ok: true, calls: 2 });
    assert.deepEqual(await run([500, 429]), { ok: false, calls: 2 });
  });

  test("removes the linked wallets kept for that account, and only those", () => {
    const values = new Map([[linkedWalletStorageKey("0xAB"), "[]"], [linkedWalletStorageKey("0xCD"), "[]"]]);
    const storage = { removeItem: (key: string) => { values.delete(key); } };
    clearLinkedWallets(storage, "0xab");
    clearLinkedWallets(storage, null);
    assert.deepEqual([...values.keys()], [linkedWalletStorageKey("0xcd")]);
  });
});

test("private pages belong to one session: another account, or none, starts afresh", () => {
  assert.equal(sessionScopeKey("0xAB", "authenticated"), sessionScopeKey("0xab", "authenticated"));
  assert.notEqual(sessionScopeKey("0xab", "authenticated"), sessionScopeKey("0xcd", "authenticated"));
  assert.notEqual(sessionScopeKey("0xab", "authenticated"), sessionScopeKey("0xab", "ready"));
  assert.equal(sessionScopeKey(null, "idle"), sessionScopeKey("0xab", "expired"));
});

test("a share link still active is shown again, an expired one is not", () => {
  const now = Date.parse("2026-12-23T12:00:00Z");
  assert.equal(activeShareUrl({ shareToken: "t1" }, "https://wcore.xyz", now), "https://wcore.xyz/share/t1");
  assert.equal(activeShareUrl({ shareToken: "t1", expiresAt: "2026-12-24T00:00:00Z" }, "https://wcore.xyz", now), "https://wcore.xyz/share/t1");
  assert.equal(activeShareUrl({ shareToken: "t1", expiresAt: "2026-12-22T00:00:00Z" }, "https://wcore.xyz", now), "");
  assert.equal(activeShareUrl({ shareToken: null }, "https://wcore.xyz", now), "");
});

const token = (over: Record<string, unknown>) => ({ contract: "0x00000000000000000000000000000000000000f1", symbol: "T", name: "T", decimals: 18, balance: 1, priceEur: 1, priceSource: "x", valueEur: 1, flags: [] as string[], ...over });
const chainOf = (tokens: unknown[]) => ({ chainKey: "BASE", chainName: "Base", vm: "EVM", native: null, tokens, degraded: false, fxRate: 1, scanMs: 1, cachedAt: null, scriptVersion: "t", totals: { valueEur: 1, tokenCount: 1, pricedCount: 1 }, errors: [] });

test("a name cannot open a new formula cell, whatever the separator of the spreadsheet", () => {
  const csv = buildPortfolioCsv([{ address: "0x1", label: "AB;=1+1;", totalEur: 1, chains: [chainOf([token({ name: "\t=2+2", symbol: "A\r\n=3" })])] }] as never);
  assert.doesNotMatch(csv, /[;\t\r]/);
  assert.doesNotMatch(csv, /(^|[\n,"])\s*=/m);
  assert.match(csv, /AB =1\+1/);
});

test("a token zeroed as a scam keeps its verdict once its price is gone", () => {
  const scam = token({ symbol: "ZORP", name: "Zorp", priceEur: 5, balance: 1_000_000, valueEur: 5_000_000 });
  const { chains, totalEur } = adjustForScams([chainOf([scam])] as never, 0) as unknown as { chains: Array<{ tokens: Array<{ priceEur: number; scamReasons?: string[] }> }>; totalEur: number };
  assert.equal(totalEur, 0);
  assert.equal(chains[0]!.tokens[0]!.priceEur, 0);
  assert.ok(chains[0]!.tokens[0]!.scamReasons?.length);
});
