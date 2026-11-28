import test from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { buildLogoIndex, fetchLogoBytes, isAllowedLogoUrl, parseLogoFile, registerLogoRoutes, type FetchLike, type LogoRow } from "./logo.js";

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const IHDR = Buffer.concat([Buffer.from([0, 0, 0, 13]), Buffer.from("IHDR"), Buffer.alloc(13), Buffer.alloc(4)]);
const IEND = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
const PNG = Buffer.concat([SIG, IHDR, Buffer.from("fake-body"), IEND]);

function stream(body: Buffer, chunk = 1024) {
  let i = 0; let cancelled = false;
  return {
    getReader: () => ({
      read: async () => (i >= body.length ? { done: true } : { done: false, value: new Uint8Array(body.subarray(i, (i += chunk))) }),
      cancel: async () => { cancelled = true; },
    }),
    get cancelled() { return cancelled; },
  };
}
const CRYPTO_URL = "https://s2.coinmarketcap.com/static/img/coins/64x64/1.png";
const STOCK_URL = "https://companiesmarketcap.com/img/company-logos/64/AAPL.png";

function okFetch(body: Buffer = PNG, type = "image/png"): FetchLike {
  return async () => ({ ok: true, status: 200, headers: { get: (n) => (n.toLowerCase() === "content-type" ? type : null) }, body: stream(body) });
}

test("parseLogoFile : .png obligatoire, symbole plausible, mis en majuscules", () => {
  assert.equal(parseLogoFile("btc.png"), "BTC");
  assert.equal(parseLogoFile("BRK.B.PNG"), "BRK.B");
  for (const bad of ["btc", "btc.jpg", ".png", "a/b.png", "..png", "x".repeat(16) + ".png", "a b.png", undefined, 3]) assert.equal(parseLogoFile(bad), null, String(bad));
});

test("buildLogoIndex : le mieux classe l'emporte, lignes sans logo ignorees", () => {
  const rows: LogoRow[] = [
    { rank: 5, symbol: "ABC", logoUrl: "https://x/5" },
    { rank: 2, symbol: "abc", logoUrl: "https://x/2" },
    { rank: 1, symbol: "NOLOGO" },
    { rank: 3, symbol: "bad/sym", logoUrl: "https://x/3" },
  ];
  const idx = buildLogoIndex(rows);
  assert.equal(idx.get("ABC"), "https://x/2");
  assert.equal(idx.has("NOLOGO"), false);
  assert.equal(idx.size, 1);
});

test("isAllowedLogoUrl : liste blanche stricte par type", () => {
  assert.equal(isAllowedLogoUrl(CRYPTO_URL, "crypto"), true);
  assert.equal(isAllowedLogoUrl(STOCK_URL, "stock"), true);
  assert.equal(isAllowedLogoUrl(CRYPTO_URL, "stock"), false);
  for (const bad of [
    "http://s2.coinmarketcap.com/static/img/coins/64x64/1.png",
    "https://s2.coinmarketcap.com.evil.com/static/img/coins/64x64/1.png",
    "https://user@s2.coinmarketcap.com/static/img/coins/64x64/1.png",
    "https://s2.coinmarketcap.com:8443/static/img/coins/64x64/1.png",
    "https://s2.coinmarketcap.com/static/img/coins/64x64/1.png?x=1",
    "https://s2.coinmarketcap.com/static/img/coins/64x64/../../1.png",
    "https://127.0.0.1/static/img/coins/64x64/1.png",
    "not a url",
  ]) assert.equal(isAllowedLogoUrl(bad, "crypto"), false, bad);
});

test("fetchLogoBytes : PNG seulement, taille plafonnee, aucun appel hors liste blanche", async () => {
  assert.ok(await fetchLogoBytes(CRYPTO_URL, "crypto", okFetch()));
  assert.equal(await fetchLogoBytes(CRYPTO_URL, "crypto", okFetch(PNG, "text/html")), null);
  assert.equal(await fetchLogoBytes(CRYPTO_URL, "crypto", okFetch(Buffer.from("<html>"))), null);
  assert.equal(await fetchLogoBytes(CRYPTO_URL, "crypto", okFetch(Buffer.concat([SIG, IHDR, Buffer.alloc(200 * 1024), IEND]))), null);
  // PNG tronque (signature + IHDR mais pas de IEND) refuse.
  assert.equal(await fetchLogoBytes(CRYPTO_URL, "crypto", okFetch(Buffer.concat([SIG, IHDR, Buffer.from("partial-data-without-end")]))), null);
  // Sans Content-Length, la lecture s'arrete au plafond : le flux n'est pas lu en entier.
  const endless = stream(Buffer.alloc(5 * 1024 * 1024));
  const big: FetchLike = async () => ({ ok: true, status: 200, headers: { get: (n) => (n.toLowerCase() === "content-type" ? "image/png" : null) }, body: endless });
  assert.equal(await fetchLogoBytes(CRYPTO_URL, "crypto", big), null);
  assert.equal(endless.cancelled, true);
  let called = false;
  const spy: FetchLike = async (...a) => { called = true; return okFetch()(...a); };
  assert.equal(await fetchLogoBytes("https://evil.example/x.png", "crypto", spy), null);
  assert.equal(called, false);
  const boom: FetchLike = async () => { throw new Error("redirect"); };
  assert.equal(await fetchLogoBytes(CRYPTO_URL, "crypto", boom), null);
});

async function build(fetchImpl: FetchLike, rows: Record<string, LogoRow[]>) {
  const app = Fastify();
  let loads = 0;
  registerLogoRoutes(app, { loadRows: async (k) => { loads++; return rows[k] ?? []; }, fetchImpl });
  await app.ready();
  return { app, loads: () => loads };
}

