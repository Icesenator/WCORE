const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const test = require("node:test");
const {
  app,
  binanceFetch,
  collectStockFxQuotes,
  collectStockNativeQuotes,
  stockChangesFromChart,
  normalizeStockFxCurrencies,
  normalizeStockQuoteSymbols,
  normalizeCoinbasePrivateKeyPem,
  mapBybitTickerPricesEur,
  mapCoinbaseTickerPricesEur,
  mapOkxTickerPricesEur,
  mapBybitTickerPricesUsd,
  enrichRowsWithUsdPrices,
  okxPushRow,
  mergeOkxEarnBalances,
} = require("./server.js");

const SERVER_SRC = fs.readFileSync(require.resolve("./server.js"), "utf8");

async function withServer(run) {
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    const address = server.address();
    await run("http://127.0.0.1:" + address.port);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  }
}

async function postAndDisconnect(url, body) {
  await new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = http.request({
      hostname: target.hostname,
      port: target.port,
      path: target.pathname,
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
    req.on("error", (err) => err.code === "ECONNRESET" ? resolve() : reject(err));
    req.end(JSON.stringify(body), () => setTimeout(() => {
      req.destroy();
      resolve();
    }, 10));
  });
}

test("normalizeCoinbasePrivateKeyPem rebuilds single-line EC PEM pasted from an input", () => {
  const raw = "-----BEGIN EC PRIVATE KEY----- MHcCAQEEIFakeBase64LineOneFakeBase64LineTwoFakeBase64LineTreFakeBase64LineFor -----END EC PRIVATE KEY-----";

  const pem = normalizeCoinbasePrivateKeyPem(raw);

  assert.match(pem, /^-----BEGIN EC PRIVATE KEY-----\n/);
  assert.match(pem, /\n-----END EC PRIVATE KEY-----$/);
  assert.ok(!pem.includes("KEY----- "));
});

test("normalizeCoinbasePrivateKeyPem preserves literal escaped newlines", () => {
  const raw = "-----BEGIN PRIVATE KEY-----\\nabc\\ndef\\n-----END PRIVATE KEY-----";

  assert.equal(normalizeCoinbasePrivateKeyPem(raw), "-----BEGIN PRIVATE KEY-----\nabc\ndef\n-----END PRIVATE KEY-----");
});

test("mapBybitTickerPricesEur prices exact symbols from USDT spot tickers", () => {
  const prices = mapBybitTickerPricesEur(["CC", "LINK"], [
    { symbol: "CCUSDT", lastPrice: "0.12" },
    { symbol: "LINKUSDT", lastPrice: "10" },
  ], 1.1);

  assert.equal(prices.CC.priceEur, 0.12 / 1.1);
  assert.equal(prices.CC.source, "bybit:CCUSDT");
  assert.equal(prices.LINK.priceEur, 10 / 1.1);
});

test("relay price mappers treat BCPEUR as a euro stable asset", () => {
  const prices = mapBybitTickerPricesEur(["BCPEUR"], [], 1.1);

  assert.equal(prices.BCPEUR.priceEur, 1);
  assert.equal(prices.BCPEUR.source, "bybit:fiat-eur");
});

test("mapCoinbaseTickerPricesEur prices exact symbols from USD spot tickers", () => {
  const prices = mapCoinbaseTickerPricesEur(["ALEO", "VET"], {
    ALEO: { amount: "0.032" },
    VET: { amount: "0.0052" },
  }, 1.1);

  assert.equal(prices.ALEO.priceEur, 0.032 / 1.1);
  assert.equal(prices.ALEO.source, "coinbase:ALEO-USD");
  assert.equal(prices.VET.priceEur, 0.0052 / 1.1);
});

test("mapOkxTickerPricesEur prices exact symbols from OKX spot tickers", () => {
  const prices = mapOkxTickerPricesEur(["ZEC", "CRO"], [
    { instId: "ZEC-USDT", last: "420" },
    { instId: "CRO-USDT", last: "0.08" },
  ], 1.2);

  assert.equal(prices.ZEC.priceEur, 420 / 1.2);
  assert.equal(prices.ZEC.source, "okx:ZEC-USDT");
  assert.equal(prices.CRO.priceEur, 0.08 / 1.2);
});

test("mapBybitTickerPricesUsd prices exact symbols from Bybit spot tickers", () => {
  assert.deepEqual(mapBybitTickerPricesUsd(["BTC", "USDT", "SLX"], [
    { symbol: "BTCUSDT", lastPrice: "100000" },
    { symbol: "SLXUSDC", lastPrice: "0.12" },
  ]), {
    BTC: 100000,
    USDT: 1,
    SLX: 0.12,
  });
});

test("generic CEX USD enrichment preserves row shape and derives value metadata", async () => {
  const rows = await enrichRowsWithUsdPrices([
    ["BTC", 0.2],
    ["USDT", 5],
    ["KNOWN", 2, 10, 5],
  ], async (symbols) => {
    assert.deepEqual(symbols.sort(), ["BTC", "USDT"]);
    return { BTC: 100000, USDT: 1 };
  });
  assert.deepEqual(rows.map((row) => Array.from({ length: 5 }, (_, i) => row[i])), [
    ["BTC", 0.2, undefined, 20000, 100000],
    ["USDT", 5, undefined, 5, 1],
    ["KNOWN", 2, 10, 5, undefined],
  ]);
});

test("mergeOkxEarnBalances merges savings and staking/defi active orders", () => {
  const rows = [["USDT", 10, "trading"]];
  const seen = { "USDT|trading": 0 };

  mergeOkxEarnBalances(rows, seen, {
    savings: [
      { ccy: "USDT", amt: "2.5" },
      { ccy: "EUR", redemptAmt: "4" },
      { ccy: "BTC", earningAmt: "0.01" },
      { ccy: "ZERO", amt: "0" },
    ],
    stakingDefi: [
      { ccy: "SOL", investData: [{ amt: "1.25" }] },
      { ccy: "ETH", investData: [{ ccy: "ETH", amt: "0.5" }, { ccy: "USDT", amt: "3" }] },
      { ccy: "BAD", investData: [{ amt: "0" }] },
    ],
  });

  assert.deepEqual(rows, [
    ["USDT", 10, "trading"],
    ["USDT", 5.5, "earn"],
    ["EURC", 4, "earn"],
    ["BTC", 0.01, "earn"],
    ["SOL", 1.25, "earn"],
    ["ETH", 0.5, "earn"],
  ]);
});

