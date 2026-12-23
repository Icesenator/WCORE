// Run: node --import tsx --test apps/api/src/scan.test.ts
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { buildChainScan, getApiRateLimitBucket, getScanChainLimit, isAllowedCsrfOrigin, requiresCsrfOriginCheck, validateChains } from "./server-helpers.js";
import { resolveScanChainLimit } from "./plugins/scan.js";

// Rate-limit identity helper — mirrors the logic in server.ts
function rateLimitIdentity(req: { ip: string; headers: Record<string, string | string[] | undefined>; cookies?: Record<string, string> }): string {
  return "ip:" + req.ip;
}

describe("validateChains", () => {
  test("returns default chains when undefined", () => {
    const result = validateChains(undefined);
    assert.equal(result.ok, true);
    if (result.ok) assert.deepEqual(result.chains, ["BASE", "ETHEREUM"]);
  });

  test("returns default chains when null", () => {
    const result = validateChains(null);
    assert.equal(result.ok, true);
    if (result.ok) assert.deepEqual(result.chains, ["BASE", "ETHEREUM"]);
  });

  test("accepts valid EVM chain", () => {
    const result = validateChains(["base"]);
    assert.equal(result.ok, true);
    if (result.ok) assert.deepEqual(result.chains, ["BASE"]);
  });

  test("uppercase normalize", () => {
    const result = validateChains(["ethereum"]);
    assert.equal(result.ok, true);
    if (result.ok) assert.deepEqual(result.chains, ["ETHEREUM"]);
  });

  test("accepts multiple valid chains", () => {
    const result = validateChains(["base", "ethereum"]);
    assert.equal(result.ok, true);
    if (result.ok) assert.deepEqual(result.chains, ["BASE", "ETHEREUM"]);
  });

  test("keeps a repeated chain once", () => {
    const result = validateChains(["base", "BASE", " Base ", "ethereum"]);
    assert.equal(result.ok, true);
    if (result.ok) assert.deepEqual(result.chains, ["BASE", "ETHEREUM"]);
  });

  test("rejects invalid chain name", () => {
    const result = validateChains(["invalid_chain"]);
    assert.equal(result.ok, false);
    if (!result.ok) assert.ok(result.error.includes("no valid chains"));
  });

  test("accepts SVM chain (SOLANA)", () => {
    const result = validateChains(["SOLANA"]);
    assert.equal(result.ok, true);
    if (result.ok) assert.deepEqual(result.chains, ["SOLANA"]);
  });

  test("accepts Cosmos chain (COSMOS_HUB)", () => {
    const result = validateChains(["COSMOS_HUB"]);
    assert.equal(result.ok, true);
    if (result.ok) assert.deepEqual(result.chains, ["COSMOS_HUB"]);
  });

  test("rejects non-array input", () => {
    const result = validateChains("base");
    assert.equal(result.ok, false);
  });

  test("rejects empty array", () => {
    const result = validateChains([]);
    assert.equal(result.ok, false);
  });

  test("rejects array with non-string values", () => {
    const result = validateChains([42]);
    assert.equal(result.ok, false);
  });

  test("rejects empty string chain", () => {
    const result = validateChains([""]);
    assert.equal(result.ok, false);
  });

  test("rejects whitespace-only chain", () => {
    const result = validateChains(["  "]);
    assert.equal(result.ok, false);
  });

  test("skips unknown chains when at least one valid chain remains", () => {
    const result = validateChains(["base", "invalid"]);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.deepEqual(result.chains, ["BASE"]);
      assert.deepEqual(result.skipped, ["INVALID"]);
    }
  });
});

