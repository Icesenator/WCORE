import test from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import cors from "@fastify/cors";
import { crc32, deflateSync } from "node:zlib";
import { buildLogoIndex, fetchLogoBytes, isAllowedLogoUrl, isCompletePng, parseLogoFile, registerLogoRoutes, type FetchLike, type LogoKind, type LogoRow } from "./logo.js";

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function chunk(type: string, data: Buffer, badCrc = false): Buffer {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE((crc32(body) ^ (badCrc ? 1 : 0)) >>> 0);
  return Buffer.concat([len, body, crc]);
}
function ihdr(w: number, h: number, interlace = false, patch?: (d: Buffer) => void): Buffer {
  const d = Buffer.alloc(13); d.writeUInt32BE(w, 0); d.writeUInt32BE(h, 4); d[8] = 8; d[9] = 6; d[12] = interlace ? 1 : 0;
  patch?.(d);
  return chunk("IHDR", d);
}
/** Vrai PNG RGBA 8 bits : donnees zlib de la bonne taille (h * (1 + w * 4)), sommes de controle exactes. */
function png(w = 64, h = 64, opts: { idat?: boolean; iend?: boolean; extra?: number; rawLen?: number; badCrc?: boolean; corrupt?: boolean; filter?: number; interlace?: boolean; patch?: (d: Buffer) => void; plte?: boolean } = {}): Buffer {
  const raw = Buffer.alloc(opts.rawLen ?? h * (1 + w * 4), 0);
  if (opts.filter !== undefined) raw[0] = opts.filter;
  let z = deflateSync(raw);
  if (opts.corrupt) { z = Buffer.from(z); z[z.length - 6] = z[z.length - 6]! ^ 0xff; }
  if (opts.extra) z = Buffer.concat([z, Buffer.alloc(opts.extra, 1)]);
  return Buffer.concat([SIG, ihdr(w, h, opts.interlace, opts.patch), ...(opts.plte ? [chunk("PLTE", Buffer.alloc(3))] : []), ...(opts.idat === false ? [] : [chunk("IDAT", z, opts.badCrc)]), ...(opts.iend === false ? [] : [chunk("IEND", Buffer.alloc(0))])]);
}
const PNG = png();
const CRYPTO_URL = "https://s2.coinmarketcap.com/static/img/coins/64x64/1.png";
const STOCK_URL = "https://companiesmarketcap.com/img/company-logos/64/AAPL.png";

function stream(body: Buffer, chunkSize = 1024) {
  let i = 0; let cancelled = false;
  return {
    getReader: () => ({
      read: async () => (i >= body.length ? { done: true } : { done: false, value: new Uint8Array(body.subarray(i, (i += chunkSize))) }),
      cancel: async () => { cancelled = true; },
    }),
    get cancelled() { return cancelled; },
  };
}
function okFetch(body: Buffer = PNG, type = "image/png"): FetchLike {
  return async () => ({ ok: true, status: 200, headers: { get: (n) => (n.toLowerCase() === "content-type" ? type : null) }, body: stream(body) });
}

test("parseLogoFile : .png obligatoire, symbole plausible, mis en majuscules", () => {
  assert.equal(parseLogoFile("btc.png"), "BTC");
  assert.equal(parseLogoFile("BRK.B.PNG"), "BRK.B");
  for (const bad of ["btc", "btc.jpg", ".png", "a/b.png", "..png", "x".repeat(20) + ".png", "a b.png", ":MC.png", undefined, 3]) assert.equal(parseLogoFile(bad), null, String(bad));
  assert.equal(parseLogoFile("epa:mc.png"), "EPA:MC");
});