test("OKX rows preserve source buckets instead of labelling Earn as spot", () => {
  const rows = [];
  const seen = {};

  okxPushRow(rows, seen, "BTC", "0.1", "trading");
  okxPushRow(rows, seen, "BTC", "0.2", "earn");
  okxPushRow(rows, seen, "BTC", "0.3", "earn");

  assert.deepEqual(rows, [
    ["BTC", 0.1, "trading"],
    ["BTC", 0.5, "earn"],
  ]);
});

test("OKX rows preserve native USD valuation metadata when provided", () => {
  const rows = [];
  const seen = {};

  okxPushRow(rows, seen, "BTC", "0.1", "trading", { valueUsd: 10, priceUsd: 100 });
  okxPushRow(rows, seen, "BTC", "0.2", "trading", { valueUsd: 30, priceUsd: 150 });
  okxPushRow(rows, seen, "SLX", "8", "funding", { priceUsd: 0.12 });

  assert.deepEqual(rows, [
    ["BTC", 0.3, "trading", 40, 133.33333333333334],
    ["SLX", 8, "funding", 0.96, 0.12],
  ]);
});

test("legacy OKX endpoint enriches funding and earn rows with OKX ticker prices", async () => {
  const previousToken = process.env.RELAY_TOKEN;
  const previousFetchBalances = app.locals.okxFetchBalances;
  const previousFetchPricesUsd = app.locals.fetchOkxPricesUsd;
  process.env.RELAY_TOKEN = "test-token";
  app.locals.okxFetchBalances = async () => [["SLX", 8, "funding"], ["BTC", 0.1, "earn"]];
  app.locals.fetchOkxPricesUsd = async (symbols) => {
    assert.deepEqual(symbols.sort(), ["BTC", "SLX"]);
    return { SLX: 0.12, BTC: 100000 };
  };
  try {
    await withServer(async (baseUrl) => {
      const viaQuery = await fetch(baseUrl + "/okx?token=test-token");
      assert.equal(viaQuery.status, 401, "a token in the URL is no longer accepted (audit W5)");
      const response = await fetch(baseUrl + "/okx", { headers: { "x-relay-token": "test-token" } });
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.deepEqual(body.spot, [["SLX", 8, "funding", 0.96, 0.12], ["BTC", 0.1, "earn", 10000, 100000]]);
    });
  } finally {
    if (previousToken == null) delete process.env.RELAY_TOKEN;
    else process.env.RELAY_TOKEN = previousToken;
    if (previousFetchBalances) app.locals.okxFetchBalances = previousFetchBalances;
    else delete app.locals.okxFetchBalances;
    if (previousFetchPricesUsd) app.locals.fetchOkxPricesUsd = previousFetchPricesUsd;
    else delete app.locals.fetchOkxPricesUsd;
  }
});

test("OKX earn fetches are timeout guarded so /okx never hangs on finance endpoints", () => {
  assert.match(SERVER_SRC, /const OKX_EARN_FETCH_TIMEOUT_MS\s*=\s*8000/);
  assert.match(SERVER_SRC, /signal:\s*options\s*&&\s*options\.signal/);
  assert.match(SERVER_SRC, /okxEarnAuthGet\(/);
  assert.match(SERVER_SRC, /controller\.abort\(/);
  assert.match(SERVER_SRC, /Promise\.allSettled\(/);
});

test("collectStockNativeQuotes returns HYXS from SKHY Nasdaq in native USD", async () => {
  const quotes = await collectStockNativeQuotes(["HYXS"], {
    fetchQuote: async (candidate) => candidate === "SKHY"
      ? { price: 143.5, currency: "USD", currencyRaw: "USD" }
      : null,
  });

  assert.deepEqual(quotes.HYXS, {
    priceNative: 143.5,
    currency: "USD",
    yahooTicker: "SKHY",
    source: "yahoo:relay",
  });
});

test("collectStockNativeQuotes uses exact raw Yahoo tickers only when no explicit alias exists", async () => {
  const rawCandidates = [];
  const rawQuotes = await collectStockNativeQuotes(["AAPL"], {
    fetchQuote: async (candidate) => {
      rawCandidates.push(candidate);
      return null;
    },
  });
  const aliasCandidates = [];
  const aliasQuotes = await collectStockNativeQuotes(["SHEL"], {
    fetchQuote: async (candidate) => {
      aliasCandidates.push(candidate);
      return { price: 100, currency: "USD", currencyRaw: "USD" };
    },
  });

  assert.deepEqual(rawQuotes, {});
  assert.deepEqual(rawCandidates, ["AAPL"]);
  assert.equal(aliasQuotes.SHEL.yahooTicker, "SHEL.L");
  assert.deepEqual(aliasCandidates, ["SHEL.L"]);
});

test("collectStockNativeQuotes maps the CompaniesMarketCap SK Hynix ticker to SKHY Nasdaq", async () => {
  const candidates = [];
  const quotes = await collectStockNativeQuotes(["000660.KS"], {
    fetchQuote: async (candidate) => {
      candidates.push(candidate);
      return { price: 143.5, currency: "USD", currencyRaw: "USD" };
    },
  });

  assert.deepEqual(candidates, ["SKHY"]);
  assert.deepEqual(quotes["000660.KS"], {
    priceNative: 143.5,
    currency: "USD",
    yahooTicker: "SKHY",
    source: "yahoo:relay",
  });
});

test("collectStockFxQuotes returns KRW units per EUR and canonicalizes GBX to GBP", async () => {
  const candidates = [];
  const quotes = await collectStockFxQuotes(["KRW", "GBX", "GBp", "EUR"], {
    fetchQuote: async (candidate) => {
      candidates.push(candidate);
      return { price: candidate === "EURKRW=X" ? 1717.17 : 0.86, currency: "EUR" };
    },
  });

  assert.deepEqual(candidates, ["EURKRW=X", "EURGBP=X"]);
  assert.deepEqual(quotes.KRW, { unitsPerEur: 1717.17, currency: "KRW", yahooTicker: "EURKRW=X", source: "yahoo:relay" });
  assert.deepEqual(quotes.GBP, { unitsPerEur: 0.86, currency: "GBP", yahooTicker: "EURGBP=X", source: "yahoo:relay" });
  assert.deepEqual(quotes.EUR, { unitsPerEur: 1, currency: "EUR", yahooTicker: "EUR", source: "identity:eur" });
});

test("normalizeStockFxCurrencies validates before dedupe and rejects unsupported currencies", () => {
  assert.equal(normalizeStockFxCurrencies(Array.from({ length: 21 }, () => "KRW")), null);
  assert.equal(normalizeStockFxCurrencies(["KRW", "USD"]), null);
  assert.deepEqual(normalizeStockFxCurrencies(["gbx", "GBp", "krw"]), ["GBP", "KRW"]);
});

test("collectStockFxQuotes propagates the shared abort without launching later work", async () => {
  const controller = new AbortController();
  const candidates = [];
  const collecting = collectStockFxQuotes(["KRW", "JPY"], {
    concurrency: 1,
    signal: controller.signal,
    fetchQuote: (candidate, options) => {
      candidates.push(candidate);
      return new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true }));
    },
  });
  setTimeout(() => controller.abort(new Error("deadline")), 5);

  await collecting;
  assert.deepEqual(candidates, ["EURKRW=X"]);
});