describe("buildChainScan", () => {
  test("preserves engine scanMs for async scan metrics", () => {
    const chainScan = buildChainScan("BASE", {
      chain: "base",
      chainName: "Base",
      native: { symbol: "ETH", balance: 0, priceEur: null, valueEur: null },
      tokens: [],
      errors: [],
      totalValueEur: 0,
      scanMs: 1234,
    });

    assert.equal(chainScan.scanMs, 1234);
  });

  test("marks dynamically discovered DeFi positions for trusted aggregation and UI", () => {
    const chainScan = buildChainScan("OPTIMISM", {
      chain: "OPTIMISM",
      chainName: "Optimism",
      native: { symbol: "ETH", balance: 0, priceEur: 1600, valueEur: 0 },
      tokens: [{
        contract: "0x1111111111111111111111111111111111111111",
        symbol: "Comp OTHER",
        name: "Compound V3 OTHER Collateral [Flex]",
        decimals: 18,
        balance: 1,
        priceEur: 1,
        valueEur: 1,
        defi: { protocol: "compound-v3", type: "lending_collateral", liquidityStatus: "flex", confidence: "high", pricing: { mode: "direct", sign: "asset" } },
      }],
      errors: [],
      totalValueEur: 1,
      scanMs: 10,
    });

    assert.deepEqual(chainScan.tokens[0]?.flags, ["DEFI"]);
  });

  test("STALE_IS_NOT_FRESH: keeps the real price source and flags stale-cache prices", () => {
    const chainScan = buildChainScan("BASE", {
      chain: "base",
      chainName: "Base",
      native: { symbol: "ETH", balance: 1, priceEur: 2000, valueEur: 2000, priceSource: "cache-stale", priceStale: true, priceTs: 1 },
      tokens: [
        { contract: "0x1111111111111111111111111111111111111111", symbol: "OLD", name: "Old", decimals: 18, balance: 2, priceEur: 3, valueEur: 6, priceSource: "cache-stale", priceStale: true, priceTs: 1 },
        { contract: "0x2222222222222222222222222222222222222222", symbol: "LIVE", name: "Live", decimals: 18, balance: 1, priceEur: 5, valueEur: 5, priceSource: "dex" },
        { contract: "0x474f4cb764df9da079d94052fed39625c147c12c", symbol: "BONSAI", name: "Bonsai", decimals: 18, balance: 1491, priceEur: null, valueEur: null, priceSource: null },
      ],
      errors: [],
      totalValueEur: 2011,
      scanMs: 1,
    });
    assert.equal(chainScan.native?.priceSource, "cache-stale");
    assert.deepEqual(chainScan.native?.flags, ["STALE_PRICE"]);
    assert.equal(chainScan.tokens[0]?.priceSource, "cache-stale");
    assert.deepEqual(chainScan.tokens[0]?.flags, ["STALE_PRICE"]);
    assert.equal(chainScan.tokens[1]?.priceSource, "dex");
    assert.deepEqual(chainScan.tokens[1]?.flags, []);
    assert.equal(chainScan.tokens[2]?.priceEur, null, "UNKNOWN_IS_NOT_ZERO");
    assert.equal(chainScan.tokens[2]?.valueEur, null);
    assert.deepEqual(chainScan.tokens[2]?.flags, ["NO_PRICE"]);
    assert.equal(chainScan.totals.pricedCount, 3);
  });
});

describe("rateLimitIdentity", () => {
  // Regression: rate-limit must NOT use raw Bearer header for user bucketing.
  // An attacker could rotate random Bearer tokens to create infinite buckets.
  // Cookies are parsed before auth verification, so they are also untrusted here.
  test("ignores forged access cookies for rate-limit bucketing", () => {
    const id1 = rateLimitIdentity({
      ip: "192.168.1.1",
      headers: { authorization: "Bearer some-token" },
      cookies: { wcore_access: "forged-cookie-A-with-enough-length" },
    });
    const id2 = rateLimitIdentity({
      ip: "192.168.1.1",
      headers: { authorization: "Bearer some-token" },
      cookies: { wcore_access: "forged-cookie-B-with-enough-length" },
    });
    assert.equal(id1, id2, "different unverified cookies should produce the same IP bucket");
    assert.equal(id1, "ip:192.168.1.1");
  });

  test("falls back to IP when no access cookie", () => {
    const id = rateLimitIdentity({
      ip: "10.0.0.1",
      headers: { authorization: "Bearer random-token" },
    });
    assert.ok(id.startsWith("ip:"), "should use IP bucket when no cookie");
    assert.ok(id.includes("10.0.0.1"), "should include IP in bucket key");
  });

  test("ignores Bearer header for rate-limit bucketing", () => {
    const id1 = rateLimitIdentity({
      ip: "10.0.0.1",
      headers: { authorization: "Bearer token-A" },
    });
    const id2 = rateLimitIdentity({
      ip: "10.0.0.1",
      headers: { authorization: "Bearer token-B" },
    });
    assert.equal(id1, id2, "different Bearer tokens should produce same IP bucket");
  });
});