test("buildLogoIndex (stock) : symbole PLACE:TICKER, fichier CMC avec suffixe et ticker nu en repli", () => {
  const u = (f: string) => `https://companiesmarketcap.com/img/company-logos/64/${f}.png`;
  const rows: LogoRow[] = [
    { rank: 5, symbol: "MC", logoUrl: u("MC") }, // homonyme americain : garde son symbole exact
    { rank: 9, symbol: "EPA:MC", logoUrl: u("MC.PA") },
    { rank: 7, symbol: "SWX:NESN", logoUrl: u("NESN.SW") },
    { rank: 8, symbol: "HKG:1398", logoUrl: u("1398.HK") },
  ];
  const idx = buildLogoIndex(rows, "stock");
  assert.equal(idx.get("SWX:NESN"), u("NESN.SW"));
  assert.equal(idx.get("NESN.SW"), u("NESN.SW"));
  assert.equal(idx.get("NESN"), u("NESN.SW"));
  assert.equal(idx.get("EPA:MC"), u("MC.PA"));
  assert.equal(idx.get("MC.PA"), u("MC.PA"));
  assert.equal(idx.get("MC"), u("MC"), "le ticker nu ne prend jamais la place d'un symbole exact");
  assert.equal(idx.get("1398.HK"), u("1398.HK"));
  // Collision : un symbole exact moins bien classe garde sa cle face a un alias de fichier mieux classe, dans les deux ordres.
  const collide = [
    { rank: 50, symbol: "MC", logoUrl: u("MC") },
    { rank: 1, symbol: "EPA:MC", logoUrl: u("MC.PA") },
    { rank: 2, symbol: "XYZ", logoUrl: u("MC") }, // alias de fichier « MC » mieux classe que le symbole exact MC
  ];
  for (const rowsOrder of [collide, [...collide].reverse()]) {
    const ci = buildLogoIndex(rowsOrder, "stock");
    assert.equal(ci.get("MC"), u("MC"));
    assert.equal(ci.get("MC.PA"), u("MC.PA"));
  }
  const collide2 = [
    { rank: 50, symbol: "MC", logoUrl: u("MC.US") },
    { rank: 1, symbol: "EPA:MC", logoUrl: u("MC") }, // fichier « MC » (alias) contre symbole exact MC
  ];
  for (const rowsOrder of [collide2, [...collide2].reverse()]) {
    assert.equal(buildLogoIndex(rowsOrder, "stock").get("MC"), u("MC.US"), "le symbole exact MC l'emporte sur l'alias de fichier MC d'un meilleur rang");
  }
  // crypto : aucun alias issu du fichier ni du ticker nu
  const c = buildLogoIndex([{ rank: 1, symbol: "AB:CD", logoUrl: CRYPTO_URL }], "crypto");
  assert.equal(c.get("AB:CD"), CRYPTO_URL);
  assert.equal(c.has("CD"), false);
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

test("isCompletePng : structure reelle, dimensions bornees, IDAT et IEND obligatoires", () => {
  assert.equal(isCompletePng(PNG), true);
  assert.equal(isCompletePng(png(512, 512)), true);
  assert.equal(isCompletePng(png(513, 64)), false);
  assert.equal(isCompletePng(png(64, 100000)), false);
  assert.equal(isCompletePng(png(0, 64)), false);
  assert.equal(isCompletePng(png(64, 64, { idat: false })), false);
  assert.equal(isCompletePng(png(64, 64, { iend: false })), false);
  assert.equal(isCompletePng(PNG.subarray(0, PNG.length - 5)), false);
  assert.equal(isCompletePng(Buffer.concat([PNG, Buffer.from("junk")])), false);
  assert.equal(isCompletePng(png(64, 64, { badCrc: true })), false, "somme de controle fausse");
  assert.equal(isCompletePng(png(64, 64, { corrupt: true })), false, "flux zlib corrompu");
  assert.equal(isCompletePng(png(64, 64, { rawLen: 100 })), false, "taille decompressee incoherente");
  assert.equal(isCompletePng(png(64, 64, { filter: 7 })), false, "type de filtre invalide");
  assert.equal(isCompletePng(png(64, 64, { filter: 4 })), true);
  assert.equal(isCompletePng(png(64, 64, { interlace: true, rawLen: 1 })), false, "entrelace refuse");
  assert.equal(isCompletePng(png(64, 64, { patch: (d) => { d[10] = 1; } })), false, "methode de compression inconnue");
  assert.equal(isCompletePng(png(64, 64, { patch: (d) => { d[8] = 1; }, rawLen: 64 * (1 + 8) })), false, "RGBA 1 bit interdit");
  const indexed = { patch: (d: Buffer) => { d[9] = 3; }, rawLen: 64 * (1 + 64) };
  assert.equal(isCompletePng(png(64, 64, indexed)), false, "image indexee sans palette");
  assert.equal(isCompletePng(png(64, 64, { ...indexed, plte: true })), true, "image indexee avec palette");
  // ancienne fixture : signature + IHDR rempli de zeros + corps bidon + IEND, sans IDAT
  assert.equal(isCompletePng(Buffer.concat([SIG, chunk("IHDR", Buffer.alloc(13)), Buffer.from("fake-body"), chunk("IEND", Buffer.alloc(0))])), false);
});

test("fetchLogoBytes : PNG seulement, taille plafonnee, aucun appel hors liste blanche", async () => {
  assert.ok(await fetchLogoBytes(CRYPTO_URL, "crypto", okFetch()));
  assert.equal(await fetchLogoBytes(CRYPTO_URL, "crypto", okFetch(PNG, "text/html")), null);
  assert.equal(await fetchLogoBytes(CRYPTO_URL, "crypto", okFetch(Buffer.from("<html>"))), null);
  assert.equal(await fetchLogoBytes(CRYPTO_URL, "crypto", okFetch(png(64, 64, { extra: 200 * 1024 }))), null);
  assert.equal(await fetchLogoBytes(CRYPTO_URL, "crypto", okFetch(png(64, 64, { iend: false }))), null);
  const endless = stream(Buffer.alloc(5 * 1024 * 1024));
  const big: FetchLike = async () => ({ ok: true, status: 200, headers: { get: (n) => (n.toLowerCase() === "content-type" ? "image/png" : null) }, body: endless });
  assert.equal(await fetchLogoBytes(CRYPTO_URL, "crypto", big), null);
  assert.equal(endless.cancelled, true, "le flux est annule au depassement du plafond");
  let called = false;
  const spy: FetchLike = async (...a) => { called = true; return okFetch()(...a); };
  assert.equal(await fetchLogoBytes("https://evil.example/x.png", "crypto", spy), null);
  assert.equal(called, false);
  const boom: FetchLike = async () => { throw new Error("redirect"); };
  assert.equal(await fetchLogoBytes(CRYPTO_URL, "crypto", boom), null);
});

async function build(fetchImpl: FetchLike, rows: Partial<Record<LogoKind, LogoRow[]>>, now?: () => number) {
  const app = Fastify();
  let loads = 0;
  const logos = registerLogoRoutes(app, { loadRows: async (k) => { loads++; return rows[k] ?? []; }, fetchImpl, autoWarm: false, now });
  await app.ready();
  return { app, logos, loads: () => loads };
}
const BTC: LogoRow[] = [{ rank: 1, symbol: "BTC", logoUrl: CRYPTO_URL }];

test("route : 200 PNG avec en-tetes de cache, CORP et ETag ; 304 sur If-None-Match (y compris faible ou liste)", async () => {
  let fetches = 0;
  const f: FetchLike = async (...a) => { fetches++; return okFetch()(...a); };
  const { app, logos } = await build(f, {});
  logos.feed("crypto", BTC);
  const r = await app.inject({ method: "GET", url: "/api/logo/crypto/btc.png" });
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers["content-type"], "image/png");
  assert.equal(r.headers["cache-control"], "public, max-age=86400");
  assert.equal(r.headers["cross-origin-resource-policy"], "cross-origin");
  assert.equal(r.headers["x-content-type-options"], "nosniff");
  assert.deepEqual(r.rawPayload, PNG);
  const etag = String(r.headers.etag);
  for (const inm of [etag, `W/${etag}`, `"zzz", ${etag}`]) {
    assert.equal((await app.inject({ method: "GET", url: "/api/logo/crypto/BTC.png", headers: { "if-none-match": inm } })).statusCode, 304, inm);
  }
  assert.equal(fetches, 1, "les appels suivants viennent du cache");
  await app.close();
});

test("route : requetes simultanees du meme logo = un seul telechargement", async () => {
  let fetches = 0;
  const f: FetchLike = async (...a) => { fetches++; await new Promise((r) => setTimeout(r, 20)); return okFetch()(...a); };
  const { app, logos } = await build(f, {});
  logos.feed("crypto", BTC);
  const rs = await Promise.all(Array.from({ length: 10 }, () => app.inject({ method: "GET", url: "/api/logo/crypto/BTC.png" })));
  assert.ok(rs.every((r) => r.statusCode === 200));
  assert.equal(fetches, 1);
  await app.close();
});

test("route : symbole inconnu, type inconnu ou nom invalide = 404 sans appel sortant ni reconstruction", async () => {
  let fetches = 0;
  const f: FetchLike = async (...a) => { fetches++; return okFetch()(...a); };
  const { app, logos, loads } = await build(f, {});
  logos.feed("stock", [{ rank: 1, symbol: "AAPL", logoUrl: STOCK_URL }]);
  for (const u of ["/api/logo/stock/ZZZZ.png", "/api/logo/etf/AAPL.png", "/api/logo/stock/AAPL", "/api/logo/stock/AAPL.jpg", "/api/logo/stock/%2e%2e.png"]) {
    assert.equal((await app.inject({ method: "GET", url: u })).statusCode, 404, u);
  }
  assert.equal(fetches, 0);
  assert.equal(loads(), 0, "un symbole inconnu ne reconstruit jamais le classement");
  assert.equal((await app.inject({ method: "GET", url: "/api/logo/stock/aapl.png" })).statusCode, 200);
  await app.close();
});

test("route : sans index = 503 Retry-After, et AUCUN chargement du classement declenche par une requete", async () => {
  const { app, loads } = await build(okFetch(), { crypto: BTC });
  for (const u of ["/api/logo/crypto/BTC.png", "/api/logo/crypto/ZZZ.png"]) {
    const r = await app.inject({ method: "GET", url: u });
    assert.equal(r.statusCode, 503, u);
    assert.equal(r.headers["retry-after"], "5");
  }
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(loads(), 0);
  await app.close();
});

test("route : l'index perime est servi sans chargement ; le prechauffage explicite l'alimente", async () => {
  let t = 1_000_000;
  const { app, logos, loads } = await build(okFetch(), { crypto: BTC }, () => t);
  await logos.warm("crypto");
  assert.equal(loads(), 1);
  assert.equal((await app.inject({ method: "GET", url: "/api/logo/crypto/BTC.png" })).statusCode, 200);
  t += 3_600_000;
  assert.equal((await app.inject({ method: "GET", url: "/api/logo/crypto/BTC.png" })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: "/api/logo/crypto/ZZZ.png" })).statusCode, 404);
  assert.equal(loads(), 1, "aucune requete ne recharge");
  await app.close();
});

