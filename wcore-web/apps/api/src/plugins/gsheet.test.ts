import { describe, test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { GSHEET_MAX_CONCURRENT_SCANS, gsheetPlugin, mapWithConcurrencyLimit, applyStakedPriceMirrors, applyDeFiPositionMirrorsToWalletAssets, precomputeWCTStakeLockStatus, setWCTStakeLockStatusFetcher } from "./gsheet.js";

test("scam enrichment receives nested CHAIN.CHAIN_ID and filters PICKLE", async () => {
  const app = Fastify();
  let receivedChainId = -1;
  let loggedChainId = -1;
  const pickle = "0x9347e04ea939b15f5965dd1adb5e496423d21956";
  await app.register(gsheetPlugin, {
    token: "secret",
    scamEnrichment: {
      loader: async (chainId) => {
        receivedChainId = chainId;
        return new Map([[pickle, { goPlus: {
          available: true,
          isHoneypot: true,
          isBlacklisted: true,
          canTakeBackOwnership: true,
          slippageModifiable: false,
          ownerPercent: 62,
        } }]]);
      },
      logDecision: (entry) => { loggedChainId = entry.chainId; },
    },
    scanRunner: async () => ({
      ok: true,
      chain: "ETHEREUM",
      chainName: "Ethereum",
      vm: "EVM",
      timestamp: new Date().toISOString(),
      native: { symbol: "ETH", balance: 0, priceEur: null, valueEur: null },
      tokens: [{ contract: pickle, symbol: "PICKLE", name: "Pickle", balance: 1, priceEur: 0.000012, valueEur: 0 }],
      totalValueEur: 0,
      errors: [],
      degraded: false,
      fxRate: 0.86,
      scanMs: 1,
    }),
  });
  const res = await app.inject({
    method: "POST",
    url: "/api/gsheet/scan",
    headers: { "x-gsheet-token": "secret" },
    payload: { address: "0x17d518736Ee9341dcDc0A2498e013D33cFcDD080", chain: "ETHEREUM", customTokens: [pickle] },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(receivedChainId, 1);
  assert.equal(loggedChainId, 1);
  const body = JSON.parse(res.body);
  assert.equal(body.tokens.some((t: { contract?: string }) => t.contract?.toLowerCase() === pickle), false);
  assert.ok(body.blockedContracts.includes(pickle));
  await app.close();
});

test("gsheet scan filters a GoPlus-confirmed honeypot without a manual blocklist", async () => {
  const app = Fastify();
  const moon = "0xd418f9fe0052856558b88f3f530130e0dd306a82";
  await app.register(gsheetPlugin, {
    token: "secret",
    scamEnrichment: {
      loader: async () => new Map([[moon, { goPlus: {
        available: true,
        isHoneypot: true,
        isBlacklisted: true,
        canTakeBackOwnership: false,
      } }]]),
      logDecision: () => {},
    },
    scanRunner: async () => ({
      ok: true,
      chain: "WORLDCHAIN",
      chainName: "World Chain",
      vm: "EVM",
      timestamp: new Date().toISOString(),
      native: { symbol: "ETH", balance: 0, priceEur: null, valueEur: null },
      tokens: [{ contract: moon, symbol: "Moon", name: "MoonCoin", balance: 70, priceEur: 0.01, valueEur: 0.7 }],
      totalValueEur: 0.7,
      errors: [],
      degraded: false,
      fxRate: 0.86,
      scanMs: 1,
    }),
  });
  const res = await app.inject({
    method: "POST",
    url: "/api/gsheet/scan",
    headers: { "x-gsheet-token": "secret" },
    payload: { address: "0x17d518736Ee9341dcDc0A2498e013D33cFcDD080", chain: "WORLDCHAIN", customTokens: [moon] },
  });
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.tokens.some((t: { contract?: string }) => t.contract?.toLowerCase() === moon), false);
  assert.ok(body.blockedContracts.includes(moon));
  await app.close();
});

test("mapWithConcurrencyLimit bounds parallel work", async () => {
  let active = 0;
  let maxActive = 0;
  const result = await mapWithConcurrencyLimit([1, 2, 3, 4, 5], 2, async (n) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--;
    return n * 2;
  });

  assert.deepEqual(result, [2, 4, 6, 8, 10]);
  assert.equal(maxActive, 2);
});

describe("gsheetPlugin", () => {
  const noChainbaseStakingProvider = async () => ({ locked: 0, claimable: 0 });

  test("a requested token carried by its mint is held, and one removed as non-fungible keeps the engine status", async () => {
    const app = Fastify();
    const held = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    const card = "9zDVnLvyBadgeMintMintMintMintMintMintMintM1";
    let engineStatuses: unknown = undefined;
    await app.register(gsheetPlugin, {
      token: "secret",
      chainbaseStakingProvider: noChainbaseStakingProvider,
      scanRunner: async () => ({
        ok: true, chain: "SOLANA", vm: "SVM",
        native: { symbol: "SOL", balance: 0 },
        tokens: [
          { mint: held, symbol: "ODDCOIN", name: "Odd", balance: 5, decimals: 6, priceEur: 1, valueEur: 5 },
          { mint: card, symbol: "CARD", name: "My card", balance: 2, decimals: 6, priceEur: 1, valueEur: 2 },
        ],
        errors: [], degraded: false, fxRate: 0.9,
        ...(engineStatuses ? { requestedTokens: engineStatuses } : {}),
      }),
    } as never);
    const ask = async () => (await app.inject({
      method: "POST", url: "/api/gsheet/scan", headers: { "x-gsheet-token": "secret" },
      payload: { address: held, chain: "SOLANA", customTokens: [held, card] },
    })).json().requestedTokens;
    assert.deepEqual(await ask(), [{ contract: held.toLowerCase(), status: "held" }], "no engine status: only what is present");
    engineStatuses = [{ contract: held, status: "held" }, { contract: card, status: "held" }];
    assert.deepEqual(await ask(), [
      { contract: held.toLowerCase(), status: "held" },
      { contract: card.toLowerCase(), status: "held" },
    ]);
  });

  test("returns 401 without token", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, { token: "secret" });
    const res = await app.inject({ method: "GET", url: "/api/gsheet/crypto/portfolio" });
    assert.equal(res.statusCode, 401);
    await app.close();
  });

  // 24/11/2026 (P2-MAINT-API-SMALL-HARDENING): the uncalled route that read any key
  // of the shared cache (auth nonces included) is gone, even with a valid token.
  test("cache/get route is removed", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, { token: "secret" });
    const res = await app.inject({ method: "GET", url: "/api/gsheet/cache/get?key=k", headers: { "x-gsheet-token": "secret" } });
    assert.equal(res.statusCode, 404);
    const anon = await app.inject({ method: "GET", url: "/api/gsheet/cache/get?key=k" });
    assert.equal(anon.statusCode, 404);
    await app.close();
  });

  test("does not block non-gsheet routes", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, { token: "secret" });
    app.get("/api/scan/foo", async () => ({ ok: true }));
    const res = await app.inject({ method: "GET", url: "/api/scan/foo" });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(JSON.parse(res.body), { ok: true });
    await app.close();
  });

  test("returns stock portfolio snapshot with valid gsheet token", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, {
      token: "secret",
      stockPortfolioProvider: async () => ({
        ok: true,
        generatedAt: "2026-07-11T12:00:00.000Z",
        ownerAddress: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080",
        dynamicLimit: 300,
        holdingsStale: false,
        rows: [],
        stats: { ranked: 300, held: 0, heldOutsideRankedUniverse: 0, pricedFresh: 0, pricedStale: 0, unpriced: 0 },
      }),
    });
    const res = await app.inject({
      method: "GET",
      url: "/api/gsheet/stocks/portfolio",
      headers: { "x-gsheet-token": "secret" },
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(JSON.parse(res.body), {
      ok: true,
      generatedAt: "2026-07-11T12:00:00.000Z",
      ownerAddress: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080",
      dynamicLimit: 300,
      holdingsStale: false,
      rows: [],
      stats: { ranked: 300, held: 0, heldOutsideRankedUniverse: 0, pricedFresh: 0, pricedStale: 0, unpriced: 0 },
    });
    await app.close();
  });

  test("passes fresh=true to the stock portfolio provider", async () => {
    const app = Fastify();
    let providerOpts: { fresh: boolean } | undefined;
    await app.register(gsheetPlugin, {
      token: "secret",
      stockPortfolioProvider: async (opts) => {
        providerOpts = opts;
        return { ok: true, generatedAt: "", ownerAddress: "", dynamicLimit: 300, holdingsStale: false, rows: [], stats: { ranked: 0, held: 0, heldOutsideRankedUniverse: 0, pricedFresh: 0, pricedStale: 0, unpriced: 0 } };
      },
    });

    const res = await app.inject({
      method: "GET",
      url: "/api/gsheet/stocks/portfolio?fresh=true",
      headers: { "x-gsheet-token": "secret" },
    });

    assert.equal(res.statusCode, 200);
    assert.deepEqual(providerOpts, { fresh: true });
    await app.close();
  });

  test("rejects arbitrary stock portfolio query parameters", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, {
      token: "secret",
      stockPortfolioProvider: async () => ({ ok: true, generatedAt: "", ownerAddress: "", dynamicLimit: 300, holdingsStale: false, rows: [], stats: { ranked: 0, held: 0, heldOutsideRankedUniverse: 0, pricedFresh: 0, pricedStale: 0, unpriced: 0 } }),
    });
    const res = await app.inject({
      method: "GET",
      url: "/api/gsheet/stocks/portfolio?owner=0xabc",
      headers: { "x-gsheet-token": "secret" },
    });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(JSON.parse(res.body), { error: "unexpected_query" });
    await app.close();
  });

  test("accepts symbols query parameter (ignored on this build)", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, {
      token: "secret",
      stockPortfolioProvider: async () => ({ ok: true, generatedAt: "", ownerAddress: "", dynamicLimit: 300, holdingsStale: false, rows: [], stats: { ranked: 0, held: 0, heldOutsideRankedUniverse: 0, pricedFresh: 0, pricedStale: 0, unpriced: 0 } }),
    });
    const res = await app.inject({
      method: "GET",
      url: "/api/gsheet/stocks/portfolio?fresh=true&symbols=TSM%2CAAPL",
      headers: { "x-gsheet-token": "secret" },
    });
    assert.equal(res.statusCode, 200);
    await app.close();
  });

  test("returns 503 when stock portfolio provider fails", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, {
      token: "secret",
      stockPortfolioProvider: async () => { throw new Error("owner not configured"); },
    });
    const res = await app.inject({
      method: "GET",
      url: "/api/gsheet/stocks/portfolio",
      headers: { "x-gsheet-token": "secret" },
    });
    assert.equal(res.statusCode, 503);
    assert.deepEqual(JSON.parse(res.body), { error: "stock_portfolio_unavailable" });
    await app.close();
  });

  test("returns crypto portfolio snapshot with valid gsheet token", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, {
      token: "secret",
      cryptoPortfolioProvider: async () => ({
        ok: true,
        generatedAt: "2026-07-11T12:00:00.000Z",
        rows: [{ canonicalSymbol: "BTC", rank: 1, name: "Bitcoin", priceEur: 55_000, marketCapEur: 1_000_000_000_000 }],
        stats: { ranked: 1, unpriced: 0 },
      }),
    });
    const res = await app.inject({
      method: "GET",
      url: "/api/gsheet/crypto/portfolio",
      headers: { "x-gsheet-token": "secret" },
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(JSON.parse(res.body), {
      ok: true,
      generatedAt: "2026-07-11T12:00:00.000Z",
      rows: [{ canonicalSymbol: "BTC", rank: 1, name: "Bitcoin", priceEur: 55_000, marketCapEur: 1_000_000_000_000 }],
      stats: { ranked: 1, unpriced: 0 },
    });
    await app.close();
  });

  test("passes fresh=true to the crypto portfolio provider", async () => {
    const app = Fastify();
    let providerOpts: { fresh: boolean } | undefined;
    await app.register(gsheetPlugin, {
      token: "secret",
      cryptoPortfolioProvider: async (opts) => {
        providerOpts = opts;
        return { ok: true, generatedAt: "", rows: [], stats: { ranked: 0, unpriced: 0 } };
      },
    });

    const res = await app.inject({
      method: "GET",
      url: "/api/gsheet/crypto/portfolio?fresh=true",
      headers: { "x-gsheet-token": "secret" },
    });

    assert.equal(res.statusCode, 200);
    assert.deepEqual(providerOpts, { fresh: true });
    await app.close();
  });

  test("rejects arbitrary crypto portfolio query parameters", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, {
      token: "secret",
      cryptoPortfolioProvider: async () => ({ ok: true, generatedAt: "", rows: [], stats: { ranked: 0, unpriced: 0 } }),
    });
    const res = await app.inject({
      method: "GET",
      url: "/api/gsheet/crypto/portfolio?limit=100",
      headers: { "x-gsheet-token": "secret" },
    });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(JSON.parse(res.body), { error: "unexpected_query" });
    await app.close();
  });

  test("returns 503 when crypto portfolio provider fails", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, {
      token: "secret",
      cryptoPortfolioProvider: async () => { throw new Error("cmc down"); },
    });
    const res = await app.inject({
      method: "GET",
      url: "/api/gsheet/crypto/portfolio",
      headers: { "x-gsheet-token": "secret" },
    });
    assert.equal(res.statusCode, 503);
    assert.deepEqual(JSON.parse(res.body), { error: "crypto_portfolio_unavailable" });
    await app.close();
  });

  test("returns batch prices for gsheet tokens with valid token", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, {
      token: "secret",
      priceBatcher: async (input) => ({
        fxRate: 0.88,
        prices: Object.fromEntries(input.tokens.map((token) => [token.toLowerCase(), {
          priceEur: token.toLowerCase().endsWith("94") ? 0.0000066264 : null,
          priceUsd: token.toLowerCase().endsWith("94") ? 0.00000753 : null,
          source: token.toLowerCase().endsWith("94") ? "gt-batch" : null,
        }])),
      }),
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/prices",
      headers: { "x-gsheet-token": "secret" },
      payload: {
        chain: "base",
        tokens: [
          "0x8A9CF9AE6536127129727938CB1A6438273E4F94",
          "0xb2f5ff8516b1f231d778d249e8a488667c66bfc0",
        ],
      },
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(JSON.parse(res.body), {
      ok: true,
      chain: "BASE",
      fxRate: 0.88,
      prices: {
        "0x8a9cf9ae6536127129727938cb1a6438273e4f94": {
          priceEur: 0.0000066264,
          priceUsd: 0.00000753,
          source: "gt-batch",
        },
      },
      missing: ["0xb2f5ff8516b1f231d778d249e8a488667c66bfc0"],
    });
    await app.close();
  });

  test("rejects invalid gsheet price requests", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, { token: "secret" });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/prices",
      headers: { "x-gsheet-token": "secret" },
      payload: { chain: "base", tokens: ["not-a-contract"] },
    });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(JSON.parse(res.body), { error: "invalid_tokens" });
    await app.close();
  });

  test("returns gsheet scan results with valid token", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, {
      token: "secret",
      chainbaseStakingProvider: noChainbaseStakingProvider,
      priceBatcher: async () => ({ prices: {}, fxRate: 0.8781 }),
      scanRunner: async (input) => ({
        ok: true,
        chain: input.chain,
        chainName: "Base",
        vm: "EVM",
        timestamp: "2026-06-26T17:00:00.000Z",
        native: { symbol: "ETH", balance: 0.01, priceEur: 2100, valueEur: 21 },
        tokens: [{ symbol: "USDC", name: "USD Coin", contract: "0x0000000000000000000000000000000000000001", balance: 10, decimals: 6, priceEur: 0.86, valueEur: 8.6 }],
        totalValueEur: 29.6,
        errors: [],
        degraded: false,
        fxRate: 0.86,
        scanMs: 123,
        cacheStats: { hits: 1, misses: 2, stale: 0, skipped: 0 },
      }),
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/scan",
      headers: { "x-gsheet-token": "secret" },
      payload: {
        address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080",
        chain: "base",
        forceRefresh: true,
        strictTokens: true,
        customTokens: ["0x0000000000000000000000000000000000000001"],
      },
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(JSON.parse(res.body), {
      ok: true,
      chain: "BASE",
      chainName: "Base",
      vm: "EVM",
      timestamp: "2026-06-26T17:00:00.000Z",
      native: { symbol: "ETH", balance: 0.01, priceEur: 2100, valueEur: 21 },
      tokens: [{ symbol: "USDC", name: "USD Coin", contract: "0x0000000000000000000000000000000000000001", balance: 10, decimals: 6, priceEur: 0.86, valueEur: 8.6 }],
      blockedContracts: [],
      absurdPriceContracts: [],
      totalValueEur: 29.6,
      errors: [],
      degraded: false,
      fxRate: 0.86,
      scanMs: 123,
      cacheStats: { hits: 1, misses: 2, stale: 0, skipped: 0 },
      requestedTokens: [{ contract: "0x0000000000000000000000000000000000000001", status: "held" }],
    });
    await app.close();
  });

  test("reports held/zero/unknown per requested token, even in a non-degraded scan", async () => {
    const HELD = "0x0000000000000000000000000000000000000001";
    const ZERO = "0x0000000000000000000000000000000000000002";
    const FAILED = "0x0000000000000000000000000000000000000003";
    const SILENT = "0x0000000000000000000000000000000000000004";
    const app = Fastify();
    await app.register(gsheetPlugin, {
      token: "secret",
      chainbaseStakingProvider: noChainbaseStakingProvider,
      priceBatcher: async () => ({ prices: {}, fxRate: 0.86 }),
      scanRunner: async (input) => ({
        ok: true,
        chain: input.chain,
        chainName: "Base",
        vm: "EVM",
        timestamp: "2026-06-26T17:00:00.000Z",
        native: { symbol: "ETH", balance: 0, priceEur: null, valueEur: null },
        tokens: [{ symbol: "USDC", name: "USD Coin", contract: HELD, balance: 10, decimals: 6, priceEur: 0.86, valueEur: 8.6 }],
        totalValueEur: 8.6,
        errors: [],
        degraded: false,
        fxRate: 0.86,
        scanMs: 1,
        requestedTokens: [
          { contract: HELD, status: "held" },
          { contract: ZERO, status: "zero", reason: "live_consensus" },
          { contract: FAILED, status: "unknown", reason: "no_votes" },
        ],
      }),
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/scan",
      headers: { "x-gsheet-token": "secret" },
      payload: { address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080", chain: "base", strictTokens: true, customTokens: [HELD, ZERO, FAILED, SILENT] },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.degraded, false);
    assert.deepEqual(body.requestedTokens, [
      { contract: HELD, status: "held" },
      { contract: ZERO, status: "zero", reason: "live_consensus" },
      { contract: FAILED, status: "unknown", reason: "no_votes" },
      { contract: SILENT, status: "unknown", reason: "no_status" },
    ]);
    await app.close();
  });

  test("a failed price repair keeps the successful scan, marked degraded, instead of the empty fallback", async () => {
    const app = Fastify();
    let batcherCalls = 0;
    await app.register(gsheetPlugin, {
      token: "secret",
      chainbaseStakingProvider: noChainbaseStakingProvider,
      // A message shaped like a benign gap: relayed raw, it would have cleared the degraded flag.
      priceBatcher: async () => { batcherCalls += 1; throw new Error("LEAK price: NO_PRICE"); },
      scanRunner: async (input) => ({
        ok: true,
        chain: input.chain,
        chainName: "Base",
        vm: "EVM",
        timestamp: "2026-06-26T17:00:00.000Z",
        native: { symbol: "ETH", balance: 0.01, priceEur: 2100, valueEur: 21 },
        tokens: [
          { symbol: "USDC", name: "USD Coin", contract: "0x0000000000000000000000000000000000000001", balance: 10, decimals: 6, priceEur: 0.86, valueEur: 8.6 },
          { symbol: "AAA", name: "Token A", contract: "0x0000000000000000000000000000000000000002", balance: 5, decimals: 18, priceEur: 0, valueEur: 0 },
        ],
        totalValueEur: 29.6,
        errors: ["AAA price: NO_PRICE"],
        degraded: false,
        fxRate: 0.86,
        scanMs: 123,
        cacheStats: { hits: 1, misses: 2, stale: 0, skipped: 0 },
      }),
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/scan",
      headers: { "x-gsheet-token": "secret" },
      payload: { address: "0x0000000000000000000000000000000000000003", chain: "base", customTokens: ["0x0000000000000000000000000000000000000002"] },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(batcherCalls, 1, "the repair was attempted");
    const body = JSON.parse(res.body);
    assert.equal(body.degraded, true, "a partly priced scan is never presented as fresh");
    assert.equal(body.native.balance, 0.01, "the real balances are kept");
    assert.ok(body.tokens.some((t: { symbol: string; balance: number; priceEur: number }) => t.symbol === "USDC" && t.balance === 10 && t.priceEur === 0.86));
    const unpriced = body.tokens.find((t: { symbol: string }) => t.symbol === "AAA");
    assert.ok(unpriced, "the unpriced custom token is kept");
    assert.equal(unpriced.priceEur, null, "unknown price, never 0");
    assert.equal(unpriced.valueEur, null, "unknown value, never 0: the sheet's merge would overwrite the value it knows");
    assert.ok(body.errors.includes("[PRICE_REPAIR_FAILED] price_batch_failed"), "a stable code");
    assert.ok(!body.errors.some((e: string) => /LEAK/.test(e)), "the raw exception text is never relayed");
    assert.ok(!body.errors.some((e: string) => /WEB_SCAN_ERROR/.test(e)), "not the empty fallback");
    await app.close();
  });

  test("a failed price repair is always degrading, even next to a benign-looking text", async () => {
    const { hasDegradingErrors } = await import("../server-helpers.js");
    assert.equal(hasDegradingErrors(["[PRICE_REPAIR_FAILED] price_batch_failed"]), true);
    assert.equal(hasDegradingErrors(["[PRICE_REPAIR_FAILED] X price: NO_PRICE"]), true, "checked before the benign list");
    assert.equal(hasDegradingErrors(["AAA price: NO_PRICE"]), false, "a lone price gap stays benign");
    // Blocks too old to be searched are said, but the next reading cannot do better: a chain whose nodes accept few
    // blocks (Monad) would stay degraded for good, and the sheet would keep its old rows. A refused search can still end.
    assert.equal(hasDegradingErrors(["[logs] SKIPPED 26851 blocks since the last reading: too old to be searched"]), false);
    assert.equal(hasDegradingErrors(["[logs] PARTIAL coverage none of 0x1-0x2; pending 0x1-0x2; chunks 0/2"]), true);
  });

  test("a wallet re-read as empty from the short cache is not degraded, unless something else failed", async () => {
    const { hasDegradingErrors } = await import("../server-helpers.js");
    assert.equal(hasDegradingErrors(["[CACHED_EMPTY] wallet/chain has no assets (liveness verified)"]), false);
    assert.equal(hasDegradingErrors(["[CACHED_EMPTY] wallet/chain has no assets within TTL"]), false);
    assert.equal(hasDegradingErrors(["[CACHED_EMPTY] wallet/chain has no assets within TTL", "explorer HTTP 402 for BASE"]), true);
  });

  test("marks every requested token unknown when the scan itself fails", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, {
      token: "secret",
      chainbaseStakingProvider: noChainbaseStakingProvider,
      priceBatcher: async () => ({ prices: {}, fxRate: 0.86 }),
      scanRunner: async () => { throw new Error("rpc timeout"); },
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/scan",
      headers: { "x-gsheet-token": "secret" },
      payload: { address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080", chain: "base", customTokens: ["0x0000000000000000000000000000000000000001"] },
    });
    const body = JSON.parse(res.body);
    assert.equal(body.degraded, true);
    assert.deepEqual(body.requestedTokens, [{ contract: "0x0000000000000000000000000000000000000001", status: "unknown", reason: "scan_failed" }]);
    await app.close();
  });

  test("filters scam tokens from gsheet scan responses", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, {
      token: "secret",
      chainbaseStakingProvider: noChainbaseStakingProvider,
      priceBatcher: async () => ({ prices: {}, fxRate: 0.8781 }),
      scanRunner: async (input) => ({
        ok: true,
        chain: input.chain,
        chainName: "Base",
        vm: "EVM",
        timestamp: "2026-06-26T17:00:00.000Z",
        native: { symbol: "ETH", balance: 0.01, priceEur: 2100, valueEur: 21 },
        tokens: [
          { symbol: "USDC", name: "USD Coin", contract: "0x0000000000000000000000000000000000000001", balance: 10, decimals: 6, priceEur: 0.86, valueEur: 8.6 },
          { symbol: "ETHG", name: "Ethereum Games", contract: "0x0000000000000000000000000000000000000002", balance: 2_000_000, decimals: 18, priceEur: 0.25, valueEur: 500_000 },
        ],
        totalValueEur: 500_029.6,
        errors: [],
        degraded: false,
        fxRate: 0.86,
        scanMs: 123,
      }),
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/scan",
      headers: { "x-gsheet-token": "secret" },
      payload: { address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080", chain: "base" },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.deepEqual(body.tokens.map((t: { symbol: string }) => t.symbol), ["USDC"]);
    assert.equal(body.totalValueEur, 29.6);
    await app.close();
  });

  test("filters non-fungible badges from gsheet scan responses", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, {
      token: "secret",
      chainbaseStakingProvider: noChainbaseStakingProvider,
      priceBatcher: async () => ({ prices: {}, fxRate: 0.8781 }),
      scanRunner: async (input) => ({
        ok: true,
        chain: input.chain,
        chainName: "Scroll",
        vm: "EVM",
        timestamp: "2026-06-26T17:00:00.000Z",
        native: { symbol: "ETH", balance: 0.01, priceEur: 2100, valueEur: 21 },
        tokens: [
          { symbol: "USDC", name: "USD Coin", contract: "0x0000000000000000000000000000000000000001", balance: 10, decimals: 6, priceEur: 0.86, valueEur: 8.6 },
          { symbol: "RSH", name: "rhino.fi Scroll Hunter", contract: "0x0000000000000000000000000000000000000002", balance: 3, decimals: 0, priceEur: null, valueEur: null, type: "ERC721" },
          { symbol: "NMSS", name: "NomisScore", contract: "0x0000000000000000000000000000000000000003", balance: 1, decimals: 0, priceEur: null, valueEur: null },
          { symbol: "HANFT", name: "hypAtlasNFT", contract: "0x0000000000000000000000000000000000000004", balance: 13, decimals: 0, priceEur: null, valueEur: null },
          { symbol: "CUBE", name: "Layer3 CUBE", contract: "0x0000000000000000000000000000000000000005", balance: 94, decimals: 0, priceEur: null, valueEur: null },
          { symbol: "NMSSO", name: "NomisONFT", contract: "0x0000000000000000000000000000000006", balance: 1, decimals: 0, priceEur: null, valueEur: null },
          { symbol: "ORI", name: "originscroll", contract: "0x0000000000000000000000000000000000000007", balance: 1, decimals: 0, priceEur: null, valueEur: null },
          { symbol: "CWN-SCROLL", name: "Galxe - CWN on SCROLL", contract: "0x0000000000000000000000000000000000000008", balance: 6, decimals: 0, priceEur: null, valueEur: null },
          { symbol: "VILLAG", name: "Villager", contract: "0x0000000000000000000000000000000000000010", balance: 1, decimals: 0, priceEur: null, valueEur: null },
          { symbol: "SIDARB", name: "SPACE ID .arb Name", contract: "0x0000000000000000000000000000000000000011", balance: 1, decimals: 0, priceEur: null, valueEur: null },
          { symbol: "POWER", name: "Layer3 Infinity CUBE", contract: "0x0000000000000000000000000000000000000012", balance: 1, decimals: 0, priceEur: null, valueEur: null },
          { symbol: "SCR", name: "Scroll", contract: "0x0000000000000000000000000000000000000009", balance: 2, decimals: 18, priceEur: 0.5, valueEur: 1 },
        ],
        totalValueEur: 30.6,
        errors: ["RSH price: NO_PRICE", "NMSS price: NO_PRICE", "HANFT price: NO_PRICE", "CUBE price: NO_PRICE", "NMSSO price: NO_PRICE", "ORI price: NO_PRICE", "CWN-SCROLL price: NO_PRICE", "VILLAG price: NO_PRICE", "SIDARB price: NO_PRICE", "POWER price: NO_PRICE"],
        degraded: true,
        fxRate: 0.86,
        scanMs: 123,
        cacheStats: { hits: 1, misses: 2, stale: 0, skipped: 0 },
      }),
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/scan",
      headers: { "x-gsheet-token": "secret" },
      payload: { address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080", chain: "scroll" },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.deepEqual(body.tokens.map((t: { symbol: string }) => t.symbol), ["USDC", "SCR"]);
    assert.equal(body.totalValueEur, 30.6);
    assert.equal(body.cacheStats.nonFungibleFiltered, 10);
    assert.deepEqual(body.errors, []);
    assert.equal(body.degraded, false);
    await app.close();
  });

  test("filters generic no-price ERC20 airdrops without hiding known escrow tokens", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, {
      token: "secret",
      chainbaseStakingProvider: noChainbaseStakingProvider,
      priceBatcher: async () => ({ prices: {}, fxRate: 0.8781 }),
      scanRunner: async (input) => ({
        ok: true,
        chain: input.chain,
        chainName: "Arbitrum One",
        vm: "EVM",
        timestamp: "2026-06-28T15:27:02.000Z",
        native: { symbol: "ETH", balance: 0.001, priceEur: 1385, valueEur: 1.39 },
        tokens: [
          { symbol: "MOLE", name: "Molecular Token", contract: "0x19d0899464dea847ad0a5b7d42f3ce0592542f9a", balance: 100, decimals: 18, priceEur: null, valueEur: null },
          { symbol: "Runes", name: "Runes Token", contract: "0x5667a1dcc1e9a9f5e41bd040856c26cba474017d", balance: 47240, decimals: 18, priceEur: null, valueEur: null },
          { symbol: "xGRAIL", name: "Camelot escrowed token", contract: "0x3caae25ee616f2c8e13c74da0813402eae3f496b", balance: 0.00000058, decimals: 18, priceEur: null, valueEur: null },
        ],
        totalValueEur: 1.39,
        errors: ["MOLE price: NO_PRICE", "Runes price: NO_PRICE", "xGRAIL price: NO_PRICE"],
        degraded: true,
        fxRate: 0.8781,
        scanMs: 123,
      }),
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/scan",
      headers: { "x-gsheet-token": "secret" },
      payload: { address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080", chain: "arbitrum_one" },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.deepEqual(body.tokens.map((t: { symbol: string }) => t.symbol), ["xGRAIL"]);
    assert.deepEqual(body.errors, ["xGRAIL price: NO_PRICE"]);
    await app.close();
  });

  test("filters no-market Base tokens and reports them via cacheStats badge", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, {
      token: "secret",
      chainbaseStakingProvider: noChainbaseStakingProvider,
      priceBatcher: async () => ({ prices: {}, fxRate: 0.8781 }),
      scanRunner: async (input) => ({
        ok: true,
        chain: input.chain,
        chainName: "Base",
        vm: "EVM",
        timestamp: "2026-06-28T16:30:00.000Z",
        native: { symbol: "ETH", balance: 0.05, priceEur: 1385, valueEur: 69.25 },
        tokens: [
          { symbol: "USDC", name: "USD Coin", contract: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", balance: 100, decimals: 6, priceEur: 0.88, valueEur: 88 },
          { symbol: "Surprise", name: "Surprise", contract: "0xa973bc7ff3a4b05a8fde036b33a4431e3bc582c4", balance: 224253, decimals: 18, priceEur: null, valueEur: null },
          { symbol: "BARAN", name: "Baran Bakery", contract: "0x0dfd116f3b94062de121836550559836efdfec4f", balance: 109341, decimals: 18, priceEur: null, valueEur: null },
          { symbol: "STRETCH", name: "STRETCH", contract: "0x8b8c85c61d33a7f7df7661ea4e69a34502aafca3", balance: 138432, decimals: 18, priceEur: null, valueEur: null },
          { symbol: "JRA", name: "TwyneFamily$", contract: "0xf37d0e4ea93aca7e0d3afa9df2a7774cf5bdd583", balance: 102232, decimals: 18, priceEur: null, valueEur: null },
          { symbol: "ZAY", name: "Zay61", contract: "0x26095fbf2a0f8332408198e7a89b7d54fae19bb7", balance: 97315, decimals: 18, priceEur: null, valueEur: null },
          { symbol: "FLIPIT", name: "Flip It", contract: "0xea6b729919db1ea6b7aeb5e69b9b9ef746fa5d90", balance: 29500, decimals: 18, priceEur: null, valueEur: null },
          { symbol: "WC", name: "Warplet Community", contract: "0x2632ca8e93ad5ea63beb1a480d4b73589993db07", balance: 100000, decimals: 18, priceEur: null, valueEur: null },
        ],
        totalValueEur: 157.25,
        errors: [
          "Surprise price: NO_PRICE",
          "BARAN price: NO_PRICE",
          "STRETCH price: NO_PRICE",
          "JRA price: NO_PRICE",
          "ZAY price: NO_PRICE",
          "FLIPIT price: NO_PRICE",
          "WC price: NO_PRICE",
        ],
        degraded: true,
        fxRate: 0.8781,
        scanMs: 123,
      }),
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/scan",
      headers: { "x-gsheet-token": "secret" },
      payload: { address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080", chain: "base" },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.deepEqual(body.tokens.map((t: { symbol: string }) => t.symbol), ["USDC"]);
    assert.equal(body.cacheStats.noMarketFiltered, 7);
    assert.deepEqual(body.cacheStats.noMarketSymbols, ["Surprise", "BARAN", "STRETCH", "JRA", "ZAY", "FLIPIT", "WC"]);
    assert.deepEqual(body.errors, []);
    assert.equal(body.totalValueEur, 157.25);
    await app.close();
  });

  test("does not filter custom tokens even when they have no price", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, {
      token: "secret",
      chainbaseStakingProvider: noChainbaseStakingProvider,
      scanRunner: async (input) => ({
        ok: true,
        chain: input.chain,
        chainName: "Base",
        vm: "EVM",
        timestamp: "2026-06-28T16:30:00.000Z",
        native: { symbol: "ETH", balance: 0.01, priceEur: 1385, valueEur: 13.85 },
        tokens: [
          { symbol: "CUSTOM", name: "Custom Token", contract: "0x1111111111111111111111111111111111111111", balance: 1000, decimals: 18, priceEur: null, valueEur: null },
        ],
        totalValueEur: 13.85,
        errors: ["CUSTOM price: NO_PRICE"],
        degraded: true,
        fxRate: 0.8781,
        scanMs: 123,
      }),
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/scan",
      headers: { "x-gsheet-token": "secret" },
      payload: {
        address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080",
        chain: "base",
        customTokens: ["0x1111111111111111111111111111111111111111"],
      },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.deepEqual(body.tokens.map((t: { symbol: string }) => t.symbol), ["CUSTOM"]);
    assert.equal(body.cacheStats, undefined, "no cacheStats in original, noMarketFiltered must not be added");
    await app.close();
  });

  test("custom tokens do not bypass explicit NFT filters", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, {
      token: "secret",
      chainbaseStakingProvider: noChainbaseStakingProvider,
      scanRunner: async (input) => ({
        ok: true,
        chain: input.chain,
        chainName: "Base",
        vm: "EVM",
        timestamp: "2026-06-30T04:22:36.000Z",
        native: { symbol: "ETH", balance: 0.01, priceEur: 1385, valueEur: 13.85 },
        tokens: [
          { symbol: "KEEP", name: "Custom Token", contract: "0x1111111111111111111111111111111111111111", balance: 1000, decimals: 18, priceEur: null, valueEur: null },
          { symbol: "BASF", name: "Base SuperFest Wristband", contract: "0xa295bed246c51ee4848bc71f496d0ddd03cb296d", balance: 1, decimals: 0, priceEur: null, valueEur: null },
        ],
        totalValueEur: 13.85,
        errors: ["KEEP price: NO_PRICE", "BASF price: NO_PRICE"],
        degraded: true,
        fxRate: 0.8781,
        scanMs: 123,
      }),
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/scan",
      headers: { "x-gsheet-token": "secret" },
      payload: {
        address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080",
        chain: "base",
        customTokens: [
          "0x1111111111111111111111111111111111111111",
          "0xa295bed246c51ee4848bc71f496d0ddd03cb296d",
        ],
      },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.deepEqual(body.tokens.map((t: { symbol: string }) => t.symbol), ["KEEP"]);
    assert.equal(body.totalValueEur, 13.85);
    assert.equal(body.cacheStats.nonFungibleFiltered, 1);
    await app.close();
  });

  test("passes the time of the chain's last block on, without calling a halted chain degraded", async () => {
    const scan = async (chainHead?: unknown) => {
      const lines: Array<Record<string, unknown>> = [];
      const app = Fastify({ logger: { level: "info", stream: { write: (line: string) => { lines.push(JSON.parse(line)); } } } });
      await app.register(gsheetPlugin, {
        token: "secret",
        scanRunner: async () => ({
          ok: true, chain: "ZETACHAIN", vm: "EVM", native: { symbol: "ZETA", balance: 3 }, tokens: [], errors: [], degraded: false, fxRate: 0.9,
          ...(chainHead ? { chainHead } : {}),
        }),
      } as never);
      const body = (await app.inject({
        method: "POST", url: "/api/gsheet/scan", headers: { "x-gsheet-token": "secret" },
        payload: { address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080", chain: "ZETACHAIN" },
      })).json();
      await app.close();
      return { body, timing: lines.find((line) => line.msg === "gsheet scan timing") };
    };
    const halted = await scan({ lastBlockAt: "2026-12-10T04:57:44.000Z", halted: true });
    assert.deepEqual(halted.body.chainHead, { lastBlockAt: "2026-12-10T04:57:44.000Z", halted: true });
    assert.equal(halted.body.degraded, false);
    assert.equal(halted.timing?.chainHalted, true);
    const unread = await scan();
    assert.equal("chainHead" in unread.body, false);
    assert.equal(unread.timing && "chainHalted" in unread.timing, false);
  });

  test("tells the sheet when an unreadable requested token is an NFT, which is filtered even when read with a price", async () => {
    const [dead, coin, read, plain] = ["1", "2", "3", "4"].map((digit) => "0x" + digit.repeat(40)) as [string, string, string, string];
    const lines: Array<Record<string, unknown>> = [];
    const app = Fastify({ logger: { level: "info", stream: { write: (line: string) => { lines.push(JSON.parse(line)); } } } });
    await app.register(gsheetPlugin, {
      token: "secret",
      scanRunner: async () => ({
        ok: true, chain: "ARBITRUM_ONE", vm: "EVM", native: { symbol: "ETH", balance: 0 },
        tokens: [
          { contract: read, symbol: "RAIN", name: "Rainbows", balance: 1, decimals: 0, priceEur: 2, valueEur: 2, nonFungible: true },
          { contract: plain, symbol: "PLAIN", name: "Plain", balance: 1, decimals: 0, priceEur: null, valueEur: null, nonFungible: true },
        ],
        errors: [], degraded: false, fxRate: 0.9,
        requestedTokens: [
          { contract: dead, status: "unknown", reason: "non_erc20_skip", nonFungible: true },
          { contract: coin, status: "unknown", reason: "no_votes" },
          { contract: read, status: "held", reason: "multicall", nonFungible: true },
        ],
      }),
    } as never);
    const body = (await app.inject({
      method: "POST", url: "/api/gsheet/scan", headers: { "x-gsheet-token": "secret" },
      payload: { address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080", chain: "ARBITRUM_ONE", customTokens: [dead, coin, read] },
    })).json();
    assert.deepEqual(body.tokens, []);
    assert.deepEqual(body.requestedTokens, [
      { contract: dead, status: "unknown", reason: "non_erc20_skip", filteredBy: "nft" },
      { contract: coin, status: "unknown", reason: "no_votes" },
      { contract: read, status: "held", reason: "multicall" },
    ]);
    // A value never leaves the total without a trace: a count, in the answer and in the log, and the
    // contracts in the answer only (the unpriced one is not listed).
    assert.equal(body.cacheStats.pricedNonFungibleFiltered, 1);
    assert.deepEqual(body.cacheStats.pricedNonFungibleContracts, [read]);
    const timing = lines.find((line) => line.msg === "gsheet scan timing");
    assert.equal(timing?.pricedNonFungibleFiltered, 1);
    assert.ok(!JSON.stringify(lines).includes(read));
    await app.close();
  });

  test("lists at most 20 priced NFTs in lower case, counts them all, and lists nothing when none was priced", async () => {
    const nft = (i: number, priceEur: number | null) => ({
      contract: "0xAB" + String(i).padStart(38, "0"), symbol: `NFT${i}`, name: `Nft ${i}`, balance: 1, decimals: 0, priceEur, valueEur: priceEur, nonFungible: true,
    });
    const scan = async (tokens: unknown[]) => {
      const app = Fastify({ logger: false });
      await app.register(gsheetPlugin, {
        token: "secret",
        scanRunner: async () => ({ ok: true, chain: "ZETACHAIN", vm: "EVM", native: { symbol: "ZETA", balance: 0 }, tokens, errors: [], degraded: false, fxRate: 0.9 }),
      } as never);
      const body = (await app.inject({
        method: "POST", url: "/api/gsheet/scan", headers: { "x-gsheet-token": "secret" },
        payload: { address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080", chain: "ZETACHAIN" },
      })).json();
      await app.close();
      return body.cacheStats;
    };
    const many = await scan(Array.from({ length: 25 }, (_, i) => nft(i, 2)));
    assert.equal(many.pricedNonFungibleFiltered, 25);
    assert.equal(many.pricedNonFungibleContracts.length, 20);
    assert.equal(many.pricedNonFungibleContracts[0], "0xab" + "0".repeat(38));
    const none = await scan([nft(1, null)]);
    assert.equal(none.nonFungibleFiltered, 1);
    assert.equal("pricedNonFungibleContracts" in none, false);
  });

  test("logs how many requested tokens got each status and reason, never the tokens nor the wallet", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const app = Fastify({ logger: { level: "info", stream: { write: (line: string) => { lines.push(JSON.parse(line)); } } } });
    const mints = ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", "So11111111111111111111111111111111111111112", "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN"];
    const address = "C6VMzMZSCCm9kyq2v1AmAYd2qccDJevHPXr7CFH3NJSY";
    await app.register(gsheetPlugin, {
      token: "secret",
      chainbaseStakingProvider: noChainbaseStakingProvider,
      scanRunner: async (input) => ({
        ok: true, chain: input.chain, chainName: "Solana", vm: "SVM", timestamp: "2026-12-22T12:00:00.000Z",
        native: { symbol: "SOL", balance: 0, priceEur: null, valueEur: null },
        tokens: [], totalValueEur: 0, errors: [], degraded: false, fxRate: 0.93, scanMs: 10,
        requestedTokens: [
          { contract: mints[0]!, status: "zero" },
          { contract: mints[1]!, status: "unknown", reason: "empty_uncorroborated" },
          { contract: mints[2]!, status: "unknown", reason: "empty_uncorroborated" },
          { contract: mints[3]!, status: "unknown", reason: `failed for ${address}` },
        ],
      }),
    });
    const res = await app.inject({ method: "POST", url: "/api/gsheet/scan", headers: { "x-gsheet-token": "secret" }, payload: { address, chain: "solana", customTokens: mints } });
    assert.equal(res.statusCode, 200);
    const timing = lines.find((line) => line.msg === "gsheet scan timing");
    assert.deepEqual(timing?.requested, { zero: 1, "unknown:empty_uncorroborated": 2, "unknown:other": 1 });
    const written = JSON.stringify(timing).toLowerCase();
    for (const secret of [address, ...mints]) assert.ok(!written.includes(secret.toLowerCase()));
    await app.close();
  });

  test("neutralizes absurd token prices without deleting real tokens", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, {
      token: "secret",
      chainbaseStakingProvider: noChainbaseStakingProvider,
      scanRunner: async (input) => ({
        ok: true,
        chain: input.chain,
        chainName: "Base",
        vm: "EVM",
        timestamp: "2026-06-30T04:22:36.000Z",
        native: { symbol: "ETH", balance: 0.01, priceEur: 1385, valueEur: 13.85 },
        tokens: [
          { symbol: "CYBER", name: "CyberConnect", contract: "0x14778860e937f509e651192a90589de711fb88a9", balance: 1, decimals: 18, priceEur: 2.61712e18, valueEur: 2.61712e18 },
          { symbol: "BONSAI", name: "Bonsai Token", contract: "0x474f4cb764df9da079d94052fed39625c147c12c", balance: 1491.775, decimals: 18, priceEur: 0.000073, valueEur: 0.1089 },
        ],
        totalValueEur: 2.61712e18,
        errors: [],
        degraded: false,
        fxRate: 0.8781,
        scanMs: 123,
      }),
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/scan",
      headers: { "x-gsheet-token": "secret" },
      payload: {
        address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080",
        chain: "base",
        customTokens: ["0x14778860e937f509e651192a90589de711fb88a9"],
      },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.tokens[0].symbol, "CYBER");
    assert.equal(body.tokens[0].priceEur, null);
    assert.equal(body.tokens[0].valueEur, null);
    assert.equal(body.tokens[1].symbol, "BONSAI");
    assert.equal(body.tokens[1].priceEur, 0.000073);
    assert.equal(body.totalValueEur, 13.96);
    assert.deepEqual(body.errors, ["CYBER price: ABSURD_PRICE"]);
    assert.deepEqual(body.absurdPriceContracts, ["0x14778860e937f509e651192a90589de711fb88a9"], "the contract, since a symbol can be shared");
    assert.equal(body.degraded, true);
    await app.close();
  });

  test("a big value is believed for a main token at its own address, never for its name alone", async () => {
    const app = Fastify();
    const row = (contract: string, priceEur: number, balance: number) => ({ symbol: "WETH", name: "Wrapped Ether", contract, balance, decimals: 18, priceEur, valueEur: priceEur * balance });
    await app.register(gsheetPlugin, {
      token: "secret",
      chainbaseStakingProvider: noChainbaseStakingProvider,
      scanRunner: async (input) => ({
        ok: true, chain: input.chain, chainName: "Base", vm: "EVM", timestamp: "2026-06-30T04:22:36.000Z",
        native: { symbol: "ETH", balance: 0, priceEur: 2000, valueEur: 0 },
        tokens: [
          row("0x4200000000000000000000000000000000000006", 2000, 100),
          row("0x1111111111111111111111111111111111111111", 2000, 100),
          row("0x2222222222222222222222222222222222222222", 0.9, 10_000_000),
        ],
        totalValueEur: 9_400_000, errors: [], degraded: false, fxRate: 0.8781, scanMs: 123,
      }),
    });
    const res = await app.inject({ method: "POST", url: "/api/gsheet/scan", headers: { "x-gsheet-token": "secret" }, payload: { address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080", chain: "base" } });
    const body = JSON.parse(res.body);
    assert.deepEqual(body.tokens.map((t: { valueEur: number | null }) => t.valueEur), [200_000, null, null]);
    await app.close();
  });

  test("neutralizes implausible long-tail token values without marking the token as scam", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, {
      token: "secret",
      chainbaseStakingProvider: noChainbaseStakingProvider,
      scanRunner: async (input) => ({
        ok: true,
        chain: input.chain,
        chainName: "Base",
        vm: "EVM",
        timestamp: "2026-06-30T05:22:36.000Z",
        native: { symbol: "ETH", balance: 0.01, priceEur: 1385, valueEur: 13.85 },
        tokens: [
          { symbol: "BONSAI", name: "Bonsai Token", contract: "0x474f4cb764df9da079d94052fed39625c147c12c", balance: 1491.775, decimals: 18, priceEur: 73.23642618, valueEur: 109252.2697 },
        ],
        totalValueEur: 109266.12,
        errors: [],
        degraded: false,
        fxRate: 0.8781,
        scanMs: 123,
      }),
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/scan",
      headers: { "x-gsheet-token": "secret" },
      payload: {
        address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080",
        chain: "base",
        customTokens: ["0x474f4cb764df9da079d94052fed39625c147c12c"],
      },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.tokens[0].symbol, "BONSAI");
    assert.equal(body.tokens[0].priceEur, null);
    assert.equal(body.tokens[0].valueEur, null);
    assert.equal(body.totalValueEur, 13.85);
    assert.deepEqual(body.errors, ["BONSAI price: ABSURD_PRICE"]);
    assert.equal(body.degraded, true);
    await app.close();
  });

  test("does not filter custom SVM mints even when they have no price", async () => {
    const app = Fastify();
    const usdcMint = "uSd2czE61Evaf76RNbq4KPpXnkiL3irdzgLFUMe3NoG";
    await app.register(gsheetPlugin, {
      token: "secret",
      chainbaseStakingProvider: noChainbaseStakingProvider,
      scanRunner: async (input) => ({
        ok: true,
        chain: input.chain,
        chainName: "Fogo",
        vm: "SVM",
        timestamp: "2026-06-29T12:30:00.000Z",
        native: { symbol: "FOGO", balance: 0, priceEur: 0.01, valueEur: 0 },
        tokens: [
          { symbol: "USDC.s", name: "USDC", mint: usdcMint, balance: 1, decimals: 6, priceEur: null, valueEur: null },
        ],
        totalValueEur: 0,
        errors: ["USDC.s price: NO_PRICE"],
        degraded: true,
        fxRate: 0.8781,
        scanMs: 123,
      }),
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/scan",
      headers: { "x-gsheet-token": "secret" },
      payload: {
        address: "11111111111111111111111111111114k",
        chain: "fogo",
        customTokens: [usdcMint],
      },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.deepEqual(body.tokens.map((t: { symbol: string }) => t.symbol), ["USDC.s"]);
    assert.equal(body.cacheStats, undefined, "protected SVM mints must not count as no-market filtered");
    await app.close();
  });

  test("does not filter chain-known SVM mints even when they have no price", async () => {
    const app = Fastify();
    const chaseMint = "GPK71dya1H975s3U4gYaJjrRCp3BGyAD8fmZCtSmBCcz";
    await app.register(gsheetPlugin, {
      token: "secret",
      chainbaseStakingProvider: noChainbaseStakingProvider,
      scanRunner: async (input) => ({
        ok: true,
        chain: input.chain,
        chainName: "Fogo",
        vm: "SVM",
        timestamp: "2026-06-29T12:30:00.000Z",
        native: { symbol: "FOGO", balance: 0, priceEur: 0.01, valueEur: 0 },
        tokens: [
          { symbol: "CHASE", name: "Chase Dog", mint: chaseMint, balance: 375.982715254, decimals: 9, priceEur: null, valueEur: null },
        ],
        totalValueEur: 0,
        errors: ["CHASE price: NO_PRICE"],
        degraded: true,
        fxRate: 0.8781,
        scanMs: 123,
      }),
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/scan",
      headers: { "x-gsheet-token": "secret" },
      payload: {
        address: "11111111111111111111111111111114k",
        chain: "fogo",
      },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.deepEqual(body.tokens.map((t: { symbol: string }) => t.symbol), ["CHASE"]);
    assert.equal(body.cacheStats, undefined, "chain-known SVM mints must not count as no-market filtered");
    await app.close();
  });

  test("repairs missing gsheet scan token prices with the price batcher", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, {
      token: "secret",
      scanRunner: async (input) => ({
        ok: true,
        chain: input.chain,
        chainName: "Base",
        vm: "EVM",
        timestamp: "2026-06-26T17:00:00.000Z",
        native: { symbol: "ETH", balance: 0.01, priceEur: 2100, valueEur: 21 },
        tokens: [
          { symbol: "TELL", name: "tell you straight", contract: "0xed9bba84974a06e3886fa6228b27de43c93b4147", balance: 19500, decimals: 18, priceEur: null, valueEur: null },
        ],
        totalValueEur: 21,
        errors: ["TELL price: NO_PRICE"],
        degraded: true,
        fxRate: 0.86,
        scanMs: 123,
      }),
      priceBatcher: async () => ({
        fxRate: 0.86,
        prices: {
          "0xed9bba84974a06e3886fa6228b27de43c93b4147": { priceEur: 0.00002, priceUsd: 0.000023, source: "gt-retry" },
        },
      }),
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/scan",
      headers: { "x-gsheet-token": "secret" },
      payload: { address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080", chain: "base" },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.tokens[0].priceEur, 0.00002);
    assert.equal(body.tokens[0].valueEur, 0.39);
    assert.equal(body.totalValueEur, 21.39);
    await app.close();
  });

  test("price repair gives no value a pool could not pay, except to the tokens the sheet's owner filed", async () => {
    const contract = "0xed9bba84974a06e3886fa6228b27de43c93b4147";
    const app = Fastify();
    await app.register(gsheetPlugin, {
      token: "secret",
      scanRunner: async (input) => ({
        ok: true, chain: input.chain, chainName: "Base", vm: "EVM", timestamp: "2026-12-23T14:00:00.000Z",
        native: { symbol: "ETH", balance: 0.01, priceEur: 2100, valueEur: 21 },
        tokens: [{ symbol: "TELL", name: "tell you straight", contract, balance: 19500, decimals: 18, priceEur: null, valueEur: null }],
        totalValueEur: 21, errors: [], degraded: false, fxRate: 0.86, scanMs: 123,
      }),
      priceBatcher: async () => ({ fxRate: 0.86, prices: { [contract]: { priceEur: 2, priceUsd: 2.3, source: "dex", maxValueEur: 430 } } }),
    });
    const read = async (fields: Record<string, unknown>) => {
      const res = await app.inject({
        method: "POST", url: "/api/gsheet/scan", headers: { "x-gsheet-token": "secret" },
        payload: { address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080", chain: "base", ...fields },
      });
      const body = JSON.parse(res.body);
      return res.statusCode === 200 ? [body.tokens[0]?.priceEur, body.totalValueEur] : [res.statusCode, body.error];
    };
    const upper = contract.toUpperCase().replace("0X", "0x");
    assert.deepEqual(await read({ heldContracts: [contract], filedContracts: [] }), [null, 21], "shown already does not mean owned");
    assert.deepEqual(await read({ heldContracts: [contract] }), [2, 39021], "the sheet could not tell what is owned: no price is taken away");
    assert.deepEqual(await read({ filedContracts: [upper] }), [2, 39021]);
    assert.deepEqual(await read({ customTokens: [upper] }), [2, 39021]);
    assert.deepEqual(await read({ customTokens: [upper], filedContracts: [] }), [null, 21], "asked for does not mean owned either");
    assert.deepEqual(await read({ filedContracts: "nope" }), [400, "invalid_filed_contracts"]);
    assert.deepEqual(await read({ filedContracts: Array.from({ length: 301 }, (_, i) => `0x${i}`) }), [400, "too_many_filed_contracts"]);
    await app.close();
  });

  test("price repair applies the limit of our own list with the real price reader", async () => {
    const core = await import("@wcore/core");
    const contract = core.TOKEN_REGISTRY.BASE!.find((t) => t.symbol === "LOUDER")!.contract.toLowerCase();
    const cache = new core.MemoryCacheStore();
    await new core.RedisPricingCache(cache).setPrice(`base:${contract}`, { priceEur: 2, ts: Date.now(), source: "dex", depthUsd: 60, symbol: "LOUDER" });
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({ rates: { EUR: 0.9, USD: 1.1 } }), { status: 200 })) as typeof fetch;
    const app = Fastify();
    try {
      await app.register(gsheetPlugin, {
        token: "secret", cache,
        scanRunner: async (input) => ({
          ok: true, chain: input.chain, chainName: "Base", vm: "EVM", timestamp: "2026-12-25T18:00:00.000Z",
          native: { symbol: "ETH", balance: 0.01, priceEur: 2100, valueEur: 21 },
          tokens: [{ symbol: "LOUDER", name: "Louder", contract, balance: 19500, decimals: 18, priceEur: null, valueEur: null }],
          totalValueEur: 21, errors: [], degraded: false, fxRate: 0.9, scanMs: 1,
        }),
      });
      const read = async (filedContracts: string[]) => {
        const res = await app.inject({
          method: "POST", url: "/api/gsheet/scan", headers: { "x-gsheet-token": "secret" },
          payload: { address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080", chain: "base", heldContracts: [contract], filedContracts },
        });
        return JSON.parse(res.body).tokens[0]?.priceEur;
      };
      assert.equal(await read([contract]), 2, "filed by the owner");
      assert.equal(await read([]), null, "on our own list only");
    } finally {
      globalThis.fetch = previousFetch;
      await app.close();
    }
  });

  test("price repair keeps the stale label and observation time of a cache-stale price", async () => {
    const staleTs = Date.parse("2026-06-26T15:00:00.000Z");
    const app = Fastify();
    await app.register(gsheetPlugin, {
      token: "secret",
      scanRunner: async (input) => ({
        ok: true,
        chain: input.chain,
        chainName: "Base",
        vm: "EVM",
        timestamp: "2026-06-26T17:00:00.000Z",
        native: { symbol: "ETH", balance: 0.01, priceEur: 2100, valueEur: 21 },
        tokens: [
          { symbol: "TELL", name: "tell you straight", contract: "0xed9bba84974a06e3886fa6228b27de43c93b4147", balance: 19500, decimals: 18, priceEur: null, valueEur: null },
        ],
        totalValueEur: 21,
        errors: ["TELL price: NO_PRICE"],
        degraded: true,
        fxRate: 0.86,
        scanMs: 123,
      }),
      priceBatcher: async () => ({
        fxRate: 0.86,
        prices: {
          "0xed9bba84974a06e3886fa6228b27de43c93b4147": { priceEur: 0.00002, priceUsd: 0.000023, source: "cache-stale", priceTs: staleTs },
        },
      }),
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/scan",
      headers: { "x-gsheet-token": "secret" },
      payload: { address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080", chain: "base" },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.tokens[0].priceSource, "cache-stale");
    assert.equal(body.tokens[0].priceStale, true, "STALE_IS_NOT_FRESH");
    assert.equal(body.tokens[0].priceTs, staleTs, "the GSheet must not re-stamp a stale price with now");
    await app.close();
  });

  test("drops a hard-blocked scam token even when passed as a custom token", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, {
      token: "secret",
      scanRunner: async (input) => ({
        ok: true,
        chain: input.chain,
        chainName: "zkSync Era",
        vm: "EVM",
        timestamp: "2026-08-10T17:00:00.000Z",
        native: { symbol: "ETH", balance: 0.01, priceEur: 2100, valueEur: 21 },
        tokens: [
          { symbol: "ZK", name: "zkanalyst", contract: "0x2937489455711b275e854fb8e2238d0b7cc5fa7b", balance: 1, decimals: 18, priceEur: 0.0068, valueEur: 0.0068 },
        ],
        totalValueEur: 21,
        errors: [],
        degraded: false,
        fxRate: 0.86,
        scanMs: 123,
      }),
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/scan",
      headers: { "x-gsheet-token": "secret" },
      payload: { address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080", chain: "zksync_era", strictTokens: true, customTokens: ["0x2937489455711b275e854fb8e2238d0b7cc5fa7b"] },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.tokens.length, 0, "blocked scam custom token must be filtered out");
    assert.deepEqual(body.blockedContracts, ["0x2937489455711b275e854fb8e2238d0b7cc5fa7b"], "blocked contract must be reported for gsheet cache purge");
    await app.close();
  });

  test("filters a heuristic scam verdict even when the contract is protected via customTokens", async () => {
    const app = Fastify();
    // Real BSC dusting case: vanity factory address (ÔÇª4444) + dust value.
    // The GSheet re-injects every cached contract into customTokens, so this
    // contract arrives "protected" ÔÇö a heuristic scam verdict must still win.
    const vanity = "0x192d50c369192e492df0aaecdf79d95172fd4444";
    await app.register(gsheetPlugin, {
      token: "secret",
      scanRunner: async (input) => ({
        ok: true,
        chain: input.chain,
        chainName: "Ethereum",
        vm: "EVM",
        timestamp: "2026-08-26T17:00:00.000Z",
        native: { symbol: "ETH", balance: 0.01, priceEur: 2100, valueEur: 21 },
        tokens: [
          { symbol: "MCNUGGETS", name: "McNuggets", contract: vanity, balance: 1000, decimals: 18, priceEur: 0.0000024, valueEur: 0.0024 },
        ],
        totalValueEur: 21,
        errors: [],
        degraded: false,
        fxRate: 0.86,
        scanMs: 123,
      }),
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/scan",
      headers: { "x-gsheet-token": "secret" },
      payload: { address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080", chain: "ethereum", strictTokens: true, customTokens: [vanity] },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.tokens.length, 0, "heuristic scam must be filtered despite customTokens protection");
    assert.deepEqual(body.blockedContracts, [vanity], "contract must be reported for gsheet cache purge");
    await app.close();
  });

  test("filters a GT-confirmed scam even when protected via customTokens", async () => {
    const app = Fastify();
    const vbtc = "0x992d55321d3e8f5778b11a3789467c4711fe580c";
    await app.register(gsheetPlugin, {
      token: "secret",
      scamEnrichment: {
        loader: async () => new Map([[vbtc, {
          goPlus: { available: true, isHoneypot: false, isBlacklisted: false },
          gt: { available: true, gtScore: 38.8, holderCount: 296160, holderDistribution: { top_10: 100, rest: 0 } },
        }]]),
        logDecision: () => {},
      },
      scanRunner: async (input) => ({
        ok: true,
        chain: input.chain,
        chainName: "BNB Chain",
        vm: "EVM",
        timestamp: "2026-08-27T01:00:00.000Z",
        native: { symbol: "BNB", balance: 0.01, priceEur: 600, valueEur: 6 },
        tokens: [{ symbol: "vBTC", name: "vBTC", contract: vbtc, balance: 3226, decimals: 18, priceEur: 0.000004822, valueEur: 0.0156 }],
        totalValueEur: 6.0156,
        errors: [],
        degraded: false,
        fxRate: 0.86,
        scanMs: 123,
      }),
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/scan",
      headers: { "x-gsheet-token": "secret" },
      payload: { address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080", chain: "bsc", strictTokens: true, customTokens: [vbtc] },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.tokens.length, 0, "GT structural scam must override customTokens protection");
    assert.deepEqual(body.blockedContracts, [vbtc]);
    await app.close();
  });

  test("reports hard-blocked Trump/Shib/Doge impersonators as blockedContracts", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, {
      token: "secret",
      scanRunner: async (input) => ({
        ok: true,
        chain: input.chain,
        chainName: "Ethereum",
        vm: "EVM",
        timestamp: "2026-08-21T17:00:00.000Z",
        native: { symbol: "ETH", balance: 0.01, priceEur: 2100, valueEur: 21 },
        tokens: [
          { symbol: "DOGE", name: "Trump Doge", contract: "0x290b3b9f7661a6834135be44c3475aef987fa3b2", balance: 1, decimals: 18, priceEur: 0.000008995612, valueEur: 0.000008995612 },
          { symbol: "DOGE", name: "Royal Doge", contract: "0x05cd8430676f04b63b33c1ece124818858edfc4f", balance: 1, decimals: 18, priceEur: 0.000002777048, valueEur: 0.000002777048 },
          { symbol: "SHIB", name: "Trump Shib", contract: "0x5497b1ab5bb59b194e25764ea0b61871b122a43f", balance: 1, decimals: 18, priceEur: 0.000000937208, valueEur: 0.000000937208 },
          { symbol: "USDC", name: "USD Coin", contract: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", balance: 10, decimals: 6, priceEur: 0.86, valueEur: 8.6 },
        ],
        totalValueEur: 21.0086,
        errors: [],
        degraded: false,
        fxRate: 0.86,
        scanMs: 123,
      }),
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/scan",
      headers: { "x-gsheet-token": "secret" },
      payload: { address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080", chain: "ethereum" },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.deepEqual(body.tokens.map((t: { symbol: string }) => t.symbol), ["USDC"]);
    assert.deepEqual(body.blockedContracts.sort(), [
      "0x05cd8430676f04b63b33c1ece124818858edfc4f",
      "0x290b3b9f7661a6834135be44c3475aef987fa3b2",
      "0x5497b1ab5bb59b194e25764ea0b61871b122a43f",
    ].sort());
    await app.close();
  });

  test("price repair forwards forceRefresh so stale Redis prices are skipped", async () => {
    const app = Fastify();
    let sawForceRefresh: boolean | undefined;
    await app.register(gsheetPlugin, {
      token: "secret",
      scanRunner: async (input) => ({
        ok: true,
        chain: input.chain,
        chainName: "Base",
        vm: "EVM",
        timestamp: "2026-06-26T17:00:00.000Z",
        native: { symbol: "ETH", balance: 0.01, priceEur: 2100, valueEur: 21 },
        tokens: [
          { symbol: "TELL", name: "tell you straight", contract: "0xed9bba84974a06e3886fa6228b27de43c93b4147", balance: 19500, decimals: 18, priceEur: null, valueEur: null },
        ],
        totalValueEur: 21,
        errors: ["TELL price: NO_PRICE"],
        degraded: true,
        fxRate: 0.86,
        scanMs: 123,
      }),
      priceBatcher: async (input) => {
        sawForceRefresh = input.forceRefresh;
        return { fxRate: 0.86, prices: {} };
      },
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/scan",
      headers: { "x-gsheet-token": "secret" },
      payload: { address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080", chain: "base", forceRefresh: true },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(sawForceRefresh, true, "repair batch must propagate forceRefresh");
    await app.close();
  });

  test("limits gsheet scan price repair work while covering Base long-tail gaps", async () => {
    const app = Fastify();
    let requestedTokens: string[] = [];
    const missingTokens = Array.from({ length: 25 }, (_, i) => `0x${String(i + 1).padStart(40, "0")}`);
    await app.register(gsheetPlugin, {
      token: "secret",
      scanRunner: async (input) => ({
        ok: true,
        chain: input.chain,
        chainName: "Base",
        vm: "EVM",
        timestamp: "2026-06-26T17:00:00.000Z",
        native: { symbol: "ETH", balance: 0.01, priceEur: 2100, valueEur: 21 },
        tokens: missingTokens.map((contract, i) => ({ symbol: `M${i}`, name: `Missing ${i}`, contract, balance: 1, decimals: 18, priceEur: null, valueEur: null })),
        totalValueEur: 21,
        errors: missingTokens.map((_, i) => `M${i} price: NO_PRICE`),
        degraded: true,
        fxRate: 0.86,
        scanMs: 123,
      }),
      priceBatcher: async (input) => {
        requestedTokens = input.tokens;
        return { fxRate: 0.86, prices: {} };
      },
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/scan",
      headers: { "x-gsheet-token": "secret" },
      payload: { address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080", chain: "base" },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(requestedTokens.length, 24);
    await app.close();
  });

  test("rejects invalid gsheet scan requests", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, { token: "secret" });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/scan",
      headers: { "x-gsheet-token": "secret" },
      payload: { address: "", chain: "base" },
    });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(JSON.parse(res.body), { error: "missing_address" });
    await app.close();
  });

  test("injects Chainbase Staking locked + claimable tokens on Base", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, {
      token: "secret",
      chainbaseStakingProvider: async () => ({
        stakingContract: "0x0297e997b56017164110f75f71ecd58da823085b",
        airdropContract: "0x3f2061547174d206613bc70869a454c25f84a0df",
        locked: 58.58143972,
        claimable: Number("15.357840691300827409"),
        tokenSymbol: "C",
        tokenAddress: "0xba12bc7b210e61e5d3110b997a63ea216e0e18f7",
        sources: { locked: "rpc", claimable: "config" },
        fetchedAt: "2026-06-28T16:00:00.000Z",
      }),
      scanRunner: async (input) => ({
        ok: true,
        chain: input.chain,
        chainName: "Base",
        vm: "EVM",
        timestamp: "2026-06-28T16:00:00.000Z",
        native: { symbol: "ETH", balance: 0.05, priceEur: 1385, valueEur: 69.25 },
        tokens: [
          { symbol: "USDC", name: "USD Coin", contract: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", balance: 100, decimals: 6, priceEur: 0.86, valueEur: 86 },
        ],
        totalValueEur: 155.25,
        errors: [],
        degraded: false,
        fxRate: 0.86,
        scanMs: 123,
      }),
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/scan",
      headers: { "x-gsheet-token": "secret" },
      payload: { address: "0x17d518736Ee9341dcDc0A2498e013D33cFcDD080", chain: "base" },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    const symbols = body.tokens.map((t: { symbol: string }) => t.symbol);
    assert.ok(symbols.includes("USDC"), "USDC should remain");
    const locked = body.tokens.find((t: { symbol: string }) => t.symbol === "C-Locked");
    const claimable = body.tokens.find((t: { symbol: string }) => t.symbol === "C-Airdrop");
    assert.ok(locked, "C-Locked must be injected");
    assert.ok(claimable, "C-Airdrop must be injected");
    assert.equal(locked.balance, 58.58143972);
    assert.equal(claimable.balance, Number("15.357840691300827"));
    assert.equal(locked.contract.toLowerCase(), "0x0297e997b56017164110f75f71ecd58da823085b");
    assert.equal(claimable.contract.toLowerCase(), "0x3f2061547174d206613bc70869a454c25f84a0df");
    assert.equal(locked.name, "Chainbase Staking [Lock]", "C-Locked must use withLiquiditySuffix to render the [Lock] badge");
    assert.equal(claimable.name, "Chainbase Airdrop [Flex]", "C-Airdrop must use withLiquiditySuffix to render the [Flex] badge");
    assert.equal(locked.defi?.type, "staking_locked");
    assert.equal(locked.defi?.liquidityStatus, "lock");
    assert.equal(claimable.defi?.type, "claimable");
    assert.equal(claimable.defi?.liquidityStatus, "flex");
    assert.ok(body.chainbaseStaking, "chainbaseStaking summary must be present");
    assert.equal(body.chainbaseStaking.locked, 58.58143972);
    assert.equal(body.chainbaseStaking.claimable, Number("15.357840691300827"));
    await app.close();
  });

  test("renders Chainbase Staking as flex when undelegation is mature", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, {
      token: "secret",
      chainbaseStakingProvider: async () => ({
        stakingContract: "0x0297e997b56017164110f75f71ecd58da823085b",
        airdropContract: "0x3f2061547174d206613bc70869a454c25f84a0df",
        locked: 58.58143972,
        claimable: 0,
        tokenSymbol: "C",
        tokenAddress: "0xba12bc7b210e61e5d3110b997a63ea216e0e18f7",
        liquidityStatus: "flex",
        fetchedAt: "2026-06-28T16:00:00.000Z",
      }),
      scanRunner: async (input) => ({
        ok: true,
        chain: input.chain,
        chainName: "Base",
        vm: "EVM",
        timestamp: "2026-06-28T16:00:00.000Z",
        native: { symbol: "ETH", balance: 0, priceEur: null, valueEur: null },
        tokens: [],
        totalValueEur: 0,
        errors: [],
        degraded: false,
        fxRate: 0.86,
        scanMs: 123,
      }),
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/scan",
      headers: { "x-gsheet-token": "secret" },
      payload: { address: "0x17d518736Ee9341dcDc0A2498e013D33cFcDD080", chain: "base" },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    const locked = body.tokens.find((t: { symbol: string }) => t.symbol === "C-Locked");
    assert.equal(locked?.name, "Chainbase Staking [Flex]");
    assert.equal(locked?.defi?.liquidityStatus, "flex");
    await app.close();
  });

  test("uses the default Chainbase provider on Base when no provider override is supplied", async () => {
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: "0x" + (58_581_439_720_000_000_000n).toString(16),
    }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    const app = Fastify();
    try {
      await app.register(gsheetPlugin, {
        token: "secret",
        scanRunner: async (input) => ({
          ok: true,
          chain: input.chain,
          chainName: "Base",
          vm: "EVM",
          timestamp: "2026-06-28T16:00:00.000Z",
          native: { symbol: "ETH", balance: 0, priceEur: null, valueEur: null },
          tokens: [],
          totalValueEur: 0,
          errors: [],
          degraded: false,
          fxRate: 0.86,
          scanMs: 123,
        }),
      });
      const res = await app.inject({
        method: "POST",
        url: "/api/gsheet/scan",
        headers: { "x-gsheet-token": "secret" },
        payload: { address: "0x17d518736Ee9341dcDc0A2498e013D33cFcDD080", chain: "base" },
      });
      assert.equal(res.statusCode, 200);
      const body = JSON.parse(res.body);
      const symbols = body.tokens.map((t: { symbol: string }) => t.symbol);
      assert.ok(symbols.includes("C-Locked"), "C-Locked must be injected by the default provider");
      assert.ok(symbols.includes("C-Airdrop"), "C-Airdrop must be injected by the default provider");
    } finally {
      await app.close();
      globalThis.fetch = previousFetch;
    }
  });

  test("does not inject Chainbase Staking on non-Base chains", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, {
      token: "secret",
      scanRunner: async (input) => ({
        ok: true,
        chain: input.chain,
        chainName: "Arbitrum One",
        vm: "EVM",
        timestamp: "2026-06-28T16:00:00.000Z",
        native: { symbol: "ETH", balance: 0.01, priceEur: 1385, valueEur: 13.85 },
        tokens: [],
        totalValueEur: 13.85,
        errors: [],
        degraded: false,
        fxRate: 0.86,
        scanMs: 123,
      }),
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/scan",
      headers: { "x-gsheet-token": "secret" },
      payload: { address: "0x17d518736Ee9341dcDc0A2498e013D33cFcDD080", chain: "arbitrum_one" },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    const symbols = body.tokens.map((t: { symbol: string }) => t.symbol);
    assert.ok(!symbols.includes("C-Locked"), "C-Locked must not be injected off-Base");
    assert.ok(!symbols.includes("C-Airdrop"), "C-Airdrop must not be injected off-Base");
    assert.equal(body.chainbaseStaking, undefined);
    await app.close();
  });

  test("maps missing web scan chain to 404", async () => {
    const app = Fastify();
    let scanRunnerCalls = 0;
    await app.register(gsheetPlugin, {
      token: "secret",
      scanRunner: async () => {
        scanRunnerCalls++;
        throw new Error("scan_runner_invoked");
      },
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/scan",
      headers: { "x-gsheet-token": "secret" },
      payload: { address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080", chain: "missing" },
    });
    assert.equal(res.statusCode, 404);
    assert.deepEqual(JSON.parse(res.body), { error: "chain_not_found" });
    assert.equal(scanRunnerCalls, 0);
    await app.close();
  });

  test("returns degraded chain_disabled without invoking the scan runner", async () => {
    const app = Fastify();
    let scanRunnerCalls = 0;
    await app.register(gsheetPlugin, {
      token: "secret",
      scanRunner: async () => {
        scanRunnerCalls++;
        throw new Error("scan_runner_invoked");
      },
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/scan",
      headers: { "x-gsheet-token": "secret" },
      payload: { address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080", chain: "ancient8" },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(scanRunnerCalls, 0);
    assert.equal(body.degraded, true);
    assert.deepEqual(body.errors, ["[WEB_SCAN_ERROR] chain_disabled chain=ANCIENT8"]);
    await app.close();
  });

  test("returns degraded chain_disabled without invoking the scan runner", async () => {
    const app = Fastify();
    let scanRunnerCalls = 0;
    await app.register(gsheetPlugin, {
      token: "secret",
      scanRunner: async () => {
        scanRunnerCalls++;
        throw new Error("scan_runner_invoked");
      },
    });

    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/scan",
      headers: { "x-gsheet-token": "secret" },
      payload: { address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080", chain: "ancient8" },
    });

    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(scanRunnerCalls, 0);
    assert.equal(body.degraded, true);
    assert.deepEqual(body.errors, ["[WEB_SCAN_ERROR] chain_disabled chain=ANCIENT8"]);
    await app.close();
  });
});

describe("applyStakedPriceMirrors", () => {
  test("finalizes wallet assets for the web scan pipeline", () => {
    const assets = applyDeFiPositionMirrorsToWalletAssets("OPTIMISM", "0x17d518736ee9341dcdc0a2498e013d33cfcdd080", {
      chain: "OPTIMISM",
      chainName: "Optimism",
      native: { symbol: "ETH", balance: 0.001, priceEur: 1600, valueEur: 1.6 },
      tokens: [
        { contract: "0xef4461891dfb3ac8572ccf7c794664a8dd927945", symbol: "WCT", name: "WalletConnect Token", decimals: 18, balance: 45, priceEur: 0.04, valueEur: 1.8 },
        { contract: "0x521b4c065bbdbe3e20b3727340730936912dfa46", symbol: "WCT Stake", name: "WCT Stake Weight", decimals: 18, balance: 71, priceEur: null, valueEur: null },
        { contract: "0xe36a30d249f7761327fd973001a32010b521b6fd", symbol: "Comp WETH Borrow", name: "Compound V3 cWETHv3 Borrowed", decimals: 18, balance: 0.006, priceEur: null, valueEur: null },
      ],
      errors: [],
      totalValueEur: 3.4,
      scanMs: 10,
    });

    const stake = assets.tokens.find((token) => token.symbol === "WCT Stake");
    const debt = assets.tokens.find((token) => token.symbol === "Comp WETH Borrow");
    assert.equal(stake?.priceEur, 0.04);
    assert.equal(stake?.valueEur, 2.84);
    assert.match(stake?.name ?? "", /\[Lock\]$/);
    assert.equal(debt?.balance, -0.006);
    assert.equal(debt?.priceEur, 1600);
    assert.equal(debt?.valueEur, -9.6);
    assert.equal(assets.totalValueEur, -3.36);
  });

  const SDAYS = "0x8a337e3f2b63e869b085354ce28dd5902a5db038";
  const SSWEET = "0x9ebe195d685f90b9be3449fe0628af20e15f729b";
  const DAYS = "0xb58372a5bb18e10229e680d8bcc4201ca3c98301";
  const SWEET = "0x8da2a47f76d928a97a8f44498db25aa787198087";

  test("mirrors priced underlying to staked variants on the same chain", () => {
    const result = applyStakedPriceMirrors({
      ok: true,
      chain: "BASE",
      chainName: "Base",
      vm: "EVM",
      timestamp: "2026-06-28T18:00:00.000Z",
      native: { symbol: "ETH", balance: 0.01, priceEur: 1385, valueEur: 13.85 },
      tokens: [
        { symbol: "DAYS", name: "Chrystal - The Days", contract: DAYS, balance: 126400, decimals: 18, priceEur: 0.000010670443, valueEur: 1.348743995 },
        { symbol: "SWEET", name: "Sweet Memories", contract: SWEET, balance: 148500.1962, decimals: 18, priceEur: 0.000009004185, valueEur: 1.337123239 },
        { symbol: "SDAYS", name: "Staked Chrystal - The Days (NOTION Remix)", contract: SDAYS, balance: 203143, decimals: 18, priceEur: null, valueEur: null },
        { symbol: "SSWEET", name: "Staked Sweet Memories", contract: SSWEET, balance: 146325, decimals: 18, priceEur: null, valueEur: null },
      ],
      totalValueEur: 14.0432,
      errors: [],
      degraded: false,
      fxRate: 0.878,
      scanMs: 123,
    });
    const sdays = (result.tokens as Array<{ symbol: string; name: string; priceEur: number | null; valueEur: number | null; source: string | null }>).find((t) => t.symbol === "SDAYS");
    const ssweet = (result.tokens as Array<{ symbol: string; name: string; priceEur: number | null; valueEur: number | null; source: string | null }>).find((t) => t.symbol === "SSWEET");
    assert.equal(sdays?.name, "Staked Chrystal - The Days (NOTION Remix) [Flex]");
    assert.equal(ssweet?.name, "Staked Sweet Memories [Flex]");
    assert.equal(sdays?.priceEur, 0.000010670443);
    assert.equal(ssweet?.priceEur, 0.000009004185);
    assert.equal(sdays?.source, "staked-mirror:DAYS");
    assert.equal(ssweet?.source, "staked-mirror:SWEET");
  });

  test("suffixes inline DeFi metadata without chain mirrors or registry metadata", () => {
    const input = {
      ok: true as const,
      chain: "ARBITRUM_NOVA",
      chainName: "Arbitrum Nova",
      vm: "EVM",
      timestamp: "2026-07-17T12:00:00.000Z",
      native: { symbol: "ETH", balance: 0.001, priceEur: 2_000, valueEur: 2, arbitraryNativeField: "preserve" },
      tokens: [{
        symbol: "INLINE",
        name: "Inline Position",
        contract: "0x1111111111111111111111111111111111111111",
        balance: 3,
        decimals: 18,
        priceEur: 1,
        valueEur: 3,
        source: "custom-source",
        defi: { type: "vault_share", liquidityStatus: "unknown", confidence: "medium", arbitraryDefiField: 42 },
        arbitraryTokenField: { nested: true },
      }, {
        symbol: "PLAIN",
        name: "Plain Wallet Token",
        contract: "0x2222222222222222222222222222222222222222",
        balance: 4,
        decimals: 6,
        priceEur: 1,
        valueEur: 4,
        source: "plain-source",
        arbitraryPlainField: { untouched: true },
      }],
      totalValueEur: 9,
      errors: ["preserve-result-error"],
      degraded: true,
      fxRate: 0.91,
      scanMs: 321,
      cacheStats: { hits: 7, arbitraryResultField: "preserve" },
    };
    const plainTokenBefore = structuredClone(input.tokens[1]);

    const result = applyStakedPriceMirrors(input);

    assert.deepEqual(result.tokens[1], plainTokenBefore, "ordinary sibling token must remain unchanged");
    assert.deepEqual(result, {
      ...input,
      tokens: [{ ...input.tokens[0], name: "Inline Position [Unknown]" }, plainTokenBefore],
    });
  });

  test("registry liquidity status takes precedence over conflicting inline metadata", () => {
    const result = applyStakedPriceMirrors({
      ok: true,
      chain: "BASE",
      chainName: "Base",
      vm: "EVM",
      timestamp: "2026-07-17T12:00:00.000Z",
      native: { symbol: "ETH", balance: 0, priceEur: null, valueEur: null },
      tokens: [{
        symbol: "SDAYS",
        name: "Staked Chrystal - The Days (NOTION Remix)",
        contract: SDAYS,
        balance: 1,
        decimals: 18,
        priceEur: null,
        valueEur: null,
        defi: { type: "vault_share", liquidityStatus: "unknown", confidence: "low" },
      }],
      totalValueEur: 0,
      errors: [],
      degraded: false,
      fxRate: 0.91,
      scanMs: 1,
    });

    const sdays = (result.tokens as Array<{ name: string }>)[0];
    assert.equal(sdays?.name, "Staked Chrystal - The Days (NOTION Remix) [Flex]");
  });

  test("registry pricing takes precedence over conflicting inline pricing", () => {
    const SDAYS = "0x8a337e3f2b63e869b085354ce28dd5902a5db038";
    const DAYS = "0xb58372a5bb18e10229e680d8bcc4201ca3c98301";
    const result = applyStakedPriceMirrors({
      ok: true,
      chain: "BASE",
      chainName: "Base",
      vm: "EVM",
      timestamp: "2026-07-17T12:00:00.000Z",
      native: { symbol: "ETH", balance: 0, priceEur: null, valueEur: null },
      tokens: [
        { symbol: "DAYS", name: "Days", contract: DAYS, balance: 2, decimals: 18, priceEur: 4, valueEur: 8, source: "underlying-feed" },
        { symbol: "SDAYS", name: "Staked Days", contract: SDAYS, balance: 3, decimals: 18, priceEur: 99, valueEur: 297, source: "direct-feed", defi: { type: "vault_share", liquidityStatus: "unknown", pricing: { mode: "direct", sign: "asset" } } },
      ],
      totalValueEur: 305,
      errors: [],
      degraded: false,
      fxRate: 0.91,
      scanMs: 1,
    });

    const sdays = (result.tokens as Array<Record<string, unknown>>)[1];
    assert.equal(sdays?.name, "Staked Days [Flex]");
    assert.equal(sdays?.priceEur, 4);
    assert.equal(sdays?.valueEur, 12);
    assert.equal(sdays?.source, "staked-mirror:DAYS");
  });

  test("inline direct and none pricing keep existing values while adding liquidity suffixes", () => {
    const UNDERLYING = "0x3333333333333333333333333333333333333333";
    const result = applyStakedPriceMirrors({
      ok: true,
      chain: "ARBITRUM_NOVA",
      chainName: "Arbitrum Nova",
      vm: "EVM",
      timestamp: "2026-07-17T12:00:00.000Z",
      native: { symbol: "ETH", balance: 0.0005, priceEur: 2_000, valueEur: 1 },
      tokens: [
        { symbol: "BASE", name: "Underlying", contract: UNDERLYING, balance: 2, decimals: 18, priceEur: 2, valueEur: 4, source: "underlying-feed" },
        { symbol: "DIRECT", name: "Direct Position", contract: "0x4444444444444444444444444444444444444444", balance: 3, decimals: 18, priceEur: 7, valueEur: 21, source: "direct-feed", defi: { type: "vault_share", liquidityStatus: "flex", underlying: UNDERLYING, pricing: { mode: "direct", sign: "asset" } } },
        { symbol: "NONE", name: "Unpriced Position", contract: "0x5555555555555555555555555555555555555555", balance: 4, decimals: 18, priceEur: 5, valueEur: 20, source: "manual-feed", defi: { type: "unknown_defi", liquidityStatus: "unknown", underlying: UNDERLYING, pricing: { mode: "none", sign: "asset" } } },
      ],
      totalValueEur: 46,
      errors: [],
      degraded: false,
      fxRate: 0.91,
      scanMs: 1,
    });
    const tokens = result.tokens as Array<Record<string, unknown>>;

    assert.deepEqual(tokens[1], { symbol: "DIRECT", name: "Direct Position [Flex]", contract: "0x4444444444444444444444444444444444444444", balance: 3, decimals: 18, priceEur: 7, valueEur: 21, source: "direct-feed", defi: { type: "vault_share", liquidityStatus: "flex", underlying: UNDERLYING, pricing: { mode: "direct", sign: "asset" } } });
    assert.deepEqual(tokens[2], { symbol: "NONE", name: "Unpriced Position [Unknown]", contract: "0x5555555555555555555555555555555555555555", balance: 4, decimals: 18, priceEur: 5, valueEur: 20, source: "manual-feed", defi: { type: "unknown_defi", liquidityStatus: "unknown", underlying: UNDERLYING, pricing: { mode: "none", sign: "asset" } } });
    assert.equal(result.totalValueEur, 46);
  });

  test("inline mirror modes use their intended source and recalculate debt total", () => {
    const UNDERLYING = "0x6666666666666666666666666666666666666666";
    const result = applyStakedPriceMirrors({
      ok: true,
      chain: "ARBITRUM_NOVA",
      chainName: "Arbitrum Nova",
      vm: "EVM",
      timestamp: "2026-07-17T12:00:00.000Z",
      native: { symbol: "ETH", balance: 0.5, priceEur: 10, valueEur: 5 },
      tokens: [
        { symbol: "BASE", name: "Underlying", contract: UNDERLYING, balance: 2, decimals: 18, priceEur: 2, valueEur: 4, source: "underlying-feed" },
        { symbol: "MIRROR", name: "Underlying Mirror", contract: "0x7777777777777777777777777777777777777777", balance: 5, decimals: 18, priceEur: null, valueEur: null, defi: { type: "vault_share", liquidityStatus: "flex", underlying: UNDERLYING, pricing: { mode: "mirror_underlying", sign: "asset" } } },
        { symbol: "NATIVE", name: "Native Mirror", contract: "0x8888888888888888888888888888888888888888", balance: 2, decimals: 18, priceEur: null, valueEur: null, defi: { type: "lending_collateral", liquidityStatus: "flex", underlying: "native", pricing: { mode: "mirror_native", sign: "asset" } } },
        { symbol: "DEBT", name: "Native Debt", contract: "0x9999999999999999999999999999999999999999", balance: 3, decimals: 18, priceEur: null, valueEur: null, defi: { type: "lending_debt", liquidityStatus: "flex", pricing: { mode: "mirror_native", sign: "debt" } } },
      ],
      totalValueEur: 9,
      errors: [],
      degraded: false,
      fxRate: 0.91,
      scanMs: 1,
    });
    const tokens = result.tokens as Array<{ symbol: string; balance: number; priceEur: number | null; valueEur: number | null; source?: string }>;

    assert.deepEqual(tokens.find((token) => token.symbol === "MIRROR"), { ...result.tokens[1] as object, balance: 5, priceEur: 2, valueEur: 10, source: `staked-mirror:${UNDERLYING}` });
    assert.equal(tokens.find((token) => token.symbol === "NATIVE")?.source, "staked-mirror:ETH");
    assert.deepEqual(tokens.find((token) => token.symbol === "DEBT"), { ...result.tokens[3] as object, balance: -3, priceEur: 10, valueEur: -30, source: "staked-mirror:ETH (debt)" });
    assert.equal(result.totalValueEur, 9);
  });

  test("keeps already-negative mirrored debt negative and includes it in the net total", () => {
    const result = applyStakedPriceMirrors({
      ok: true,
      chain: "ARBITRUM_NOVA",
      chainName: "Arbitrum Nova",
      vm: "EVM",
      timestamp: "2026-07-17T12:00:00.000Z",
      native: { symbol: "ETH", balance: 1, priceEur: 10, valueEur: 10 },
      tokens: [{
        symbol: "DEBT",
        name: "Native Debt",
        contract: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        balance: -3,
        decimals: 18,
        priceEur: null,
        valueEur: null,
        defi: { type: "lending_debt", liquidityStatus: "flex", pricing: { mode: "mirror_native", sign: "debt" } },
      }],
      totalValueEur: 10,
      errors: [],
      degraded: false,
      fxRate: 0.91,
      scanMs: 1,
    });

    const debt = (result.tokens as Array<{ balance: number; valueEur: number | null }>)[0];
    assert.equal(debt?.balance, -3);
    assert.equal(debt?.valueEur, -30);
    assert.equal(result.totalValueEur, -20);
  });

  test("inline pricing overrides a matching compatibility mirror", () => {
    const COMET = "0xe36a30d249f7761327fd973001a32010b521b6fd";
    const UNDERLYING = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const result = applyStakedPriceMirrors({
      ok: true,
      chain: "OPTIMISM",
      chainName: "Optimism",
      vm: "EVM",
      timestamp: "2026-07-17T12:00:00.000Z",
      native: { symbol: "ETH", balance: 1, priceEur: 10, valueEur: 10 },
      tokens: [
        { symbol: "BASE", name: "Underlying", contract: UNDERLYING, balance: 2, decimals: 18, priceEur: 4, valueEur: 8, source: "underlying-feed" },
        { symbol: "DIRECT", name: "Direct", contract: COMET, balance: 3, decimals: 18, priceEur: 7, valueEur: 21, source: "direct-feed", defi: { type: "vault_share", liquidityStatus: "flex", underlying: UNDERLYING, pricing: { mode: "direct", sign: "asset" } } },
        { symbol: "NONE", name: "None", contract: COMET, balance: 4, decimals: 18, priceEur: 5, valueEur: 20, source: "manual-feed", defi: { type: "unknown_defi", liquidityStatus: "unknown", underlying: UNDERLYING, pricing: { mode: "none", sign: "asset" } } },
        { symbol: "MIRROR", name: "Mirror", contract: COMET, balance: 5, decimals: 18, priceEur: null, valueEur: null, defi: { type: "lending_collateral", liquidityStatus: "flex", underlying: UNDERLYING, pricing: { mode: "mirror_underlying", sign: "asset" } } },
        { symbol: "NATIVE", name: "Native", contract: COMET, balance: 6, decimals: 18, priceEur: null, valueEur: null, defi: { type: "lending_collateral", liquidityStatus: "flex", pricing: { mode: "mirror_native", sign: "asset" } } },
      ],
      totalValueEur: 59,
      errors: [],
      degraded: false,
      fxRate: 0.91,
      scanMs: 1,
    });
    const tokens = result.tokens as Array<Record<string, unknown>>;

    assert.deepEqual(tokens[1], { symbol: "DIRECT", name: "Direct [Flex]", contract: COMET, balance: 3, decimals: 18, priceEur: 7, valueEur: 21, source: "direct-feed", defi: { type: "vault_share", liquidityStatus: "flex", underlying: UNDERLYING, pricing: { mode: "direct", sign: "asset" } } });
    assert.deepEqual(tokens[2], { symbol: "NONE", name: "None [Unknown]", contract: COMET, balance: 4, decimals: 18, priceEur: 5, valueEur: 20, source: "manual-feed", defi: { type: "unknown_defi", liquidityStatus: "unknown", underlying: UNDERLYING, pricing: { mode: "none", sign: "asset" } } });
    assert.equal(tokens[3]?.priceEur, 4);
    assert.equal(tokens[3]?.valueEur, 20);
    assert.equal(tokens[3]?.source, `staked-mirror:${UNDERLYING}`);
    assert.equal(tokens[4]?.priceEur, 10);
    assert.equal(tokens[4]?.valueEur, 60);
    assert.equal(tokens[4]?.source, "staked-mirror:ETH");
    assert.equal(result.totalValueEur, 139);
  });

  test("skips staked variant when underlying is missing or unpriced", () => {
    const result = applyStakedPriceMirrors({
      ok: true,
      chain: "BASE",
      chainName: "Base",
      vm: "EVM",
      timestamp: "2026-06-28T18:00:00.000Z",
      native: { symbol: "ETH", balance: 0, priceEur: null, valueEur: null },
      tokens: [
        { symbol: "SDAYS", name: "Staked Chrystal - The Days (NOTION Remix)", contract: SDAYS, balance: 203143, decimals: 18, priceEur: null, valueEur: null },
      ],
      totalValueEur: 0,
      errors: [],
      degraded: true,
      fxRate: 0.878,
      scanMs: 123,
    });
    const sdays = (result.tokens as Array<{ symbol: string; priceEur: number | null; valueEur: number | null }>).find((t) => t.symbol === "SDAYS");
    assert.equal(sdays?.priceEur, null);
    assert.equal(sdays?.valueEur, null);
  });

  test("does nothing on non-Base chains", () => {
    const result = applyStakedPriceMirrors({
      ok: true,
      chain: "ETHEREUM",
      chainName: "Ethereum",
      vm: "EVM",
      timestamp: "2026-06-28T18:00:00.000Z",
      native: { symbol: "ETH", balance: 0, priceEur: null, valueEur: null },
      tokens: [
        { symbol: "SDAYS", name: "SDAYS", contract: SDAYS, balance: 1, decimals: 18, priceEur: null, valueEur: null },
        { symbol: "DAYS", name: "DAYS", contract: DAYS, balance: 1, decimals: 18, priceEur: 0.01, valueEur: 0.01 },
      ],
      totalValueEur: 0.01,
      errors: [],
      degraded: false,
      fxRate: 0.878,
      scanMs: 123,
    });
    const sdays = (result.tokens as Array<{ symbol: string; priceEur: number | null }>).find((t) => t.symbol === "SDAYS");
    assert.equal(sdays?.priceEur, null);
  });

  test("mirrors WCT underlying to WCT claimable and stake weight on Optimism", () => {
    const WCT = "0xef4461891dfb3ac8572ccf7c794664a8dd927945";
    const WCT_CLAIMABLE = "0xf368f535e329c6d08dff0d4b2da961c4e7f3fcaf";
    const WCT_STAKE = "0x521b4c065bbdbe3e20b3727340730936912dfa46";
    const result = applyStakedPriceMirrors({
      ok: true,
      chain: "OPTIMISM",
      chainName: "Optimism",
      vm: "EVM",
      timestamp: "2026-06-28T18:00:00.000Z",
      native: { symbol: "ETH", balance: 0, priceEur: null, valueEur: null },
      tokens: [
        { symbol: "WCT", name: "WalletConnect Token", contract: WCT, balance: 45.38886228, decimals: 18, priceEur: 0.03725997343, valueEur: 1.691187803 },
        { symbol: "WCT Claimable", name: "WCT Staking Reward Distributor", contract: WCT_CLAIMABLE, balance: 1.69, decimals: 18, priceEur: null, valueEur: null },
        { symbol: "WCT Stake", name: "WCT Stake Weight", contract: WCT_STAKE, balance: 71.2, decimals: 18, priceEur: null, valueEur: null },
      ],
      totalValueEur: 1.691187803,
      errors: [],
      degraded: false,
      fxRate: 0.878,
      scanMs: 123,
    });
    const claimable = (result.tokens as Array<{ symbol: string; name: string; priceEur: number | null; valueEur: number | null; source: string | null }>).find((t) => t.symbol === "WCT Claimable");
    const stake = (result.tokens as Array<{ symbol: string; name: string; priceEur: number | null; valueEur: number | null; source: string | null }>).find((t) => t.symbol === "WCT Stake");
    assert.equal(claimable?.name, "WCT Staking Reward Distributor [Flex]");
    assert.equal(stake?.name, "WCT Stake Weight [Lock]");
    assert.equal(claimable?.priceEur, 0.03725997343);
    assert.equal(claimable?.source, "staked-mirror:WCT");
    assert.equal(stake?.priceEur, 0.03725997343);
    assert.equal(stake?.source, "staked-mirror:WCT");
  });

  test("WCT Stake flips to [Flex] when the on-chain lockUntil has passed", async () => {
    const WCT = "0xef4461891dfb3ac8572ccf7c794664a8dd927945";
    const WCT_STAKE = "0x521b4c065bbdbe3e20b3727340730936912dfa46";
    const USER = "0x00000000000000000000000000000000000d0003";
    // Inject a minimal RPC stub that returns a lockUntil timestamp 60s in the past
    // to simulate a fully unlocked WCT Stake position.
    const pastTimestamp = Math.floor(Date.now() / 1000) - 60;
    const stub = {
      ethCall: async () => "0x" + pastTimestamp.toString(16).padStart(64, "0"),
    };
    setWCTStakeLockStatusFetcher(async () => "flex" as "flex" | "lock" | "unknown", stub);
    try {
      await precomputeWCTStakeLockStatus("OPTIMISM", USER);
      const result = applyStakedPriceMirrors({
        ok: true,
        chain: "OPTIMISM",
        chainName: "Optimism",
        vm: "EVM",
        timestamp: "2026-06-28T18:00:00.000Z",
        native: { symbol: "ETH", balance: 0, priceEur: null, valueEur: null },
        wallet: USER,
        tokens: [
          { symbol: "WCT", name: "WalletConnect Token", contract: WCT, balance: 45.38886228, decimals: 18, priceEur: 0.03725997343, valueEur: 1.691187803 },
          { symbol: "WCT Stake", name: "WCT Stake Weight", contract: WCT_STAKE, balance: 71.2, decimals: 18, priceEur: null, valueEur: null, defi: { type: "staking_locked", liquidityStatus: "lock", confidence: "high" } },
        ],
        totalValueEur: 1.691187803,
        errors: [],
        degraded: false,
        fxRate: 0.878,
        scanMs: 123,
      });
      const stake = (result.tokens as Array<{ symbol: string; name: string }>).find((t) => t.symbol === "WCT Stake");
      assert.equal(stake?.name, "WCT Stake Weight [Flex]", "WCT Stake must switch to [Flex] when lockUntil is past");
    } finally {
      setWCTStakeLockStatusFetcher(null, null);
    }
  });

  test("uses symbol-specific mirror before contract-level debt mirror for Compound collateral", () => {
    const COMET = "0xe36a30d249f7761327fd973001a32010b521b6fd";
    const result = applyStakedPriceMirrors({
      ok: true,
      chain: "OPTIMISM",
      chainName: "Optimism",
      vm: "EVM",
      timestamp: "2026-06-29T05:00:00.000Z",
      native: { symbol: "ETH", balance: 0.01, priceEur: 1376.91, valueEur: 13.77 },
      tokens: [
        // v0.3.x: Compound V3 positions now use cToken addresses (discovered on-chain).
        // Each position carries its own liquidityStatus on the token, so the
        // registry is no longer needed for the [Flex] suffix.
        { symbol: "Comp WETH Borrow", name: "Compound V3 cWETHv3 Borrowed", contract: COMET, balance: 0.006, decimals: 18, priceEur: null, valueEur: null, liquidityStatus: "flex" } as Record<string, unknown>,
        { symbol: "Comp wrsETH", name: "Compound V3 cWETHv3 Collateral", contract: COMET, balance: 0.007, decimals: 18, priceEur: null, valueEur: null, liquidityStatus: "flex" } as Record<string, unknown>,
      ],
      totalValueEur: 151.46,
      errors: [],
      degraded: false,
      fxRate: 0.878,
      scanMs: 123,
    });
    const tokens = result.tokens as Array<{ symbol: string; name: string; balance: number; priceEur: number | null; valueEur: number | null; source: string | null }>;
    const borrow = tokens.find((t) => t.symbol === "Comp WETH Borrow");
    const collateral = tokens.find((t) => t.symbol === "Comp wrsETH");
    assert.equal(borrow?.name, "Compound V3 cWETHv3 Borrowed [Flex]");
    assert.equal(collateral?.name, "Compound V3 cWETHv3 Collateral [Flex]");
    assert.equal(borrow?.balance, -0.006);
    assert.equal(borrow?.source, "staked-mirror:ETH (debt)");
    assert.equal(collateral?.balance, 0.007);
    assert.equal(collateral?.priceEur, 1376.91);
    assert.equal(collateral?.valueEur, 9.64);
    assert.equal(collateral?.source, "staked-mirror:wrsETH");
    assert.equal(result.totalValueEur, 15.15, "total must include the negative debt value");
  });

  test("Compound V3 collateral displays the cToken contract, not the Comet", () => {
    const COMET = "0xe36a30d249f7761327fd973001a32010b521b6fd";
    const WRSETH_CTOKEN = "0x87eEE96D50Fb761AD85B1c982d28A042169d61b1";
    const result = applyStakedPriceMirrors({
      ok: true,
      chain: "OPTIMISM",
      chainName: "Optimism",
      vm: "EVM",
      timestamp: "2026-06-29T05:00:00.000Z",
      native: { symbol: "ETH", balance: 0.01, priceEur: 1376.91, valueEur: 13.77 },
      tokens: [
        // The engine returns the Comet contract (call target) but the cToken in extraArgs
        // for collateral positions. The Sheet must show the cToken contract.
        { symbol: "Comp wrsETH", name: "Compound V3 wrsETH Collateral", contract: COMET, balance: 0.007, decimals: 18, priceEur: null, valueEur: null, defi: { type: "lending_collateral", liquidityStatus: "flex", confidence: "high" }, balanceSelector: "0x5c2549ee", balanceSelectorExtraArgs: ["0x" + WRSETH_CTOKEN.slice(2).padStart(64, "0")] } as Record<string, unknown>,
      ],
      totalValueEur: 13.77,
      errors: [],
      degraded: false,
      fxRate: 0.878,
      scanMs: 123,
    });
    const tokens = result.tokens as Array<{ symbol: string; contract: string }>;
    const collateral = tokens.find((t) => t.symbol === "Comp wrsETH");
    assert.equal(collateral?.contract.toLowerCase(), WRSETH_CTOKEN.toLowerCase(), "Comp wrsETH must display the cToken contract for Sheet users");
  });
});

test("a fake stablecoin is filtered even when the GSheet sends it back as a custom token", async () => {
  const app = Fastify();
  const fake = "0x00000000000000000000000000000000000f4e01";
  const real = "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65";
  await app.register(gsheetPlugin, {
    token: "secret",
    scanRunner: async () => ({
      ok: true,
      chain: "ELYSIUM",
      chainName: "Elysium",
      vm: "EVM",
      timestamp: new Date().toISOString(),
      native: { symbol: "HYPE", balance: 0, priceEur: null, valueEur: null },
      tokens: [
        { contract: fake, symbol: "USDC", name: "United States Digital Coin", balance: 3, priceEur: 0.0013, valueEur: 0.0039 },
        { contract: real, symbol: "USDC", name: "USDC", balance: 0.11, priceEur: 0.9, valueEur: 0.099 },
      ],
      totalValueEur: 0.1,
      errors: [],
      degraded: false,
      fxRate: 0.89,
      scanMs: 1,
    }),
  });
  const res = await app.inject({
    method: "POST",
    url: "/api/gsheet/scan",
    headers: { "x-gsheet-token": "secret" },
    payload: { address: "0x17d518736Ee9341dcDc0A2498e013D33cFcDD080", chain: "ELYSIUM", customTokens: [fake, real] },
  });
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  const contracts = body.tokens.map((t: { contract?: string }) => t.contract?.toLowerCase());
  assert.equal(contracts.includes(fake), false, "the fake USDC is filtered despite customTokens");
  assert.ok(body.blockedContracts.includes(fake), "and reported so the GSheet purges its cache");
  assert.ok(contracts.includes(real), "the real USDC stays");
  await app.close();
});

test("a token already shown in the tab stays at unknown value when its price is missing; new unpriced tokens stay filtered", async () => {
  const app = Fastify();
  const held = "0x0dfd116f3b94062de121836550559836efdfec4f";
  const fresh = "0xa973bc7ff3a4b05a8fde036b33a4431e3bc582c4";
  const heldScam = "0x00000000000000000000000000000000000f4e01";
  await app.register(gsheetPlugin, {
    token: "secret",
    // Service de prix deterministe : aucun prix disponible (panne simulee).
    priceBatcher: async () => ({ prices: {}, fxRate: 0.88 }),
    scanRunner: async () => ({
      ok: true,
      chain: "ELYSIUM",
      chainName: "Elysium",
      vm: "EVM",
      timestamp: new Date().toISOString(),
      native: { symbol: "ETH", balance: 0, priceEur: null, valueEur: null },
      tokens: [
        { symbol: "BARAN", name: "Baran Bakery", contract: held, balance: 1000, decimals: 18, priceEur: null, valueEur: null },
        { symbol: "Surprise", name: "Surprise", contract: fresh, balance: 224253, decimals: 18, priceEur: null, valueEur: null },
        { symbol: "USDC", name: "United States Digital Coin", contract: heldScam, balance: 3, decimals: 6, priceEur: 0.0013, valueEur: 0.0039 },
      ],
      totalValueEur: 0,
      errors: ["BARAN price: NO_PRICE", "Surprise price: NO_PRICE"],
      degraded: false,
      fxRate: 0.88,
      scanMs: 1,
    }),
  });
  const res = await app.inject({
    method: "POST",
    url: "/api/gsheet/scan",
    headers: { "x-gsheet-token": "secret" },
    payload: { address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080", chain: "ELYSIUM", heldContracts: [held, heldScam] },
  });
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  const symbols = body.tokens.map((t: { symbol: string }) => t.symbol);
  assert.deepEqual(symbols, ["BARAN"], "held unpriced token kept, new one filtered, held scam filtered");
  assert.equal(body.tokens[0].priceEur, null, "unknown stays unknown, never zero");
  assert.equal(body.tokens[0].valueEur, null, "and so does its value");
  assert.equal(body.cacheStats.noMarketFiltered, 1);

  const bad = await app.inject({
    method: "POST",
    url: "/api/gsheet/scan",
    headers: { "x-gsheet-token": "secret" },
    payload: { address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080", chain: "ELYSIUM", heldContracts: "nope" },
  });
  assert.equal(bad.statusCode, 400);
  await app.close();
});

test("a cashtag token with a sub-scam GeckoTerminal score is removed from the tab, unless the tab declared it", async () => {
  const montra = "0x00000000000000000000000000000000000ca5a1";
  const run = async (gtScore: number | null, customTokens: string[]) => {
    const app = Fastify();
    await app.register(gsheetPlugin, {
      token: "secret",
      priceBatcher: async () => ({ prices: {}, fxRate: 0.88 }),
      scamEnrichment: {
        loader: async () => new Map(gtScore == null ? [] : [[montra, { gt: { available: true, gtScore } }]]),
        logDecision: () => {},
      },
      scanRunner: async () => ({
        ok: true, chain: "ETHEREUM", chainName: "Ethereum", vm: "EVM", timestamp: new Date().toISOString(),
        native: { symbol: "ETH", balance: 0.01, priceEur: 2000, valueEur: 20 },
        tokens: [{ contract: montra, symbol: "$Montra", name: "Montrav2", balance: 200000, decimals: 18, priceEur: 0.0000226, valueEur: 4.53 }],
        totalValueEur: 24.53, errors: [], degraded: false, fxRate: 0.88, scanMs: 1,
      }),
    });
    const res = await app.inject({
      method: "POST", url: "/api/gsheet/scan", headers: { "x-gsheet-token": "secret" },
      payload: { address: "0x1111111111111111111111111111111111111111", chain: "ETHEREUM", customTokens, strictTokens: customTokens.length > 0 },
    });
    await app.close();
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    return {
      kept: body.tokens.some((t: { contract?: string }) => t.contract?.toLowerCase() === montra),
      blocked: (body.blockedContracts || []).includes(montra),
    };
  };
  const scam = await run(39.8, []);
  assert.deepEqual([scam.kept, scam.blocked], [false, true], "cashtag + GT 39.8 = scam: removed and reported as blocked");
  const noGt = await run(null, []);
  assert.deepEqual([noGt.kept, noGt.blocked], [true, false], "without market data the cashtag alone removes nothing");
  const declared = await run(39.8, [montra]);
  assert.deepEqual([declared.kept, declared.blocked], [true, false], "a token the tab declared needs structural or strong proof");
});

describe("POST /api/gsheet/kraken/balances (P2-DATA-KRAKEN-VIA-API)", () => {
  test("refuse sans jeton : aucun appel au fournisseur", async () => {
    const app = Fastify();
    let called = 0;
    await app.register(gsheetPlugin, { token: "secret", krakenBalancesProvider: async () => { called++; return { ok: true, balances: {}, fetchedAt: "", reused: false, nonce: "1" }; } });
    const res = await app.inject({ method: "POST", url: "/api/gsheet/kraken/balances" });
    assert.equal(res.statusCode, 401);
    assert.equal(called, 0);
    await app.close();
  });

  test("renvoie les quantites brutes et le nonce, sans cache HTTP", async () => {
    const app = Fastify();
    const seen: Array<string | null> = [];
    await app.register(gsheetPlugin, { token: "secret", krakenBalancesProvider: async (o) => { seen.push(o.nonceFloor); return { ok: true, balances: { XXBT: "0.1" }, fetchedAt: "2026-11-23T20:00:00.000Z", reused: true, nonce: "1800000000000001" }; } });
    const res = await app.inject({ method: "POST", url: "/api/gsheet/kraken/balances", headers: { "x-gsheet-token": "secret" }, payload: { nonceFloor: "1800000000000000" } });
    const bad = await app.inject({ method: "POST", url: "/api/gsheet/kraken/balances", headers: { "x-gsheet-token": "secret" }, payload: { nonceFloor: "1e18" } });
    assert.equal(bad.statusCode, 200);
    assert.deepEqual(seen, ["1800000000000000", null], "plancher transmis s il est valide, ignore sinon");
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["cache-control"], "no-store");
    assert.deepEqual(JSON.parse(res.body), { ok: true, balances: { XXBT: "0.1" }, fetchedAt: "2026-11-23T20:00:00.000Z", reused: true, nonce: "1800000000000001" });
    await app.close();
  });

  test("pause apres lockout : 503 avec l'heure de reprise", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, { token: "secret", krakenBalancesProvider: async () => ({ ok: false, status: 503, error: "kraken_paused", resumeAt: "2026-11-23T21:00:00.000Z" }) });
    const res = await app.inject({ method: "POST", url: "/api/gsheet/kraken/balances", headers: { "x-gsheet-token": "secret" } });
    assert.equal(res.statusCode, 503);
    assert.deepEqual(JSON.parse(res.body), { ok: false, error: "kraken_paused", resumeAt: "2026-11-23T21:00:00.000Z" });
    await app.close();
  });

  test("fournisseur absent ou en echec : 503 kraken_unavailable", async () => {
    const app = Fastify();
    await app.register(gsheetPlugin, { token: "secret", krakenBalancesProvider: async () => { throw new Error("db down"); } });
    const res = await app.inject({ method: "POST", url: "/api/gsheet/kraken/balances", headers: { "x-gsheet-token": "secret" } });
    assert.equal(res.statusCode, 503);
    assert.deepEqual(JSON.parse(res.body), { ok: false, error: "kraken_unavailable" });
    await app.close();
  });
});

describe("POST /api/gsheet/scan : échéance et appelant parti (audit du 11/11, point 10)", () => {
  const ADDRESS = "0x17d518736Ee9341dcDc0A2498e013D33cFcDD080";
  // Runner that only settles when its signal aborts, like an engine scan stuck on a slow RPC.
  const stuckRunner = (seen: { signal?: AbortSignal; abortedAt?: number }) => async (_input: unknown, signal: AbortSignal) => {
    seen.signal = signal;
    return new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () => { seen.abortedAt = Date.now(); reject(new Error("aborted")); }, { once: true });
    });
  };

  test("au-delà de l'échéance, le scan est annulé et la réponse est le repli dégradé chain_timeout", async () => {
    const seen: { signal?: AbortSignal; abortedAt?: number } = {};
    const app = Fastify();
    await app.register(gsheetPlugin, { token: "secret", scanTimeoutMs: 50, scanRunner: stuckRunner(seen) });
    const res = await app.inject({
      method: "POST",
      url: "/api/gsheet/scan",
      headers: { "x-gsheet-token": "secret" },
      payload: { address: ADDRESS, chain: "ETHEREUM" },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.degraded, true);
    assert.match(body.errors[0], /chain_timeout/);
    assert.equal(seen.signal?.aborted, true);
    await app.close();
  });

  test("au-delà du plafond, le scan suivant reçoit le repli dégradé sans appeler le moteur, puis la place se libère", async () => {
    const releases: Array<() => void> = [];
    let calls = 0;
    const app = Fastify();
    await app.register(gsheetPlugin, {
      token: "secret",
      scanRunner: async () => {
        calls += 1;
        await new Promise<void>((resolve) => releases.push(resolve));
        throw new Error("chain_not_found");
      },
    });
    const scan = () => app.inject({ method: "POST", url: "/api/gsheet/scan", headers: { "x-gsheet-token": "secret" }, payload: { address: ADDRESS, chain: "ETHEREUM" } });
    const running = Array.from({ length: GSHEET_MAX_CONCURRENT_SCANS }, () => scan().then((r) => r));
    while (releases.length < GSHEET_MAX_CONCURRENT_SCANS) await new Promise((r) => setTimeout(r, 5));
    const refused = await app.inject({ method: "POST", url: "/api/gsheet/scan", headers: { "x-gsheet-token": "secret" }, payload: { address: ADDRESS, chain: "ETHEREUM", customTokens: ["0x1111111111111111111111111111111111111111"] } });
    assert.equal(refused.statusCode, 200);
    const body = JSON.parse(refused.body);
    assert.equal(body.ok, true);
    assert.equal(body.degraded, true);
    assert.match(body.errors[0], /^\[WEB_SCAN_ERROR\] scan_busy/);
    assert.equal(body.native.balance, 0);
    assert.deepEqual(body.requestedTokens.map((t: { status: string }) => t.status), ["unknown"]);
    assert.equal(GSHEET_MAX_CONCURRENT_SCANS, 6);
    assert.equal(calls, GSHEET_MAX_CONCURRENT_SCANS, "le septième n'appelle pas le moteur");
    releases.splice(0).forEach((release) => release());
    assert.deepEqual((await Promise.all(running)).map((r) => r.statusCode), Array(GSHEET_MAX_CONCURRENT_SCANS).fill(404));
    const after = scan().then((r) => r);
    while (releases.length < 1) await new Promise((r) => setTimeout(r, 5));
    releases.splice(0).forEach((release) => release());
    assert.equal((await after).statusCode, 404, "la place est libérée, même après un échec");
    await app.close();
  });

  test("quand l'appelant coupe la connexion, le scan est annulé sans attendre l'échéance", async () => {
    const seen: { signal?: AbortSignal; abortedAt?: number } = {};
    const app = Fastify();
    await app.register(gsheetPlugin, { token: "secret", scanTimeoutMs: 60_000, scanRunner: stuckRunner(seen) });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as { port: number };
    const http = await import("node:http");
    const body = JSON.stringify({ address: ADDRESS, chain: "ETHEREUM" });
    const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/api/gsheet/scan", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), "x-gsheet-token": "secret" } });
    req.on("error", () => {});
    req.end(body);
    const started = Date.now();
    while (!seen.signal && Date.now() - started < 5_000) await new Promise((r) => setTimeout(r, 10));
    assert.ok(seen.signal, "le scan a démarré");
    assert.equal(seen.signal.aborted, false);
    const cutAt = Date.now();
    req.destroy();
    while (!seen.abortedAt && Date.now() - cutAt < 5_000) await new Promise((r) => setTimeout(r, 10));
    assert.ok(seen.abortedAt, "le scan est annulé après la coupure");
    assert.ok(seen.abortedAt - cutAt < 2_000, `annulé ${seen.abortedAt - cutAt} ms après la coupure`);
    await app.close();
  });

  test("un scan terminé à temps n'est pas annulé", async () => {
    let signal: AbortSignal | undefined;
    const app = Fastify();
    await app.register(gsheetPlugin, {
      token: "secret",
      scanTimeoutMs: 5_000,
      scanRunner: async (_input, s) => {
        signal = s;
        return { ok: true, chain: "ETHEREUM", chainName: "Ethereum", vm: "EVM", timestamp: new Date().toISOString(), native: { symbol: "ETH", balance: 0, priceEur: null, valueEur: null }, tokens: [], totalValueEur: 0, errors: [], degraded: false, fxRate: 0.86, scanMs: 1 };
      },
    });
    const res = await app.inject({ method: "POST", url: "/api/gsheet/scan", headers: { "x-gsheet-token": "secret" }, payload: { address: ADDRESS, chain: "ETHEREUM" } });
    assert.equal(res.statusCode, 200);
    assert.equal(JSON.parse(res.body).degraded, false);
    assert.equal(signal?.aborted, false);
    await app.close();
  });
});

test("a Chainbase staking that cannot be read leaves the scan incomplete when the tab shows it", async () => {
  const LOCKED = "0x0297E997b56017164110f75F71ecd58dA823085B";
  const app = Fastify();
  await app.register(gsheetPlugin, {
    token: "secret",
    priceBatcher: async () => ({ prices: {}, fxRate: 0.88 }),
    chainbaseStakingProvider: async () => { throw new Error("node down"); },
    scanRunner: async () => ({
      ok: true, chain: "BASE", chainName: "Base", vm: "EVM", timestamp: new Date().toISOString(),
      native: { symbol: "ETH", balance: 0, priceEur: null, valueEur: null },
      tokens: [], totalValueEur: 0, errors: [], degraded: false, fxRate: 0.88, scanMs: 1,
    }),
  });
  const read = async (heldContracts: string[]) => {
    const res = await app.inject({ method: "POST", url: "/api/gsheet/scan", headers: { "x-gsheet-token": "secret" }, payload: { address: "0x17d518736ee9341dcdc0a2498e013d33cfcdd080", chain: "BASE", heldContracts } });
    const { degraded, errors } = JSON.parse(res.body);
    return [degraded, errors];
  };
  assert.deepEqual(await read([LOCKED]), [true, ["[DEGRADED] Chainbase staking balance unavailable"]]);
  assert.deepEqual(await read([]), [false, []]);
  await app.close();
});