test("collectStockFxQuotes bounds workers and aborts each fetch at its timeout", async () => {
  let active = 0;
  let maxActive = 0;
  const signals = [];
  // The production deadline is AbortSignal.timeout, whose timer is deliberately
  // unref'd: a live server is held open by its listening socket. Here every worker
  // waits only on that deadline, so without a ref'd timer the loop would drain and
  // Node would cancel the test before the aborts it is asserting ever fire.
  const keepEventLoopAlive = setInterval(() => {}, 5);
  try {
    await collectStockFxQuotes(["KRW", "JPY", "CHF", "CAD"], {
      concurrency: 2,
      timeoutMs: 10,
      fetchQuote: (_candidate, options) => {
        active++;
        maxActive = Math.max(maxActive, active);
        signals.push(options.signal);
        return new Promise((_resolve, reject) => {
          options.signal.addEventListener("abort", () => {
            active--;
            reject(options.signal.reason);
          }, { once: true });
        });
      },
    });
  } finally {
    clearInterval(keepEventLoopAlive);
  }

  assert.equal(maxActive, 2);
  assert.equal(signals.length, 4);
  assert.ok(signals.every((signal) => signal instanceof AbortSignal && signal.aborted));
});

test("collectStockNativeQuotes does not apply the Samsung receipt multiplier", async () => {
  const quotes = await collectStockNativeQuotes(["ssu", "SSU"], {
    fetchQuote: async () => ({ price: 87000, currency: "KRW", currencyRaw: "KRW" }),
  });

  assert.deepEqual(quotes.SSU, {
    priceNative: 87000,
    currency: "KRW",
    yahooTicker: "005930.KS",
    source: "yahoo:relay",
  });
  assert.equal(Object.keys(quotes).length, 1);
});

test("collectStockNativeQuotes canonicalizes Yahoo GBp pence to GBX", async () => {
  const quotes = await collectStockNativeQuotes(["SHEL"], {
    fetchQuote: async () => ({ price: 2815, currency: "GBp", currencyRaw: "GBp" }),
  });

  assert.equal(quotes.SHEL.currency, "GBX");
});

test("collectStockNativeQuotes bounds concurrency and supplies a fetch timeout", async () => {
  let active = 0;
  let maxActive = 0;
  const signals = [];
  await collectStockNativeQuotes(["AAPL", "MSFT", "NVDA", "AMD", "META"], {
    concurrency: 2,
    timeoutMs: 1234,
    fetchQuote: async (_candidate, options) => {
      active++;
      maxActive = Math.max(maxActive, active);
      signals.push(options.signal);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      return { price: 1, currency: "USD", currencyRaw: "USD" };
    },
  });

  assert.equal(maxActive, 2);
  assert.equal(signals.length, 5);
  assert.ok(signals.every((signal) => signal instanceof AbortSignal));
});

test("collectStockNativeQuotes propagates a shared abort and does not launch later candidates", async () => {
  const controller = new AbortController();
  const candidates = [];
  const signals = [];
  const collecting = collectStockNativeQuotes(["TCTZF"], {
    signal: controller.signal,
    timeoutMs: 100,
    fetchQuote: (candidate, options) => {
      candidates.push(candidate);
      signals.push(options.signal);
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
      });
    },
  });

  setTimeout(() => controller.abort(new Error("request deadline")), 5);
  await collecting;

  assert.deepEqual(candidates, ["TCEHY"]);
  assert.equal(signals.length, 1);
  assert.equal(signals[0].aborted, true);
});

test("normalizeStockQuoteSymbols rejects more than 300 requested symbols before deduplication", () => {
  assert.equal(normalizeStockQuoteSymbols(Array.from({ length: 301 }, () => "AAPL")), null);
});

test("POST /stock/quotes returns only the native quote contract", async () => {
  const previousToken = process.env.RELAY_TOKEN;
  const previousFetch = global.fetch;
  process.env.RELAY_TOKEN = "relay-test-token";
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      chart: { result: [{ meta: { regularMarketPrice: 143.5, currency: "USD" } }] },
    }),
  });
  try {
    await withServer(async (baseUrl) => {
      const response = await previousFetch(baseUrl + "/stock/quotes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "relay-test-token", symbols: ["hyxs"] }),
      });

      assert.deepEqual(await response.json(), {
        ok: true,
        quotes: {
          HYXS: {
            priceNative: 143.5,
            currency: "USD",
            yahooTicker: "SKHY",
            source: "yahoo:relay",
          },
        },
      });
    });
  } finally {
    global.fetch = previousFetch;
    if (previousToken == null) delete process.env.RELAY_TOKEN;
    else process.env.RELAY_TOKEN = previousToken;
  }
});

test("POST /stock/quotes omits Yahoo quotes with missing or blank currency", async () => {
  const previousToken = process.env.RELAY_TOKEN;
  const previousFetch = global.fetch;
  process.env.RELAY_TOKEN = "relay-test-token";
  let call = 0;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      chart: { result: [{ meta: { regularMarketPrice: 100, ...(call++ === 0 ? {} : { currency: "   " }) } }] },
    }),
  });
  try {
    await withServer(async (baseUrl) => {
      const response = await previousFetch(baseUrl + "/stock/quotes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "relay-test-token", symbols: ["AAPL", "MSFT"] }),
      });
      assert.deepEqual((await response.json()).quotes, {});
    });
  } finally {
    global.fetch = previousFetch;
    if (previousToken == null) delete process.env.RELAY_TOKEN;
    else process.env.RELAY_TOKEN = previousToken;
  }
});