test("prechauffage : un echec n'est pas retente avant 30 s ; un resultat tardif apres delai n'est jamais publie", async () => {
  let t = 1_000_000; let loads = 0; let slow = false; let release: (rows: LogoRow[]) => void = () => undefined;
  const app = Fastify();
  const logos = registerLogoRoutes(app, {
    loadRows: () => { loads++; return slow ? new Promise<LogoRow[]>((r) => { release = r; }) : Promise.reject(new Error("x")); },
    fetchImpl: okFetch(), autoWarm: false, now: () => t, warmTimeoutMs: 30,
  });
  await app.ready();
  await logos.warm("crypto");
  await logos.warm("crypto");
  assert.equal(loads, 1);
  t += 31_000; slow = true;
  await logos.warm("crypto"); // expire apres 30 ms
  assert.equal(loads, 2);
  release(BTC); // resultat tardif : ignore
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await app.inject({ method: "GET", url: "/api/logo/crypto/BTC.png" })).statusCode, 503);
  await app.close();
});
test("route : un classement vide ne remplace pas un index existant ; un index perime reste servi", async () => {
  let t = 1_000_000;
  const { app, logos } = await build(okFetch(), {}, () => t);
  logos.feed("crypto", BTC);
  logos.feed("crypto", []);
  assert.equal((await app.inject({ method: "GET", url: "/api/logo/crypto/BTC.png" })).statusCode, 200);
  t += 3_600_000;
  assert.equal((await app.inject({ method: "GET", url: "/api/logo/crypto/BTC.png" })).statusCode, 200);
  await app.close();
});