test("route : 200 PNG avec en-tetes de cache, CORP et ETag ; 304 sur If-None-Match", async () => {
  let fetches = 0;
  const f: FetchLike = async (...a) => { fetches++; return okFetch()(...a); };
  const { app } = await build(f, { crypto: [{ rank: 1, symbol: "BTC", logoUrl: CRYPTO_URL }] });
  const r = await app.inject({ method: "GET", url: "/api/logo/crypto/btc.png" });
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers["content-type"], "image/png");
  assert.match(String(r.headers["cache-control"]), /max-age=86400/);
  assert.equal(r.headers["cross-origin-resource-policy"], "cross-origin");
  assert.equal(r.headers["x-content-type-options"], "nosniff");
  assert.deepEqual(r.rawPayload, PNG);
  const r2 = await app.inject({ method: "GET", url: "/api/logo/crypto/BTC.png", headers: { "if-none-match": String(r.headers.etag) } });
  assert.equal(r2.statusCode, 304);
  assert.equal(fetches, 1, "le second appel vient du cache");
  await app.close();
});

test("route : symbole inconnu, type inconnu ou nom invalide = 404 sans appel sortant", async () => {
  let fetches = 0;
  const f: FetchLike = async (...a) => { fetches++; return okFetch()(...a); };
  const { app } = await build(f, { stock: [{ rank: 1, symbol: "AAPL", logoUrl: STOCK_URL }] });
  for (const u of ["/api/logo/stock/ZZZZ.png", "/api/logo/etf/AAPL.png", "/api/logo/stock/AAPL", "/api/logo/stock/AAPL.jpg", "/api/logo/stock/%2e%2e.png"]) {
    const r = await app.inject({ method: "GET", url: u });
    assert.equal(r.statusCode, 404, u);
  }
  assert.equal(fetches, 0);
  assert.equal((await app.inject({ method: "GET", url: "/api/logo/stock/aapl.png" })).statusCode, 200);
  await app.close();
});

test("route : amont en echec = 502 sans cache, puis pas de nouvel appel pendant la fenetre d'echec", async () => {
  let fetches = 0;
  const f: FetchLike = async () => { fetches++; throw new Error("down"); };
  const { app } = await build(f, { crypto: [{ rank: 1, symbol: "BTC", logoUrl: CRYPTO_URL }] });
  const a = await app.inject({ method: "GET", url: "/api/logo/crypto/BTC.png" });
  const b = await app.inject({ method: "GET", url: "/api/logo/crypto/BTC.png" });
  assert.equal(a.statusCode, 502);
  assert.equal(b.statusCode, 502);
  assert.equal(a.headers["cache-control"], "no-store");
  assert.equal(fetches, 1);
  await app.close();
});

test("route : classement indisponible = 503", async () => {
  const app = Fastify();
  registerLogoRoutes(app, { loadRows: async () => { throw new Error("x"); }, fetchImpl: okFetch() });
  await app.ready();
  assert.equal((await app.inject({ method: "GET", url: "/api/logo/crypto/BTC.png" })).statusCode, 503);
  await app.close();
});

test("route : une adresse hors liste blanche venant du classement n'est jamais appelee", async () => {
  let fetches = 0;
  const f: FetchLike = async (...a) => { fetches++; return okFetch()(...a); };
  const { app } = await build(f, { crypto: [{ rank: 1, symbol: "EVIL", logoUrl: "https://169.254.169.254/latest/meta-data.png" }] });
  assert.equal((await app.inject({ method: "GET", url: "/api/logo/crypto/EVIL.png" })).statusCode, 502);
  assert.equal(fetches, 0);
  await app.close();
});

test("route : au plus 6 telechargements simultanes, le suivant recoit 503 Retry-After", async () => {
  const releases: Array<() => void> = [];
  const f: FetchLike = () => new Promise((resolve) => { releases.push(() => okFetch()("", {} as never).then(resolve)); });
  const rows: LogoRow[] = Array.from({ length: 8 }, (_, i) => ({ rank: i + 1, symbol: `C${i}`, logoUrl: `https://s2.coinmarketcap.com/static/img/coins/64x64/${i + 1}.png` }));
  const { app } = await build(f, { crypto: rows });
  const pending = rows.slice(0, 6).map((r) => app.inject({ method: "GET", url: `/api/logo/crypto/${r.symbol}.png` }));
  await new Promise((r) => setTimeout(r, 50));
  const busy = await app.inject({ method: "GET", url: "/api/logo/crypto/C7.png" });
  assert.equal(busy.statusCode, 503);
  assert.equal(busy.headers["retry-after"], "2");
  releases.forEach((r) => r());
  assert.ok((await Promise.all(pending)).every((r) => r.statusCode === 200));
  await app.close();
});

test("route : apres un echec du classement, pas de reconstruction avant 30 s", async () => {
  let loads = 0; let t = 1_000_000;
  const app = Fastify();
  registerLogoRoutes(app, { loadRows: async () => { loads++; throw new Error("x"); }, fetchImpl: okFetch(), now: () => t });
  await app.ready();
  await app.inject({ method: "GET", url: "/api/logo/crypto/BTC.png" });
  await app.inject({ method: "GET", url: "/api/logo/crypto/ETH.png" });
  assert.equal(loads, 1);
  t += 31_000;
  await app.inject({ method: "GET", url: "/api/logo/crypto/BTC.png" });
  assert.equal(loads, 2);
  await app.close();
});