test("POST /stock/quotes uses the canonical TSFA Taiwan ticker without changing legacy prices", async () => {
  const previousToken = process.env.RELAY_TOKEN;
  const previousFetch = global.fetch;
  process.env.RELAY_TOKEN = "relay-test-token";
  const yahooUrls = [];
  global.fetch = async (url) => {
    const value = String(url);
    if (value.includes("api.binance.com/api/v3/ticker/price")) return { ok: true, text: async () => "[]" };
    yahooUrls.push(value);
    return {
      ok: true,
      json: async () => ({ chart: { result: [{ meta: { regularMarketPrice: 100, currency: value.includes("2330.TW") ? "TWD" : "USD" } }] } }),
    };
  };
  try {
    await withServer(async (baseUrl) => {
      const nativeResponse = await previousFetch(baseUrl + "/stock/quotes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "relay-test-token", symbols: ["TSFA"] }),
      });
      assert.deepEqual((await nativeResponse.json()).quotes.TSFA, {
        priceNative: 100,
        currency: "TWD",
        yahooTicker: "2330.TW",
        source: "yahoo:relay",
      });

      await previousFetch(baseUrl + "/stock/prices", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "relay-test-token", symbols: ["TSFA"] }),
      });
      // Binance ne donne pas de taux ici : le relais demande EURUSD=X a Yahoo (secours), hors sujet.
      const stockUrls = yahooUrls.filter((u) => !u.includes("EURUSD%3DX") && !u.includes("EURUSD=X"));
      assert.ok(stockUrls[0].includes("2330.TW"));
      assert.ok(stockUrls[1].includes("TSM"));
    });
  } finally {
    global.fetch = previousFetch;
    if (previousToken == null) delete process.env.RELAY_TOKEN;
    else process.env.RELAY_TOKEN = previousToken;
  }
});

test("POST /stock/quotes requires relay auth and rejects invalid symbol bounds", async () => {
  const previousToken = process.env.RELAY_TOKEN;
  process.env.RELAY_TOKEN = "relay-test-token";
  try {
    await withServer(async (baseUrl) => {
      const unauthorized = await fetch(baseUrl + "/stock/quotes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ symbols: ["AAPL"] }),
      });
      assert.equal(unauthorized.status, 401);

      const queryOnly = await fetch(baseUrl + "/stock/quotes?token=relay-test-token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ symbols: ["AAPL"] }),
      });
      assert.equal(queryOnly.status, 401);

      const tooMany = await fetch(baseUrl + "/stock/quotes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "relay-test-token", symbols: Array.from({ length: 301 }, (_, i) => "S" + i) }),
      });
      assert.equal(tooMany.status, 400);

      const invalid = await fetch(baseUrl + "/stock/quotes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "relay-test-token", symbols: ["AAPL", "not valid!"] }),
      });
      assert.equal(invalid.status, 400);
    });
  } finally {
    if (previousToken == null) delete process.env.RELAY_TOKEN;
    else process.env.RELAY_TOKEN = previousToken;
  }
});

test("POST /stock/fx-quotes requires auth, enforces bounds, and returns raw FX quotes", async () => {
  const previousToken = process.env.RELAY_TOKEN;
  const previousFetch = global.fetch;
  process.env.RELAY_TOKEN = "relay-test-token";
  global.fetch = async (url) => ({
    ok: true,
    json: async () => ({ chart: { result: [{ meta: { regularMarketPrice: String(url).includes("EURKRW") ? 1717.17 : 0.86, currency: "EUR" } }] } }),
  });
  try {
    await withServer(async (baseUrl) => {
      const unauthorized = await previousFetch(baseUrl + "/stock/fx-quotes", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ currencies: ["KRW"] }) });
      assert.equal(unauthorized.status, 401);
      const queryOnly = await previousFetch(baseUrl + "/stock/fx-quotes?token=relay-test-token", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ currencies: ["KRW"] }) });
      assert.equal(queryOnly.status, 401);
      const tooMany = await previousFetch(baseUrl + "/stock/fx-quotes", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: "relay-test-token", currencies: Array.from({ length: 21 }, () => "KRW") }) });
      assert.equal(tooMany.status, 400);
      const invalid = await previousFetch(baseUrl + "/stock/fx-quotes", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: "relay-test-token", currencies: ["USD"] }) });
      assert.equal(invalid.status, 400);
      const response = await previousFetch(baseUrl + "/stock/fx-quotes", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: "relay-test-token", currencies: ["KRW", "GBX"] }) });
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.quotes.KRW.unitsPerEur, 1717.17);
      assert.equal(body.quotes.GBP.yahooTicker, "EURGBP=X");
    });
  } finally {
    global.fetch = previousFetch;
    if (previousToken == null) delete process.env.RELAY_TOKEN;
    else process.env.RELAY_TOKEN = previousToken;
  }
});

test("POST /stock/fx-quotes applies one shared request deadline", async () => {
  const previousEnv = process.env.NODE_ENV;
  const previousToken = process.env.RELAY_TOKEN;
  const previousFetch = global.fetch;
  const previousTimeout = app.locals.stockFxRequestTimeoutMs;
  process.env.RELAY_TOKEN = "relay-test-token";
  process.env.NODE_ENV = "test";
  app.locals.stockFxRequestTimeoutMs = 15;
  const signals = [];
  global.fetch = async (_url, options) => {
    signals.push(options.signal);
    return new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
    });
  };
  try {
    await withServer(async (baseUrl) => {
      const startedAt = Date.now();
      const response = await previousFetch(baseUrl + "/stock/fx-quotes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "relay-test-token", currencies: ["KRW", "JPY", "CHF", "CAD", "AUD"] }),
      });

      assert.equal(response.status, 200);
      assert.deepEqual((await response.json()).quotes, {});
      assert.ok(Date.now() - startedAt < 250);
      assert.equal(signals.length, 4);
      assert.ok(signals.every((signal) => signal.aborted));
    });
  } finally {
    global.fetch = previousFetch;
    if (previousTimeout == null) delete app.locals.stockFxRequestTimeoutMs;
    else app.locals.stockFxRequestTimeoutMs = previousTimeout;
    if (previousEnv == null) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousEnv;
    if (previousToken == null) delete process.env.RELAY_TOKEN;
    else process.env.RELAY_TOKEN = previousToken;
  }
});