test("route : amont en echec = 502 sans cache, puis pas de nouvel appel pendant la fenetre d'echec", async () => {
  let fetches = 0;
  const f: FetchLike = async () => { fetches++; throw new Error("down"); };
  const { app, logos } = await build(f, {});
  logos.feed("crypto", BTC);
  const a = await app.inject({ method: "GET", url: "/api/logo/crypto/BTC.png" });
  const b = await app.inject({ method: "GET", url: "/api/logo/crypto/BTC.png" });
  assert.equal(a.statusCode, 502);
  assert.equal(b.statusCode, 502);
  assert.equal(a.headers["cache-control"], "no-store");
  assert.equal(fetches, 1);
  await app.close();
});

test("route : copie expiree servie (cache court) si l'amont tombe ; fenetre d'echec d'une minute", async () => {
  let t = 1_000_000; let down = false; let fetches = 0;
  const f: FetchLike = async (...a) => { fetches++; if (down) throw new Error("down"); return okFetch()(...a); };
  const { app, logos } = await build(f, {}, () => t);
  logos.feed("crypto", BTC);
  logos.feed("stock", [{ rank: 1, symbol: "AAPL", logoUrl: STOCK_URL }]);
  assert.equal((await app.inject({ method: "GET", url: "/api/logo/crypto/BTC.png" })).statusCode, 200);
  t += 8 * 24 * 3600_000; down = true;
  logos.feed("crypto", BTC); logos.feed("stock", [{ rank: 1, symbol: "AAPL", logoUrl: STOCK_URL }]);
  const stale = await app.inject({ method: "GET", url: "/api/logo/crypto/BTC.png" });
  assert.equal(stale.statusCode, 200);
  assert.deepEqual(stale.rawPayload, PNG);
  assert.equal(stale.headers["cache-control"], "public, max-age=300");
  const nm = await app.inject({ method: "GET", url: "/api/logo/crypto/BTC.png", headers: { "if-none-match": String(stale.headers.etag) } });
  assert.equal(nm.statusCode, 304);
  assert.equal(nm.headers["cache-control"], "public, max-age=300", "304 sur copie expiree : cache court aussi");
  assert.equal((await app.inject({ method: "GET", url: "/api/logo/crypto/BTC.png" })).statusCode, 200, "toujours servie pendant la fenetre d'echec");
  assert.equal((await app.inject({ method: "GET", url: "/api/logo/stock/AAPL.png" })).statusCode, 502, "sans copie : 502");
  const n = fetches;
  t += 30_000;
  assert.equal((await app.inject({ method: "GET", url: "/api/logo/stock/AAPL.png" })).statusCode, 502);
  assert.equal(fetches, n, "pas de nouvel appel avant une minute");
  t += 31_000; down = false;
  const back = await app.inject({ method: "GET", url: "/api/logo/stock/AAPL.png" });
  assert.equal(back.statusCode, 200, "retente apres une minute");
  const fresh = await app.inject({ method: "GET", url: "/api/logo/crypto/BTC.png" });
  assert.equal(fresh.headers["cache-control"], "public, max-age=86400", "copie rafraichie");
  await app.close();
});