describe("CSRF route classification", () => {
  test("requires an origin check for any mutating API route by default", () => {
    assert.equal(requiresCsrfOriginCheck("POST", "/api/support/tickets"), true);
    assert.equal(requiresCsrfOriginCheck("DELETE", "/api/future/state-change"), true);
  });

  test("does not require CSRF checks for safe methods or SIWE pre-auth endpoints", () => {
    assert.equal(requiresCsrfOriginCheck("GET", "/api/gm/random"), false);
    assert.equal(requiresCsrfOriginCheck("POST", "/api/auth/nonce"), false);
    assert.equal(requiresCsrfOriginCheck("POST", "/api/auth/login"), false);
  });
});

describe("CSRF origin validation", () => {
  const allowed = ["https://wcore.xyz", "https://web-production.example:8443"];

  test("accepts only the complete configured origin", () => {
    assert.equal(isAllowedCsrfOrigin("https://wcore.xyz", undefined, allowed), true);
    assert.equal(isAllowedCsrfOrigin("http://wcore.xyz", undefined, allowed), false, "scheme is part of the origin");
    assert.equal(isAllowedCsrfOrigin("https://wcore.xyz:4443", undefined, allowed), false, "port is part of the origin");
    assert.equal(isAllowedCsrfOrigin("https://web-production.example:8443", undefined, allowed), true);
    assert.equal(isAllowedCsrfOrigin("https://web-production.example", undefined, allowed), false);
  });

  test("uses Referer only when Origin is absent", () => {
    assert.equal(isAllowedCsrfOrigin(undefined, "https://wcore.xyz/wallet?tab=cex", allowed), true);
    assert.equal(
      isAllowedCsrfOrigin("https://evil.example", "https://wcore.xyz/wallet", allowed),
      false,
      "an allowed Referer must not override an explicit hostile Origin",
    );
  });

  test("rejects malformed, null, and credential-bearing origins", () => {
    assert.equal(isAllowedCsrfOrigin("null", undefined, allowed), false);
    assert.equal(isAllowedCsrfOrigin("not-a-url", undefined, allowed), false);
    assert.equal(isAllowedCsrfOrigin("https://user:pass@wcore.xyz", undefined, allowed), false);
  });
});

describe("API rate-limit bucket classification", () => {
  test("uses a dedicated bucket for async scan polling", () => {
    assert.equal(getApiRateLimitBucket("GET", "/api/scan/async/deadbeef"), "scan_poll");
    assert.equal(getApiRateLimitBucket("POST", "/api/scan/async"), "scan");
  });

  test("applies gm_read rate limit to public GM reads", () => {
    assert.equal(getApiRateLimitBucket("GET", "/api/logo/crypto/BTC.png"), "logo");
  assert.equal(getApiRateLimitBucket("GET", "/api/logo"), "catch_all");
  assert.equal(getApiRateLimitBucket("GET", "/api/gm/random"), "gm_read");
    assert.equal(getApiRateLimitBucket("GET", "/api/gm/contracts"), "gm_read");
    assert.equal(getApiRateLimitBucket("GET", "/api/gm/status"), "gm_read");
  });

  test("gives the native price its own bucket (GM page loads ~130 prices at once)", () => {
    assert.equal(getApiRateLimitBucket("GET", "/api/price/native?chain=SWAN"), "price");
    assert.equal(getApiRateLimitBucket("POST", "/api/price/native"), "catch_all");
    assert.equal(getApiRateLimitBucket("GET", "/api/price/other"), "catch_all");
  });

  test("keeps GM writes on the stricter gm bucket", () => {
    assert.equal(getApiRateLimitBucket("POST", "/api/gm"), "gm");
    assert.equal(getApiRateLimitBucket("POST", "/api/gm/onchain"), "gm");
    assert.equal(getApiRateLimitBucket("POST", "/api/gm/contracts/deploy"), "gm");
  });
});

describe("scan chain limits", () => {
  test("uses a stricter anonymous chain limit than the authenticated limit", async () => {
    const limit = await getScanChainLimit(undefined, async () => 120, 20);
    assert.equal(limit, 20);
  });

  test("uses the authenticated plan limit for logged-in users", async () => {
    const limit = await getScanChainLimit("user_123", async (userId) => userId === "user_123" ? 120 : 1, 20);
    assert.equal(limit, 120);
  });

  test("scan plugin uses the anonymous limit instead of the global max for anonymous requests", async () => {
    const limit = await resolveScanChainLimit(undefined, async () => 120, 120, 20);
    assert.equal(limit, 20);
  });

  test("scan plugin uses the authenticated plan limit for authenticated requests", async () => {
    const limit = await resolveScanChainLimit("user_123", async () => 42, 120, 20);
    assert.equal(limit, 42);
  });
});