test("production ignores mutable stock FX timeout overrides", async () => {
  const previousEnv = process.env.NODE_ENV;
  const previousToken = process.env.RELAY_TOKEN;
  const previousFetch = global.fetch;
  const previousTimeout = app.locals.stockFxRequestTimeoutMs;
  process.env.NODE_ENV = "production";
  process.env.RELAY_TOKEN = "relay-test-token";
  app.locals.stockFxRequestTimeoutMs = 1;
  global.fetch = async () => {
    await new Promise((resolve) => setTimeout(resolve, 15));
    return { ok: true, json: async () => ({ chart: { result: [{ meta: { regularMarketPrice: 1717.17, currency: "EUR" } }] } }) };
  };
  try {
    await withServer(async (baseUrl) => {
      const response = await previousFetch(baseUrl + "/stock/fx-quotes", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: "relay-test-token", currencies: ["KRW"] }) });
      assert.equal((await response.json()).quotes.KRW.unitsPerEur, 1717.17);
    });
  } finally {
    global.fetch = previousFetch;
    if (previousTimeout == null) delete app.locals.stockFxRequestTimeoutMs;
    else app.locals.stockFxRequestTimeoutMs = previousTimeout;
    if (previousEnv == null) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousEnv;
    if (previousToken == null) delete process.env.RELAY_TOKEN;
    else process.env.RELAY_TOKEN = previousToken;
  }
});

test("stock quote endpoints abort outbound work when the client disconnects", async () => {
  const previousToken = process.env.RELAY_TOKEN;
  const previousFetch = global.fetch;
  process.env.RELAY_TOKEN = "relay-test-token";
  const aborted = [];
  global.fetch = async (_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener("abort", () => {
      aborted.push(options.signal.aborted);
      reject(options.signal.reason);
    }, { once: true });
  });
  try {
    await withServer(async (baseUrl) => {
      await postAndDisconnect(baseUrl + "/stock/quotes", { token: "relay-test-token", symbols: ["AAPL"] });
      await postAndDisconnect(baseUrl + "/stock/fx-quotes", { token: "relay-test-token", currencies: ["KRW"] });
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(aborted, [true, true]);
    });
  } finally {
    global.fetch = previousFetch;
    if (previousToken == null) delete process.env.RELAY_TOKEN;
    else process.env.RELAY_TOKEN = previousToken;
  }
});

test("POST /stock/prices refuses a query token and accepts it in the body", async () => {
  const previousToken = process.env.RELAY_TOKEN;
  const previousFetch = global.fetch;
  process.env.RELAY_TOKEN = "relay-test-token";
  global.fetch = async () => ({ ok: true, text: async () => "[]" });
  try {
    await withServer(async (baseUrl) => {
      const response = await previousFetch(baseUrl + "/stock/prices?token=relay-test-token", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ symbols: [] }) });
      assert.equal(response.status, 401, "a token in the URL is no longer accepted (audit W5)");
      const viaBody = await previousFetch(baseUrl + "/stock/prices", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: "relay-test-token", symbols: [] }) });
      assert.equal(viaBody.status, 200);
    });
  } finally {
    global.fetch = previousFetch;
    if (previousToken == null) delete process.env.RELAY_TOKEN;
    else process.env.RELAY_TOKEN = previousToken;
  }
});

test("POST /stock/prices keeps legacy GBp-to-EUR conversion behavior", async () => {
  const previousToken = process.env.RELAY_TOKEN;
  const previousFetch = global.fetch;
  process.env.RELAY_TOKEN = "relay-test-token";
  global.fetch = async (url) => {
    const value = String(url);
    if (value.includes("api.binance.com/api/v3/ticker/price")) {
      return { ok: true, text: async () => "[]" };
    }
    if (value.includes("SHEL.L")) {
      return {
        ok: true,
        json: async () => ({ chart: { result: [{ meta: { regularMarketPrice: 100, currency: "GBp" } }] } }),
      };
    }
    if (value.includes("EURGBP%3DX")) {
      return {
        ok: true,
        json: async () => ({ chart: { result: [{ meta: { regularMarketPrice: 0.8, currency: "GBP" } }] } }),
      };
    }
    throw new Error("Unexpected fetch " + value);
  };
  try {
    await withServer(async (baseUrl) => {
      const response = await previousFetch(baseUrl + "/stock/prices", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "relay-test-token", symbols: ["SHEL"] }),
      });
      const body = await response.json();

      assert.equal(body.prices.SHEL.priceEur, 1.25);
      assert.equal(body.prices.SHEL.source, "yahoo:gbx:SHEL.L");
    });
  } finally {
    global.fetch = previousFetch;
    if (previousToken == null) delete process.env.RELAY_TOKEN;
    else process.env.RELAY_TOKEN = previousToken;
  }
});

test("relay auth accepts the token as a header, keeping it out of URLs and logs", async () => {
  const previousToken = process.env.RELAY_TOKEN;
  const previousFetch = global.fetch;
  process.env.RELAY_TOKEN = "relay-test-token";
  global.fetch = async () => ({
    ok: true,
    json: async () => ({ chart: { result: [{ meta: { regularMarketPrice: 0.86, currency: "EUR" } }] } }),
  });
  try {
    await withServer(async (baseUrl) => {
      // A query string leaks the shared secret into access logs and Referer headers,
      // so the header is the supported way to authenticate.
      const viaHeader = await previousFetch(baseUrl + "/stock/fx-quotes", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-relay-token": "relay-test-token" },
        body: JSON.stringify({ currencies: ["KRW"] }),
      });
      assert.equal(viaHeader.status, 200);

      const viaBearer = await previousFetch(baseUrl + "/stock/fx-quotes", {
        method: "POST",
        headers: { "Content-Type": "application/json", authorization: "Bearer relay-test-token" },
        body: JSON.stringify({ currencies: ["KRW"] }),
      });
      assert.equal(viaBearer.status, 200);

      const wrongHeader = await previousFetch(baseUrl + "/stock/fx-quotes", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-relay-token": "nope" },
        body: JSON.stringify({ currencies: ["KRW"] }),
      });
      assert.equal(wrongHeader.status, 401);
    });
  } finally {
    global.fetch = previousFetch;
    if (previousToken == null) delete process.env.RELAY_TOKEN;
    else process.env.RELAY_TOKEN = previousToken;
  }
});