test("route : un tour complet du classement ne fait telecharger chaque logo qu'une fois", async () => {
  let calls = 0;
  const f: FetchLike = async (...a) => { calls++; return okFetch()(...a); };
  const rows: LogoRow[] = Array.from({ length: 1_500 }, (_, i) => ({ rank: i + 1, symbol: `T${i + 1}`, logoUrl: `https://s2.coinmarketcap.com/static/img/coins/64x64/${i + 1}.png` }));
  const { app, logos } = await build(f, {});
  logos.feed("crypto", rows);
  for (let pass = 0; pass < 2; pass++) for (const r of rows) assert.equal((await app.inject({ method: "GET", url: `/api/logo/crypto/${r.symbol}.png` })).statusCode, 200);
  assert.equal(calls, 1_500);
  await app.close();
});

test("route : la memoire des logos est bornee par leur poids, les plus anciens partent d'abord", async () => {
  let calls = 0;
  const heavy = okFetch(Buffer.concat([PNG.subarray(0, PNG.length - 12), chunk("tEXt", Buffer.alloc(100 * 1024, 65)), chunk("IEND", Buffer.alloc(0))]));
  const f: FetchLike = async (...a) => { calls++; return heavy(...a); };
  const rows: LogoRow[] = Array.from({ length: 700 }, (_, i) => ({ rank: i + 1, symbol: `H${i + 1}`, logoUrl: `https://s2.coinmarketcap.com/static/img/coins/64x64/${i + 1}.png` }));
  const { app, logos } = await build(f, {});
  logos.feed("crypto", rows);
  for (const r of rows) assert.equal((await app.inject({ method: "GET", url: `/api/logo/crypto/${r.symbol}.png` })).statusCode, 200);
  await app.inject({ method: "GET", url: "/api/logo/crypto/H700.png" });
  assert.equal(calls, 700, "le plus recent est garde");
  await app.inject({ method: "GET", url: "/api/logo/crypto/H1.png" });
  assert.equal(calls, 701, "le plus ancien est sorti");
  await app.close();
});

