// Audit du 11/11, W3 (ROADMAP P2-REL-COINBASE-PRICE-CONCURRENCY) : les prix Coinbase partaient
// tous en meme temps, une requete par symbole. Ils sont maintenant plafonnes.
const test = require("node:test");
const assert = require("node:assert/strict");
const relay = require("../server");

function fakeCoinbase() {
  const seen = { calls: 0, inFlight: 0, peak: 0 };
  const fetch = async (url) => {
    seen.calls++;
    seen.inFlight++;
    seen.peak = Math.max(seen.peak, seen.inFlight);
    await new Promise((r) => setTimeout(r, 5));
    seen.inFlight--;
    const body = String(url).includes("exchange-rates") ? { data: { rates: { USD: "1.1" } } } : { data: { amount: "2", currency: "USD" } };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  return { seen, fetch };
}

async function withFetch(fake, fn) {
  const real = global.fetch;
  global.fetch = fake;
  try { return await fn(); } finally { global.fetch = real; }
}

test("the cap stays small", () => {
  assert.ok(relay.COINBASE_PRICE_CONCURRENCY >= 1 && relay.COINBASE_PRICE_CONCURRENCY <= 8);
});

const SYMBOLS = Array.from({ length: 12 }, (_, i) => "TOK" + i);

test("USD prices: every symbol priced, never more than the cap in flight", async () => {
  const { seen, fetch } = fakeCoinbase();
  const prices = await withFetch(fetch, () => relay.fetchCoinbasePricesUsd([...SYMBOLS, "USDT"]));
  assert.equal(seen.calls, SYMBOLS.length, "stablecoins are not requested");
  assert.equal(Object.keys(prices).length, SYMBOLS.length + 1);
  assert.ok(seen.peak > 1 && seen.peak <= relay.COINBASE_PRICE_CONCURRENCY, "peak " + seen.peak);
});

test("EUR prices: same cap after the exchange-rate request", async () => {
  const { seen, fetch } = fakeCoinbase();
  const prices = await withFetch(fetch, () => relay.fetchCoinbasePricesEur(SYMBOLS));
  assert.equal(Object.keys(prices).length, SYMBOLS.length);
  assert.ok(seen.peak > 1 && seen.peak <= relay.COINBASE_PRICE_CONCURRENCY, "peak " + seen.peak);
});

test("an empty list asks for no price", async () => {
  const { seen, fetch } = fakeCoinbase();
  assert.deepEqual(await withFetch(fetch, () => relay.fetchCoinbasePricesUsd([])), {});
  assert.equal(seen.calls, 0);
});

test("a symbol Coinbase refuses is left without a price, the others keep theirs", async () => {
  const { fetch } = fakeCoinbase();
  const partial = async (url) => String(url).includes("TOK1-")
    ? { ok: false, status: 404, text: async () => "{}" }
    : fetch(url);
  const prices = await withFetch(partial, () => relay.fetchCoinbasePricesUsd(["TOK0", "TOK1", "TOK2", "USDC"]));
  assert.deepEqual(prices, { TOK0: 2, TOK2: 2, USDC: 1 });
});

test("a network error rejects the whole read, without hanging", async () => {
  const down = async () => { throw new Error("network down"); };
  await assert.rejects(withFetch(down, () => relay.fetchCoinbasePricesUsd(SYMBOLS)), /network down/);
});