test("relay auth still refuses a query token where none was ever accepted", async () => {
  const previousToken = process.env.RELAY_TOKEN;
  process.env.RELAY_TOKEN = "relay-test-token";
  try {
    await withServer(async (baseUrl) => {
      // Centralising the auth check must not widen where a token is accepted:
      // /stock/quotes only ever read it from the body.
      const viaQuery = await fetch(baseUrl + "/stock/quotes?token=relay-test-token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ symbols: ["AAPL"] }),
      });
      assert.equal(viaQuery.status, 401);
    });
  } finally {
    if (previousToken == null) delete process.env.RELAY_TOKEN;
    else process.env.RELAY_TOKEN = previousToken;
  }
});

test("relay rate limit caps a flood and never throttles the health probe", async () => {
  const previousLimit = process.env.RELAY_RATE_LIMIT;
  process.env.RELAY_RATE_LIMIT = "5";
  try {
    await withServer(async (baseUrl) => {
      // The relay had no limit at all, so anyone could drive unbounded signed traffic
      // toward the exchanges from this single IP.
      let sawRateLimited = false;
      for (let i = 0; i < 50; i++) {
        const res = await fetch(baseUrl + "/stock/quotes", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        });
        if (res.status === 429) { sawRateLimited = true; break; }
      }
      assert.equal(sawRateLimited, true, "a flood must eventually be rate limited");

      const health = await fetch(baseUrl + "/health");
      assert.equal(health.status, 200, "the Railway health probe must never be throttled");
    });
  } finally {
    if (previousLimit == null) delete process.env.RELAY_RATE_LIMIT;
    else process.env.RELAY_RATE_LIMIT = previousLimit;
  }
});
// --- Variations actions depuis un mois de clotures Yahoo ---
const DAY = 86400;
function chartFixture() {
  const marketTime = 40 * DAY + 20 * 3600; // jour 40, seance en cours
  const stamps = [], closes = [];
  for (let d = 9; d <= 40; d++) { stamps.push(d * DAY + 14 * 3600); closes.push(100 + d); }
  return {
    meta: { regularMarketPrice: 150, regularMarketTime: marketTime, chartPreviousClose: 100, gmtoffset: 0, currency: "USD" },
    timestamp: stamps,
    indicators: { quote: [{ close: closes }] },
  };
}

test("stockChangesFromChart derives day, week and month from past daily closes", () => {
  const chart = chartFixture();
  const changes = stockChangesFromChart(chart, chart.meta.regularMarketTime);
  assert.ok(Math.abs(changes.d1 - (150 / 139 - 1) * 100) < 1e-9); // veille = jour 39
  assert.ok(Math.abs(changes.w1 - (150 / 133 - 1) * 100) < 1e-9); // jour 33
  assert.ok(Math.abs(changes.m1 - (150 / 110 - 1) * 100) < 1e-9); // jour 10
});

test("stockChangesFromChart ignores the current session bar and null closes", () => {
  const chart = chartFixture();
  chart.indicators.quote[0].close[chart.timestamp.length - 2] = null; // veille manquante
  const changes = stockChangesFromChart(chart, chart.meta.regularMarketTime);
  assert.ok(Math.abs(changes.d1 - (150 / 138 - 1) * 100) < 1e-9);
});

test("stockChangesFromChart falls back to chartPreviousClose for the month and never invents zero", () => {
  const chart = chartFixture();
  chart.timestamp = chart.timestamp.slice(-10);
  chart.indicators.quote[0].close = chart.indicators.quote[0].close.slice(-10);
  const changes = stockChangesFromChart(chart, chart.meta.regularMarketTime);
  assert.ok(Math.abs(changes.m1 - 50) < 1e-9);
  assert.deepEqual(stockChangesFromChart({ meta: { regularMarketPrice: 150, regularMarketTime: 40 * DAY } }, 40 * DAY), { d1: null, w1: null, m1: null });
  assert.deepEqual(stockChangesFromChart(chartFixture(), 60 * DAY), { d1: null, w1: null, m1: null }); // cours trop ancien
});

test("collectStockNativeQuotes forwards bounded changes and omits them when unknown", async () => {
  const quotes = await collectStockNativeQuotes(["AAPL", "MSFT"], {
    fetchQuote: async (candidate) => candidate === "AAPL"
      ? { price: 10, currency: "USD", currencyRaw: "USD", changes: { d1: 1.5, w1: 5000, m1: null } }
      : { price: 20, currency: "USD", currencyRaw: "USD", changes: { d1: null, w1: null, m1: null } },
  });
  assert.deepEqual(quotes.AAPL.changes, { d1: 1.5, w1: null, m1: null });
  assert.equal("changes" in quotes.MSFT, false);
});

const { okxMergeSubaccountBalances, okxPushRow: okxPushRowForSub } = require("./server.js");

test("okxMergeSubaccountBalances adds trading and funding balances of each sub-account", async () => {
  const rows = [], seen = {};
  okxPushRowForSub(rows, seen, "ETH", "10", "funding");
  const calls = [];
  const count = await okxMergeSubaccountBalances(
    async (path, params) => {
      calls.push(path + (params && params.subAcct ? ":" + params.subAcct : ""));
      if (path === "/api/v5/users/subaccount/list") return { data: [{ subAcct: "sub1" }, { subAcct: "bad name!" }] };
      if (path === "/api/v5/account/subaccount/balances") return { data: [{ details: [{ ccy: "BTC", cashBal: "0.5", eqUsd: "30000" }] }] };
      return { data: [{ ccy: "ETH", bal: "25" }] };
    },
    (ccy, amount, eqUsd) => okxPushRowForSub(rows, seen, ccy, amount, "trading", { valueUsd: eqUsd }),
    (ccy, amount) => okxPushRowForSub(rows, seen, ccy, amount, "funding"),
  );
  assert.equal(count, 1);
  assert.deepEqual(calls, ["/api/v5/users/subaccount/list", "/api/v5/account/subaccount/balances:sub1", "/api/v5/asset/subaccount/balances:sub1"]);
  assert.equal(rows.find((r) => r[0] === "ETH" && r[2] === "funding")[1], 35);
  assert.equal(rows.find((r) => r[0] === "BTC" && r[2] === "trading")[1], 0.5);
});