test("route : rafraichir une copie expiree a 800 entrees n'evince aucun autre logo", async () => {
  let t = 1_000_000; let down = false;
  const f: FetchLike = async (...a) => { if (down) throw new Error("down"); return okFetch()(...a); };
  const rows: LogoRow[] = Array.from({ length: 800 }, (_, i) => ({ rank: i + 1, symbol: `S${i + 1}`, logoUrl: `https://s2.coinmarketcap.com/static/img/coins/64x64/${i + 1}.png` }));
  const { app, logos } = await build(f, {}, () => t);
  logos.feed("crypto", rows);
  for (let i = 2; i <= 800; i++) assert.equal((await app.inject({ method: "GET", url: `/api/logo/crypto/S${i}.png` })).statusCode, 200);
  t += 8 * 24 * 3600_000; logos.feed("crypto", rows);
  assert.equal((await app.inject({ method: "GET", url: "/api/logo/crypto/S1.png" })).statusCode, 200); // 800 entrees, S2 la plus ancienne
  assert.equal((await app.inject({ method: "GET", url: "/api/logo/crypto/S800.png" })).statusCode, 200); // copie expiree rafraichie
  down = true;
  assert.equal((await app.inject({ method: "GET", url: "/api/logo/crypto/S2.png" })).statusCode, 200, "S2 toujours en memoire, servie expiree");
  await app.close();
});

test("route : 6 telechargements simultanes au plus, les suivants attendent (file) au lieu d'echouer", async () => {
  let active = 0; let peak = 0; const releases: Array<() => void> = [];
  const f: FetchLike = () => new Promise((resolve) => {
    active++; peak = Math.max(peak, active);
    releases.push(() => { active--; okFetch()("", {} as never).then(resolve); });
  });
  const rows: LogoRow[] = Array.from({ length: 10 }, (_, i) => ({ rank: i + 1, symbol: `C${i}`, logoUrl: `https://s2.coinmarketcap.com/static/img/coins/64x64/${i + 1}.png` }));
  const { app, logos } = await build(f, {});
  logos.feed("crypto", rows);
  const pending = rows.map((r) => app.inject({ method: "GET", url: `/api/logo/crypto/${r.symbol}.png` }));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(peak, 6);
  while (releases.length) { releases.shift()!(); await new Promise((r) => setTimeout(r, 10)); }
  const res = await Promise.all(pending);
  assert.ok(res.every((r) => r.statusCode === 200), res.map((r) => r.statusCode).join(","));
  assert.ok(peak <= 6);
  await app.close();
});

test("route : une adresse hors liste blanche venant du classement n'est jamais appelee", async () => {
  let fetches = 0;
  const f: FetchLike = async (...a) => { fetches++; return okFetch()(...a); };
  const { app, logos } = await build(f, {});
  logos.feed("crypto", [{ rank: 1, symbol: "EVIL", logoUrl: "https://169.254.169.254/latest/meta-data.png" }, ...BTC]);
  assert.equal((await app.inject({ method: "GET", url: "/api/logo/crypto/EVIL.png" })).statusCode, 404, "filtree des l'indexation");
  assert.equal(fetches, 0);
  await app.close();
});

test("index : filtre de liste blanche a l'indexation, instantane reduit ignore, exception synchrone du chargeur contenue", async () => {
  const idx = buildLogoIndex([
    { rank: 1, symbol: "ABC", logoUrl: "https://evil.example/a.png" },
    { rank: 2, symbol: "ABC", logoUrl: CRYPTO_URL },
  ], "crypto");
  assert.equal(idx.get("ABC"), CRYPTO_URL, "l'adresse invalide ne masque pas l'homonyme valide");

  const { app, logos } = await build(okFetch(), {});
  const many: LogoRow[] = Array.from({ length: 10 }, (_, i) => ({ rank: i + 1, symbol: `S${i}`, logoUrl: `https://s2.coinmarketcap.com/static/img/coins/64x64/${i + 1}.png` }));
  logos.feed("crypto", many);
  logos.feed("crypto", many.slice(0, 2)); // reponse partielle : ignoree
  assert.equal((await app.inject({ method: "GET", url: "/api/logo/crypto/S9.png" })).statusCode, 200);
  await app.close();

  const app2 = Fastify();
  const l2 = registerLogoRoutes(app2, { loadRows: (() => { throw new Error("sync"); }) as never, fetchImpl: okFetch(), autoWarm: false });
  await app2.ready();
  await l2.warm("crypto"); // ne leve pas
  await app2.close();
});

test("index : des instantanes partiels repetes ne rajeunissent pas l'index, le prechauffage reprend", async () => {
  let t = 1_000_000; let loads = 0; let partial = true;
  const many: LogoRow[] = Array.from({ length: 10 }, (_, i) => ({ rank: i + 1, symbol: `S${i}`, logoUrl: `https://s2.coinmarketcap.com/static/img/coins/64x64/${i + 1}.png` }));
  const app = Fastify();
  const logos = registerLogoRoutes(app, { loadRows: async () => { loads++; return partial ? many.slice(0, 2) : many; }, fetchImpl: okFetch(), autoWarm: false, now: () => t });
  await app.ready();
  logos.feed("crypto", many);
  for (let i = 0; i < 3; i++) { t += 700_000; await logos.warm("crypto"); } // chaque passage : index perime, reponse partielle ignoree
  assert.equal(loads, 3, "l'index reste perime, chaque tour retente");
  partial = false; t += 31_000;
  await logos.warm("crypto");
  assert.equal(loads, 4);
  await app.close();
});

test("index : reduction par paliers refusee (comparaison au pic) ; la minuterie recharge un index reste perime", async () => {
  const mk = (n: number): LogoRow[] => Array.from({ length: n }, (_, i) => ({ rank: i + 1, symbol: `S${i}`, logoUrl: `https://s2.coinmarketcap.com/static/img/coins/64x64/${i + 1}.png` }));
  const a = await build(okFetch(), {});
  a.logos.feed("crypto", mk(40));
  for (const n of [30, 22, 16, 12, 8, 4, 2, 1]) a.logos.feed("crypto", mk(n)); // chaque palier > 50 % du precedent, mais < 50 % du pic
  // 30 et 22 passent (>= 50 % du pic de 40), les paliers suivants (16, 12, ...) sont refuses : l'index ne descend pas sous 20 entrees.
  assert.equal((await a.app.inject({ method: "GET", url: "/api/logo/crypto/S19.png" })).statusCode, 200, "l'index garde au moins la moitie du pic");
  await a.app.close();

  // Via la VRAIE minuterie : un instantane partiel ne rajeunit pas l'index, donc chaque tour recharge.
  let t = 1_000_000; let loads = 0;
  const app = Fastify();
  const logos = registerLogoRoutes(app, { loadRows: async () => { loads++; return mk(2); }, fetchImpl: okFetch(), now: () => t, warmTickMs: 10 });
  await app.ready();
  logos.feed("crypto", mk(40));
  t += 700_000; // index perime
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(loads >= 3, `la minuterie recharge tant que l'index est perime (loads=${loads})`);
  await app.close();
});