test("okxMergeSubaccountBalances leaves main balances intact when the key cannot list sub-accounts", async () => {
  const rows = [], seen = {};
  okxPushRowForSub(rows, seen, "ETH", "10", "funding");
  const count = await okxMergeSubaccountBalances(async () => { throw new Error("OKX code 50030"); }, () => assert.fail(), () => assert.fail());
  assert.equal(count, 0);
  assert.equal(rows.length, 1);
});

const { okxCollectMainBalances } = require("./server.js");

test("okxCollectMainBalances throws when trading or funding cannot be read (no partial list)", async () => {
  for (const failing of ["/api/v5/account/balance", "/api/v5/asset/balances"]) {
    const pushed = [];
    await assert.rejects(
      okxCollectMainBalances(
        async (path) => {
          if (path === failing) throw new Error("OKX code 50011");
          return path === "/api/v5/account/balance"
            ? { data: [{ details: [{ ccy: "BTC", cashBal: "1" }] }] }
            : { data: [{ ccy: "ETH", bal: "2" }] };
        },
        (ccy) => pushed.push(["trading", ccy]),
        (ccy) => pushed.push(["funding", ccy]),
      ),
      /OKX collection incomplete .*unavailable/,
    );
  }
});

test("okxCollectMainBalances succeeds with empty but readable pockets", async () => {
  const pushed = [];
  await okxCollectMainBalances(
    async (path) => (path === "/api/v5/account/balance" ? { data: [{ details: [] }] } : { data: [{ ccy: "ETH", bal: "2" }] }),
    (ccy) => pushed.push(["trading", ccy]),
    (ccy) => pushed.push(["funding", ccy]),
  );
  assert.deepEqual(pushed, [["funding", "ETH"]]);
});

const { resolveEurPerUsd } = require("./server.js");

test("resolveEurPerUsd prefers Binance, falls back to Yahoo, and never invents a fixed rate", async () => {
  const yahoo = async () => 1.118;
  assert.deepEqual(await resolveEurPerUsd(async () => [{ symbol: "EURUSDT", price: "1.12" }], yahoo), { rate: 1.12, source: "binance" });
  assert.deepEqual(await resolveEurPerUsd(async () => { throw new Error("451"); }, yahoo), { rate: 1.118, source: "yahoo" });
  assert.deepEqual(await resolveEurPerUsd(async () => [{ symbol: "BTCUSDT", price: "60000" }], yahoo), { rate: 1.118, source: "yahoo" });
  assert.equal(await resolveEurPerUsd(async () => [], async () => null), null);
  assert.equal(await resolveEurPerUsd(async () => { throw new Error("down"); }, async () => { throw new Error("down"); }), null);
});

// --- Audit du 11/11/2026 : appels sortants bornes, limiteur avant lecture du corps ---------
const { relayFetch, fetchStockPricesEur } = require("./server.js");

test("every outbound call carries a deadline, and a caller signal still aborts it", async () => {
  const previousFetch = global.fetch;
  const seen = [];
  global.fetch = async (_url, options) => { seen.push(options); return { ok: true, status: 200, json: async () => ({}) }; };
  try {
    await relayFetch("https://example.invalid/a");
    await relayFetch("https://example.invalid/b", { method: "POST" });
    const controller = new AbortController();
    await relayFetch("https://example.invalid/c", { signal: controller.signal });
    assert.equal(seen.length, 3);
    for (const options of seen) assert.ok(options.signal instanceof AbortSignal, "no outbound call without a deadline");
    assert.equal(seen[1].method, "POST", "the caller options are kept");
    assert.equal(seen[2].signal.aborted, false);
    controller.abort();
    assert.equal(seen[2].signal.aborted, true, "the caller signal still aborts the call");
  } finally {
    global.fetch = previousFetch;
  }
});