test("CORS : la route des logos est ouverte a toute origine (sans identifiants), les autres routes restent limitees", async () => {
  // Meme configuration que le serveur : plugin global limite a une liste d'origines, avec identifiants.
  const app = Fastify();
  await app.register(cors, { origin: ["https://allowed.example"], credentials: true });
  app.get("/api/other", async () => ({ ok: true }));
  const logos = registerLogoRoutes(app, { loadRows: async () => [], fetchImpl: okFetch(), autoWarm: false });
  await app.ready();
  logos.feed("crypto", BTC);
  for (const origin of ["https://allowed.example", "https://script.googleusercontent.example", "https://evil.example"]) {
    for (const url of ["/api/logo/crypto/BTC.png", "/api/logo/crypto/ZZZ.png", "/api/logo/etf/BTC.png"]) {
      const r = await app.inject({ method: "GET", url, headers: { origin } });
      assert.equal(r.headers["access-control-allow-origin"], "*", `${origin} ${url} (${r.statusCode})`);
      assert.equal(r.headers["access-control-allow-credentials"], undefined, `${origin} ${url} : pas d'identifiants`);
    }
  }
  // Une autre route garde la liste d'origines : origine autorisee refletee, origine inconnue sans en-tete.
  assert.equal((await app.inject({ method: "GET", url: "/api/other", headers: { origin: "https://allowed.example" } })).headers["access-control-allow-origin"], "https://allowed.example");
  assert.equal((await app.inject({ method: "GET", url: "/api/other", headers: { origin: "https://evil.example" } })).headers["access-control-allow-origin"], undefined);
  await app.close();
});

test("CORS : les reponses 200, 304, 502 et 503 de la route portent aussi * sans identifiants", async () => {
  const app = Fastify();
  await app.register(cors, { origin: ["https://allowed.example"], credentials: true });
  let down = false;
  const fetchImpl: FetchLike = async (...a) => { if (down) throw new Error("down"); return okFetch()(...a); };
  const logos = registerLogoRoutes(app, { loadRows: async () => [], fetchImpl, autoWarm: false });
  await app.ready();
  const origin = "https://script.googleusercontent.example";
  const check = (r: { statusCode: number; headers: Record<string, unknown> }, status: number) => {
    assert.equal(r.statusCode, status);
    assert.equal(r.headers["access-control-allow-origin"], "*", `statut ${status}`);
    assert.equal(r.headers["access-control-allow-credentials"], undefined, `statut ${status}`);
  };
  check(await app.inject({ method: "GET", url: "/api/logo/crypto/BTC.png", headers: { origin } }), 503); // pas encore d'index
  logos.feed("crypto", BTC);
  const ok = await app.inject({ method: "GET", url: "/api/logo/crypto/BTC.png", headers: { origin } });
  check(ok, 200);
  check(await app.inject({ method: "GET", url: "/api/logo/crypto/BTC.png", headers: { origin, "if-none-match": String(ok.headers.etag) } }), 304);
  check(await app.inject({ method: "GET", url: "/api/logo/crypto/BTC.png" }), 200); // sans en-tete Origin
  down = true;
  logos.feed("crypto", [{ rank: 1, symbol: "ETH", logoUrl: "https://s2.coinmarketcap.com/static/img/coins/64x64/1027.png" }, ...BTC]);
  check(await app.inject({ method: "GET", url: "/api/logo/crypto/ETH.png", headers: { origin } }), 502); // amont en panne
  await app.close();
});