test("no outbound call in the relay bypasses the bounded fetch", () => {
  const withoutWrapper = SERVER_SRC.replace(/function fetch\(url, options\) \{[\s\S]*?\n\}/, "");
  assert.notEqual(withoutWrapper, SERVER_SRC, "the bounded fetch wrapper exists");
  assert.equal(/global(This)?\.fetch\(/.test(withoutWrapper), false, "only the wrapper may reach the global fetch");
});

// A peer that never answers: the mock settles only when the signal it was given aborts.
function hangUntilAborted(signal) {
  return new Promise((_resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    // AbortSignal.timeout runs on an unref'd timer. Without a ref'd one the event loop would
    // drain and Node would cancel the test before the abort it is waiting for ever fires.
    const keepEventLoopAlive = setInterval(() => {}, 5);
    signal.addEventListener("abort", () => { clearInterval(keepEventLoopAlive); reject(signal.reason); }, { once: true });
  });
}

async function withFetchCap(ms, run) {
  const previous = process.env.RELAY_FETCH_TIMEOUT_MS;
  process.env.RELAY_FETCH_TIMEOUT_MS = String(ms);
  try {
    return await run();
  } finally {
    if (previous == null) delete process.env.RELAY_FETCH_TIMEOUT_MS;
    else process.env.RELAY_FETCH_TIMEOUT_MS = previous;
  }
}

test("the bounded fetch gives up on a peer that never sends its headers", async () => {
  const previousFetch = global.fetch;
  global.fetch = (_url, options) => hangUntilAborted(options.signal);
  try {
    const started = Date.now();
    await withFetchCap(40, () => assert.rejects(relayFetch("https://example.invalid/silent"), /Timeout|aborted/i));
    assert.ok(Date.now() - started < 2000, "the call ends at the cap, not after minutes");
  } finally {
    global.fetch = previousFetch;
  }
});

test("the bounded fetch also gives up while the body is being read", async () => {
  const previousFetch = global.fetch;
  global.fetch = async (_url, options) => ({ ok: true, status: 200, text: () => hangUntilAborted(options.signal) });
  try {
    const started = Date.now();
    await withFetchCap(40, async () => {
      const response = await relayFetch("https://example.invalid/slow-body");
      await assert.rejects(response.text(), /Timeout|aborted/i);
    });
    assert.ok(Date.now() - started < 2000);
  } finally {
    global.fetch = previousFetch;
  }
});

test("the cap still applies when the caller passes its own signal", async () => {
  const previousFetch = global.fetch;
  global.fetch = (_url, options) => hangUntilAborted(options.signal);
  try {
    const caller = new AbortController(); // never aborted: only the cap can end the call
    const started = Date.now();
    await withFetchCap(40, () => assert.rejects(relayFetch("https://example.invalid/silent", { signal: caller.signal }), /Timeout|aborted/i));
    assert.ok(Date.now() - started < 2000);
    assert.equal(caller.signal.aborted, false);
  } finally {
    global.fetch = previousFetch;
  }
});

function yahooQuote(price, currency) {
  return { ok: true, status: 200, json: async () => ({ chart: { result: [{ meta: { regularMarketPrice: price, currency: currency } }] } }) };
}

test("stock prices return at the request deadline and keep what was already priced", async () => {
  const previousFetch = global.fetch;
  global.fetch = async (url, options) => {
    const text = String(url);
    if (text.includes("/api/v3/ticker/price")) return { ok: true, status: 200, text: async () => JSON.stringify([{ symbol: "EURUSDT", price: "1.10" }]) };
    if (text.includes("/chart/AAPL")) return yahooQuote(220, "USD");
    return hangUntilAborted(options.signal); // every other quote never answers
  };
  try {
    const started = Date.now();
    const prices = await fetchStockPricesEur(["AAPL", "MSFT", "NVDA"], { timeoutMs: 200 });
    const elapsed = Date.now() - started;
    assert.deepEqual(Object.keys(prices), ["AAPL"], "the price obtained before the deadline is kept, nothing is invented for the rest");
    assert.equal(Math.round(prices.AAPL.priceEur), 200);
    assert.ok(elapsed < 2000, "one deadline for the whole request, not one wait per symbol (elapsed " + elapsed + " ms)");
  } finally {
    global.fetch = previousFetch;
  }
});

test("the request deadline also interrupts a currency conversion in flight", async () => {
  const previousFetch = global.fetch;
  global.fetch = async (url, options) => {
    const text = String(url);
    if (text.includes("/api/v3/ticker/price")) return { ok: true, status: 200, text: async () => JSON.stringify([{ symbol: "EURUSDT", price: "1.10" }]) };
    if (text.includes("EURCHF")) return hangUntilAborted(options.signal); // the conversion rate never answers
    return yahooQuote(100, "CHF");
  };
  try {
    const started = Date.now();
    const prices = await fetchStockPricesEur(["NESN"], { timeoutMs: 200 });
    assert.deepEqual(prices, {}, "no rate, no price: the amount is never converted with a made-up rate");
    assert.ok(Date.now() - started < 2000);
  } finally {
    global.fetch = previousFetch;
  }
});

test("the exchange-rate lookup that opens the request is bounded by the same deadline", async () => {
  const previousFetch = global.fetch;
  global.fetch = (_url, options) => hangUntilAborted(options.signal); // Binance and Yahoo both silent
  try {
    const started = Date.now();
    const prices = await fetchStockPricesEur(["AAPL"], { timeoutMs: 200 });
    assert.deepEqual(prices, {});
    assert.ok(Date.now() - started < 2000);
  } finally {
    global.fetch = previousFetch;
  }
});

test("callers who hold the token are counted apart from everybody else", async () => {
  const previous = { limit: process.env.RELAY_RATE_LIMIT, token: process.env.RELAY_TOKEN };
  process.env.RELAY_RATE_LIMIT = "100";
  process.env.RELAY_TOKEN = "relay-test-token";
  try {
    await withServer(async (baseUrl) => {
      const ask = async (token) => (await fetch(baseUrl + "/nothing-here", token ? { headers: { "x-relay-token": token } } : undefined)).status;
      while ((await ask()) !== 429);
      assert.equal(await ask("wrong"), 429, "a wrong token gives no separate count");
      assert.equal(await ask("relay-test-token"), 404);
      let last = 0;
      for (let i = 0; i < 100; i++) last = await ask("relay-test-token");
      assert.equal(last, 429, "a known caller has a cap too");
    });
  } finally {
    for (const [name, value] of [["RELAY_RATE_LIMIT", previous.limit], ["RELAY_TOKEN", previous.token]]) {
      if (value == null) delete process.env[name]; else process.env[name] = value;
    }
  }
});

test("Binance is left alone for the time it asks after a 429 or a 418", async () => {
  const previousFetch = global.fetch;
  let calls = 0, now = 1_000_000, answer = () => new Response("slow down", { status: 429, headers: { "retry-after": "30" } });
  global.fetch = async () => { calls++; return answer(); };
  try {
    await assert.rejects(binanceFetch("https://api.binance.com/x", {}, () => now), /429/);
    await assert.rejects(binanceFetch("https://api.binance.com/x", {}, () => now + 29_000), /429.*pause/i);
    assert.equal(calls, 1, "nothing is sent during the pause");
    answer = () => new Response("{}", { status: 200 });
    assert.equal((await binanceFetch("https://api.binance.com/x", {}, () => now + 31_000)).status, 200);
    answer = () => new Response("banned", { status: 418 });
    now += 100_000;
    await assert.rejects(binanceFetch("https://api.binance.com/x", {}, () => now), /418/);
    await assert.rejects(binanceFetch("https://api.binance.com/x", {}, () => now + 59_000), /pause/i);
    assert.equal(calls, 3);
    answer = () => new Response("{}", { status: 200 });
    await binanceFetch("https://api.binance.com/x", {}, () => now + 61_000);
  } finally {
    global.fetch = previousFetch;
  }
});

test("a throttled caller is refused before its body is parsed", async () => {
  const previousLimit = process.env.RELAY_RATE_LIMIT;
  process.env.RELAY_RATE_LIMIT = "1";
  try {
    await withServer(async (baseUrl) => {
      const statuses = [];
      for (let i = 0; i < 3; i++) {
        const response = await fetch(baseUrl + "/stock/quotes", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{not json" });
        statuses.push(response.status);
      }
      assert.equal(statuses[2], 429, "past the cap, a malformed body is never parsed (" + statuses.join(",") + ")");
    });
  } finally {
    if (previousLimit == null) delete process.env.RELAY_RATE_LIMIT;
    else process.env.RELAY_RATE_LIMIT = previousLimit;
  }
});

test("normalizeCoinbasePrivateKeyPem answers at once whatever the input", () => {
  const start = performance.now();
  normalizeCoinbasePrivateKeyPem("-----BEGIN A-----" + " ".repeat(1500) + "x");
  normalizeCoinbasePrivateKeyPem("-----BEGIN A-----" + " a".repeat(100000));
  const ms = performance.now() - start;
  assert.ok(ms < 200, `${Math.round(ms)} ms`);
});
