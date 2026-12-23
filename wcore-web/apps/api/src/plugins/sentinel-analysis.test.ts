import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { MemoryCacheStore } from "@wcore/core";
import { createHash } from "node:crypto";
import { VERIFIED_LIFECYCLE_REGISTRY } from "@wcore/shared";
import Fastify from "fastify";
import {
  analyzeChange, analyzeSnippet, diffLines, extractDates, normalizeSnapshot, sanitizeExcerpt, publicOfficialChanges,
  expiryMs, SNAPSHOT_MAX, type AnalyzedProposal,
} from "./sentinel-analysis.js";
import { runSentinelCheck, sentinelPlugin, SENTINEL_KEYS, type Proposal } from "./sentinel.js";

const NOW = Date.parse("2026-12-01T10:00:00Z");
const DAY = 86_400_000;
const page = (...lines: string[]) => `<html><body>${lines.map((l) => `<p>${l}</p>`).join("")}</body></html>`;
const change = (before: string[], after: string[]) => analyzeChange(normalizeSnapshot(page(...before)), normalizeSnapshot(page(...after)), NOW);

describe("dates", () => {
  test("formats ISO, anglais, francais, jour/mois", () => {
    assert.deepEqual(extractDates("Deadline 2026-12-15, 15 December 2026, December 15, 2026, 15/12/2026, 15 décembre 2026"), ["2026-12-15"]);
    assert.deepEqual(extractDates("31/02/2026 et 2026-13-40"), []);
  });
});

describe("classement", () => {
  test("mot fort => VIGILANCE, extrait des lignes ajoutees", () => {
    const a = change(["Home", "Docs"], ["Home", "Docs", "The network will shut down on 15 January 2027. Withdraw your funds."]);
    assert.equal(a.level, "VIGILANCE");
    assert.equal(a.detail, "DIFF");
    assert.ok(a.dates.includes("2027-01-15"));
    assert.match(a.excerpts[0]!, /shut down/i);
  });
  test("francais : fermeture => VIGILANCE", () => {
    assert.equal(change(["a b c"], ["a b c", "Annonce : fermeture du réseau prévue."]).level, "VIGILANCE");
  });
  test("mot faible + date future dans la meme ligne => VIGILANCE ; sans date => INFO", () => {
    assert.equal(change(["x y z"], ["x y z", "Migration deadline: 20 December 2026"]).level, "VIGILANCE");
    assert.equal(change(["x y z"], ["x y z", "New bridge UI available"]).level, "INFO");
  });
  test("mot faible + date du jour (celle de l'article) => INFO ; date a venir => VIGILANCE", () => {
    assert.equal(analyzeSnippet("Dec 1, 2026 Acme has migrated its live chain to the OP Stack", NOW).level, "INFO");
    assert.equal(analyzeSnippet("Nov 30, 2026 Acme has migrated its live chain to the OP Stack", NOW).level, "INFO");
    assert.equal(analyzeSnippet("Published on December 1, 2026: Acme has migrated its live chain", NOW).level, "INFO");
    assert.equal(analyzeSnippet("Migrate before Dec 2, 2026", NOW).level, "VIGILANCE");
    // Echeance du jour meme, introduite comme telle.
    for (const t of ["Migrate before December 1, 2026", "The claim closes on 1 December 2026", "Migrer avant le 1er décembre 2026", "Withdraw before 5:00 PM GMT on December 1, 2026"]) {
      assert.equal(analyzeSnippet(t, NOW).level, "VIGILANCE", t);
    }
  });
  test("mot faible + date passee ancienne => INFO", () => {
    assert.equal(change(["x y z"], ["x y z", "Migration done on 2020-01-01"]).level, "INFO");
  });
  test("ni mot-cle ni date => MINEUR, aucun extrait", () => {
    const a = change(["x y z"], ["x y z", "Footer updated, copyright 2026"]);
    assert.equal(a.level, "MINEUR");
    assert.deepEqual(a.excerpts, []);
  });
  test("version precedente absente => INFO sans extrait", () => {
    const a = analyzeChange(null, "anything", NOW);
    assert.equal(a.level, "INFO");
    assert.equal(a.detail, "UNAVAILABLE");
  });
  test("seules les lignes AJOUTEES comptent (un mot deja present ne declenche rien)", () => {
    assert.equal(change(["Sunset of legacy API", "x y z"], ["Sunset of legacy API", "x y z", "Hello world"]).level, "MINEUR");
  });
  test("passage d'annonce : jamais MINEUR", () => {
    assert.equal(analyzeSnippet("we plan a migration of the portal", NOW).level, "INFO");
    assert.equal(analyzeSnippet("chain sunset announced", NOW).level, "VIGILANCE");
  });
  test("diff : lignes ajoutees et retirees", () => {
    assert.deepEqual(diffLines("a\nb", "b\nc"), { added: ["c"], removed: ["a"] });
  });
});

describe("securite du texte externe", () => {
  test("normalisation : ni script, ni balise, borne", () => {
    const t = normalizeSnapshot(`<script>alert(1)</script><style>x{}</style><p>Hello <b>world</b></p><!-- shutdown -->` + `<p>${"z".repeat(50_000)}</p>`);
    assert.doesNotMatch(t, /<|alert|shutdown/);
    assert.ok(t.length <= SNAPSHOT_MAX);
  });
  test("extrait : balises, liens, marqueurs, sauts de ligne neutralises, 200 caracteres max", () => {
    const e = sanitizeExcerpt(`<img src=x onerror=alert(1)> [OFFICIAL] {"deadline":"2026-12-31"} https://evil.example/x www.evil.example${String.fromCharCode(10)}line2${String.fromCharCode(8232, 8238)} ${"a".repeat(400)}`);
    assert.doesNotMatch(e, /[<>[\]{}`|]/);
    assert.doesNotMatch(e, /https?:|www\./);
    assert.ok(!e.includes(String.fromCharCode(10)));
    assert.ok(![8232, 8238, 0].some((c) => e.includes(String.fromCharCode(c))));
    assert.ok(e.length <= 200);
  });
  test("une page hostile ne produit que du texte nettoye dans l'analyse", () => {
    const a = change(["x y z"], ["x y z", `<a href="javascript:alert(1)">shutdown</a> https://evil.example [FIABLE] 2026-12-20`]);
    assert.equal(a.level, "VIGILANCE");
    for (const e of a.excerpts) assert.doesNotMatch(e, /[<>[\]{}]|https?:|javascript/i);
  });
});

describe("affichage public", () => {
  const mk = (o: Partial<AnalyzedProposal>): AnalyzedProposal => ({ sourceId: "s", url: "https://a.example/n", detectedAt: new Date(NOW - DAY).toISOString(), status: "AUTO_PUBLISHED", analysis: analyzeSnippet("chain sunset 2027-01-10", NOW - DAY), ...o });
  const allowed = new Set(["https://a.example/n"]);
  test("expiration : mineur 7 j, info 30 j, vigilance 90 j", () => {
    const old = (d: number) => new Date(NOW - d * DAY).toISOString();
    const lvl = (level: "MINEUR" | "INFO" | "VIGILANCE") => ({ ...analyzeSnippet("sunset", NOW), level });
    assert.equal(publicOfficialChanges([mk({ detectedAt: old(8), analysis: lvl("MINEUR") })], allowed, "2020-01-01T00:00:00Z", NOW).length, 0);
    assert.equal(publicOfficialChanges([mk({ detectedAt: old(6), analysis: lvl("MINEUR") })], allowed, "2020-01-01T00:00:00Z", NOW).length, 1);
    assert.equal(publicOfficialChanges([mk({ detectedAt: old(31), analysis: lvl("INFO") })], allowed, "2020-01-01T00:00:00Z", NOW).length, 0);
    assert.equal(publicOfficialChanges([mk({ detectedAt: old(89), analysis: lvl("VIGILANCE") })], allowed, "2020-01-01T00:00:00Z", NOW).length, 1);
    assert.equal(publicOfficialChanges([mk({ detectedAt: old(91), analysis: lvl("VIGILANCE") })], allowed, "2020-01-01T00:00:00Z", NOW).length, 0);
    assert.equal(expiryMs("VIGILANCE"), 90 * DAY);
  });
  test("vigilance couverte par une fiche validee posterieure => retiree", () => {
    assert.equal(publicOfficialChanges([mk({})], allowed, new Date(NOW).toISOString(), NOW).length, 0);
    assert.equal(publicOfficialChanges([mk({})], allowed, new Date(NOW - 5 * DAY).toISOString(), NOW).length, 1);
  });
  test("URL inconnue, non https, proposition rejetee ou en attente => jamais servie", () => {
    assert.equal(publicOfficialChanges([mk({ url: "https://evil.example" })], allowed, "2020-01-01T00:00:00Z", NOW).length, 0);
    assert.equal(publicOfficialChanges([mk({ url: "http://a.example/n" })], new Set(["http://a.example/n"]), "2020-01-01T00:00:00Z", NOW).length, 0);
    assert.equal(publicOfficialChanges([mk({ status: "REJECTED" })], allowed, "2020-01-01T00:00:00Z", NOW).length, 0);
    assert.equal(publicOfficialChanges([mk({ status: "PENDING_ADMIN_REVIEW" })], allowed, "2020-01-01T00:00:00Z", NOW).length, 0);
  });
  test("tri : vigilance d'abord ; mineur sans extrait", () => {
    const minor = mk({ sourceId: "autre", analysis: { ...analyzeSnippet("sunset", NOW), level: "MINEUR" }, detectedAt: new Date(NOW - 1000).toISOString() });
    const out = publicOfficialChanges([minor, mk({})], allowed, "2020-01-01T00:00:00Z", NOW);
    assert.equal(out[0]!.level, "VIGILANCE");
    assert.deepEqual(out[1]!.excerpts, []);
  });
});

describe("collecteur : traitement automatique de bout en bout", () => {
  const URL_ = "https://migrate.abs.xyz/";
  const fetchFrom = (text: string) => async () => ({ status: 200, text });
  test("changement => proposition AUTO_PUBLISHED analysee, snapshot conserve, aucun compteur d'attente, bandeau public", async () => {
    // Apres la derniere verification de la fiche Abstract (20/12/2026) : un changement plus ancien n'est plus affiche.
    const NOW = Date.parse("2026-12-21T00:00:00Z");
    const store = new MemoryCacheStore();
    const run = (text: string, at: number) => runSentinelCheck({ store, fetchText: async (u) => (u === URL_ ? { status: 200, text } : { status: 404, text: "" }), now: () => at, watchSources: [] });
    await run(page("Welcome", "Docs"), NOW);
    await run(page("Welcome", "Docs", "The network will be shut down on 15 January 2027."), NOW + 6 * 3600_000);
    const props = (await store.get<Proposal[]>(SENTINEL_KEYS.proposals)) || [];
    assert.equal(props.length, 1);
    assert.equal(props[0]!.status, "AUTO_PUBLISHED");
    assert.equal(props[0]!.analysis?.level, "VIGILANCE");
    assert.equal(props.filter((p) => p.status === "PENDING_ADMIN_REVIEW").length, 0);
    const snapEntry = await store.get<{ text: string }>(SENTINEL_KEYS.snap("abstract:abs-migrate"));
    assert.match(snapEntry?.text ?? "", /shut down/);

    const app = Fastify();
    await app.register(sentinelPlugin, { store, fetchText: fetchFrom(""), isAdmin: () => false, userId: () => null, exposuresFor: async () => [], now: () => NOW + 7 * 3600_000, watchSources: [] });
    const chains = ((await app.inject({ method: "GET", url: "/api/sentinel/chains" })).json() as { chains: { chainKey: string; officialChanges: { level: string; url: string; excerpts: string[] }[] }[] }).chains;
    const abs = chains.find((c) => c.chainKey === "abstract")!;
    assert.equal(abs.officialChanges[0]!.level, "VIGILANCE");
    assert.equal(abs.officialChanges[0]!.url, URL_);
    assert.match(abs.officialChanges[0]!.excerpts[0]!, /shut down/);
    const health = (await app.inject({ method: "GET", url: "/api/sentinel/health" })).json() as { announcementsPending: number; vigilanceOpen: number };
    assert.equal(health.announcementsPending, 0);
    assert.equal(health.vigilanceOpen, 1);
  });
  test("annonces deja publiees : relues avec le vocabulaire du jour, a leur date de detection", async () => {
    const store = new MemoryCacheStore();
    const releases = "https://a.example/releases.atom", blog = "https://a.example/blog";
    const mk = (id: string, url: string, snippet: string, o: Partial<Proposal> = {}): Proposal => ({
      id, chainKey: "acme", sourceId: "watch", url, previousSha256: null, newSha256: id, detectedAt: new Date(NOW - 2 * DAY).toISOString(),
      status: "AUTO_PUBLISHED", kind: "ANNOUNCEMENT_KEYWORD", snippet, analysis: { ...analyzeSnippet("sunset", NOW), level: "VIGILANCE" }, ...o,
    });
    await store.set(SENTINEL_KEYS.proposals, [
      mk("acme:watch:programme", releases, "TSS: drain TSS on graceful shutdown by @x"),
      mk("acme:watch:reseau", releases, "The network will shut down on August 15."),
      mk("acme:watch:nom", releases, "We are shutting down Acme on May 1, 2027."),
      mk("acme:watch:more:1", releases, "(+3 autres passages nouveaux, par ex.) graceful shutdown"),
      mk("acme:watch:rejete", releases, "graceful shutdown", { status: "REJECTED", decidedAt: new Date(NOW - DAY).toISOString() }),
      mk("acme:watch:article", blog, "Nov 29, 2026 Acme has migrated its live chain"),
    ]);
    const watchSources = [{ chainKey: "acme", url: releases, publisher: "Acme", strict: true }, { chainKey: "acme", url: blog, publisher: "Acme" }];
    await runSentinelCheck({ store, fetchText: async () => ({ status: 404, text: "" }), now: () => NOW, watchSources });
    const after = new Map(((await store.get<Proposal[]>(SENTINEL_KEYS.proposals)) || []).map((p) => [p.id, p]));
    assert.deepEqual([...after.keys()].sort(), ["acme:watch:article", "acme:watch:more:1", "acme:watch:nom", "acme:watch:rejete", "acme:watch:reseau"]);
    assert.equal(after.get("acme:watch:reseau")!.analysis!.level, "VIGILANCE");
    assert.equal(after.get("acme:watch:article")!.analysis!.level, "INFO");
    assert.equal(after.get("acme:watch:rejete")!.status, "REJECTED");
  });

  test("anciennes propositions en attente reprises automatiquement", async () => {
    const store = new MemoryCacheStore();
    const old: Proposal = { id: "abstract:watch:1", chainKey: "abstract", sourceId: "watch", url: "https://a.example/n", previousSha256: null, newSha256: "1", detectedAt: new Date(NOW - 2 * DAY).toISOString(), status: "PENDING_ADMIN_REVIEW", kind: "ANNOUNCEMENT_KEYWORD", snippet: "legacy network sunset announced" };
    await store.set(SENTINEL_KEYS.proposals, [old]);
    await runSentinelCheck({ store, fetchText: async () => ({ status: 404, text: "" }), now: () => NOW, watchSources: [] });
    const props = (await store.get<Proposal[]>(SENTINEL_KEYS.proposals)) || [];
    assert.equal(props[0]!.status, "AUTO_PUBLISHED");
    assert.equal(props[0]!.analysis?.level, "VIGILANCE");
  });
});

describe("garanties de la revue (perte de signal, ecriture, verrou, retention)", () => {
  const URL_ = "https://migrate.abs.xyz/";
  const mkFetch = (body: () => string) => async (u: string) => (u === URL_ ? { status: 200, text: body() } : { status: 404, text: "" });
  test("annonce fragmentee entre blocs => VIGILANCE (pas MINEUR)", () => {
    const a = change(["x y z"], ["x y z", "The network will be", "shut", "down soon"]);
    assert.notEqual(a.level, "MINEUR");
    const b = change(["x y z"], ["x y z", "Le réseau sera", "fermé", "bientôt"]);
    assert.equal(b.level, "VIGILANCE");
  });
  test("francais : arret, cloture, fin du support, mise hors service", () => {
    for (const l of ["Arrêt du réseau annoncé", "Clôture du réseau", "Fin du support le mois prochain", "Mise hors service prévue"]) assert.equal(change(["x y z"], ["x y z", l]).level, "VIGILANCE", l);
  });
  test("beaucoup de lignes ajoutees : la fermeture en fin de liste est vue", () => {
    const many = Array.from({ length: 900 }, (_, i) => `ligne ${i} bla`);
    assert.equal(change(["x y z"], ["x y z", ...many, "The chain will sunset"]).level, "VIGILANCE");
  });
  test("page plus longue que la zone analysee : jamais MINEUR", () => {
    const big = Array.from({ length: 4000 }, (_, i) => `ligne numero ${i}`);
    const a = analyzeChange(normalizeSnapshot(page(...big)), normalizeSnapshot(page(...big.slice(0, 3999), "autre ligne finale")), NOW);
    assert.notEqual(a.level, "MINEUR");
  });
  test("extraits publics marques non verifies", () => {
    const p: AnalyzedProposal = { sourceId: "s", url: "https://a.example/n", detectedAt: new Date(NOW - DAY).toISOString(), status: "AUTO_PUBLISHED", analysis: analyzeSnippet("sunset", NOW) };
    assert.equal(publicOfficialChanges([p], new Set(["https://a.example/n"]), "2020-01-01T00:00:00Z", NOW)[0]!.verified, false);
  });
  test("dernier texte conserve (empreinte non ecrite) : sert de base, la fermeture apparue entre-temps garde son extrait", async () => {
    const store = new MemoryCacheStore();
    let body = page("Welcome", "Docs");
    const run = (at: number) => runSentinelCheck({ store, fetchText: mkFetch(() => body), now: () => at, watchSources: [] });
    await run(NOW);
    const key = SENTINEL_KEYS.snap("abstract:abs-migrate");
    const snap = await store.get<{ sha: string; text: string }>(key);
    assert.ok(snap && /^[0-9a-f]{64}$/.test(snap.sha));
    await store.set(key, { sha: "0".repeat(64), text: "autre version" });
    body = page("Welcome", "Docs", "We will shut down");
    await run(NOW + 6 * 3600_000);
    const props = (await store.get<Proposal[]>(SENTINEL_KEYS.proposals)) || [];
    assert.equal(props[0]!.analysis?.detail, "DIFF");
    assert.equal(props[0]!.analysis?.level, "VIGILANCE");
    assert.match(props[0]!.analysis?.excerpts[0] ?? "", /shut down/);
  });
  test("ecriture : proposition ecrite AVANT l'empreinte ; une panne sur l'empreinte ne perd pas le changement", async () => {
    const store = new MemoryCacheStore();
    let body = page("Welcome", "Docs");
    const run = (at: number) => runSentinelCheck({ store, fetchText: mkFetch(() => body), now: () => at, watchSources: [] });
    await run(NOW);
    body = page("Welcome", "Docs", "The chain will sunset");
    const realSet = store.set.bind(store);
    store.set = (async (k: string, v: unknown, ttl?: number) => { if (k === SENTINEL_KEYS.sources) throw new Error("panne"); return realSet(k, v, ttl); }) as typeof store.set;
    await run(NOW + 6 * 3600_000);
    store.set = realSet;
    const after = (await store.get<Proposal[]>(SENTINEL_KEYS.proposals)) || [];
    assert.equal(after.length, 1);
    await run(NOW + 12 * 3600_000);
    const final = (await store.get<Proposal[]>(SENTINEL_KEYS.proposals)) || [];
    assert.equal(final.length, 1, "pas de doublon a la redetection");
    assert.equal(final[0]!.analysis?.level, "VIGILANCE");
  });
  test("verrou : une passe qui a perdu son verrou n'ecrit rien et ne supprime pas celui de son successeur", async () => {
    const store = new MemoryCacheStore();
    // Comme un vrai stockage (Redis/PostgreSQL) : chaque lecture rend une copie, jamais la reference interne.
    const rawGet = store.get.bind(store);
    store.get = (async (k: string) => { const v = await rawGet(k); return v === undefined ? v : structuredClone(v); }) as typeof store.get;
    let body = page("Welcome", "Docs");
    await runSentinelCheck({ store, fetchText: mkFetch(() => body), now: () => NOW, watchSources: [] });
    body = page("Welcome", "Docs", "The chain will sunset");
    const before = JSON.stringify((await store.get(SENTINEL_KEYS.proposals)) ?? []);
    let hijacked = false;
    const fetchText = async (u: string) => { if (!hijacked) { hijacked = true; await store.set(SENTINEL_KEYS.lock, "successeur", 600_000); } return mkFetch(() => body)(u); };
    await runSentinelCheck({ store, fetchText, now: () => NOW + 6 * 3600_000, watchSources: [] });
    assert.equal(await store.get(SENTINEL_KEYS.lock), "successeur");
    assert.equal(JSON.stringify((await store.get(SENTINEL_KEYS.proposals)) ?? []), before);
  });
  test("retention : source retiree => etat et texte supprimes ; decisions anciennes purgees", async () => {
    const store = new MemoryCacheStore();
    await store.set(SENTINEL_KEYS.sources, { "ancienne:src": { url: "https://x.example", sha256: "a", checkedAt: "2026-01-01T00:00:00Z", status: "OK" } });
    await store.set(SENTINEL_KEYS.snap("ancienne:src"), { sha: "a", text: "t" });
    const old = (id: string, status: Proposal["status"], d: number): Proposal => ({ id, chainKey: "abstract", sourceId: "s", url: "https://x.example", previousSha256: null, newSha256: id, detectedAt: new Date(NOW - d * DAY).toISOString(), decidedAt: new Date(NOW - d * DAY).toISOString(), status });
    await store.set(SENTINEL_KEYS.proposals, [old("r1", "REJECTED", 400), old("r2", "REJECTED", 10)]);
    await runSentinelCheck({ store, fetchText: async () => ({ status: 404, text: "" }), now: () => NOW, watchSources: [] });
    assert.ok(!(await store.get(SENTINEL_KEYS.snap("ancienne:src"))));
    assert.ok(!((await store.get<Record<string, unknown>>(SENTINEL_KEYS.sources)) || {})["ancienne:src"]);
    assert.deepEqual(((await store.get<Proposal[]>(SENTINEL_KEYS.proposals)) || []).map((p) => p.id), ["r2"]);
  });
  test("compteur de sante aligne sur l'affichage : vigilance hors fiche non comptee", async () => {
    const store = new MemoryCacheStore();
    const v: Proposal = { id: "x", chainKey: "abstract", sourceId: "s", url: "https://inconnue.example/", previousSha256: null, newSha256: "x", detectedAt: new Date(NOW - DAY).toISOString(), status: "AUTO_PUBLISHED", analysis: analyzeSnippet("sunset", NOW) };
    await store.set(SENTINEL_KEYS.proposals, [v]);
    const app = Fastify();
    await app.register(sentinelPlugin, { store, fetchText: async () => ({ status: 404, text: "" }), isAdmin: () => false, userId: () => null, exposuresFor: async () => [], now: () => NOW, watchSources: [] });
    assert.equal(((await app.inject({ method: "GET", url: "/api/sentinel/health" })).json() as { vigilanceOpen: number }).vigilanceOpen, 0);
  });
});

describe("second tour de revue : store de production, contexte, hors registre", () => {
  test("store de production : le verrou se lit et se libere dans Redis, jamais dans PostgreSQL", async () => {
    const { createSentinelStore } = await import("./sentinel-store.js");
    const redis = new Map<string, unknown>();
    const lock = {
      add: async (k: string, v: unknown) => (redis.has(k) ? false : (redis.set(k, v), true)),
      get: async (k: string) => redis.get(k),
      delete: async (k: string) => { redis.delete(k); },
      compareAndDelete: async (k: string, e: unknown) => (redis.get(k) === e ? (redis.delete(k), true) : false),
    };
    const sqlRows = new Map<string, unknown>();
    const sql = {
      $queryRawUnsafe: async (_q: string, key: string) => (sqlRows.has(key) ? [{ value: sqlRows.get(key) }] : []),
      $executeRawUnsafe: async (_q: string, key: string, value: string) => { sqlRows.set(key, JSON.parse(value)); return 1; },
    };
    const store = createSentinelStore(sql as never, lock as never);
    // Un verrou lu dans PostgreSQL ne serait jamais trouve : la passe se croirait toujours depossedee.
    await runSentinelCheck({ store, fetchText: async () => ({ status: 404, text: "" }), now: () => NOW, watchSources: [] });
    assert.equal(redis.size, 0, "verrou libere par son proprietaire");
    assert.ok(sqlRows.has(SENTINEL_KEYS.proposals), "ecritures effectuees (le verrou n'a pas ete juge perdu)");
    redis.set(SENTINEL_KEYS.lock, "autre");
    assert.equal(await (store as unknown as { compareAndDelete: (k: string, e: unknown) => Promise<boolean> }).compareAndDelete(SENTINEL_KEYS.lock, "pas-moi"), false);
    assert.equal(redis.get(SENTINEL_KEYS.lock), "autre");
  });
  test("negation retiree dans un bloc, mention de fermeture dans un bloc inchange => au moins INFO, extrait de la mention", () => {
    const a = change(["There are no plans to", "The network will shut down.", "x y z"], ["There are plans to", "The network will shut down.", "x y z"]);
    assert.notEqual(a.level, "MINEUR");
    assert.match(a.excerpts[0] ?? "", /shut down/);
    const b = change(["Intro", "x y z"], ["Intro changed", "x y z"]);
    assert.equal(b.level, "MINEUR");
  });
  test("chaine surveillee hors registre : annonce servie dans extraOfficialChanges et comptee", async () => {
    const store = new MemoryCacheStore();
    const p: Proposal = { id: "horsreg:watch:1", chainKey: "horsreg", sourceId: "watch", url: "https://news.example/", previousSha256: null, newSha256: "1", detectedAt: new Date(NOW - DAY).toISOString(), status: "AUTO_PUBLISHED", analysis: analyzeSnippet("chain sunset announced", NOW - DAY) };
    await store.set(SENTINEL_KEYS.proposals, [p]);
    const app = Fastify();
    await app.register(sentinelPlugin, { store, fetchText: async () => ({ status: 404, text: "" }), isAdmin: () => false, userId: () => null, exposuresFor: async () => [], now: () => NOW, watchSources: [{ chainKey: "horsreg", url: "https://news.example/", publisher: "Hors Registre" }] });
    const body = (await app.inject({ method: "GET", url: "/api/sentinel/chains" })).json() as { extraOfficialChanges: { chainKey: string; name: string; officialChanges: { level: string }[] }[] };
    assert.equal(body.extraOfficialChanges[0]!.name, "Hors Registre");
    assert.equal(body.extraOfficialChanges[0]!.officialChanges[0]!.level, "VIGILANCE");
    assert.equal(((await app.inject({ method: "GET", url: "/api/sentinel/health" })).json() as { vigilanceOpen: number }).vigilanceOpen, 1);
  });
  test("purge d'un texte orphelin en echec : l'etat est conserve pour retenter", async () => {
    const store = new MemoryCacheStore();
    await store.set(SENTINEL_KEYS.sources, { "ancienne:src": { url: "https://x.example", sha256: "a", checkedAt: "2026-01-01T00:00:00Z", status: "OK" } });
    const realDelete = store.delete.bind(store);
    store.delete = (async (k: string) => { if (k === SENTINEL_KEYS.snap("ancienne:src")) throw new Error("panne"); return realDelete(k); }) as typeof store.delete;
    await runSentinelCheck({ store, fetchText: async () => ({ status: 404, text: "" }), now: () => NOW, watchSources: [] });
    assert.ok(((await store.get<Record<string, unknown>>(SENTINEL_KEYS.sources)) || {})["ancienne:src"]);
  });
});

describe("troisieme tour : mots repartis, premiere lecture", () => {
  test("negation retiree, mention de fermeture repartie sur deux blocs inchanges => au moins INFO", () => {
    const a = change(["We will not", "shut", "down", "x y z"], ["We will", "shut", "down", "x y z"]);
    assert.notEqual(a.level, "MINEUR");
  });
  test("premiere lecture : texte ecrit apres l'index (jamais de texte pour une source absente de l'index)", async () => {
    const store = new MemoryCacheStore();
    const order: string[] = [];
    const realSet = store.set.bind(store);
    store.set = (async (k: string, v: unknown, ttl?: number) => { order.push(k); return realSet(k, v, ttl); }) as typeof store.set;
    await runSentinelCheck({ store, fetchText: async (u) => (u === "https://migrate.abs.xyz/" ? { status: 200, text: page("a b c") } : { status: 404, text: "" }), now: () => NOW, watchSources: [] });
    const iSrc = order.indexOf(SENTINEL_KEYS.sources);
    const iSnap = order.indexOf(SENTINEL_KEYS.snap("abstract:abs-migrate"));
    assert.ok(iSrc >= 0 && iSnap > iSrc);
  });
});

describe("doublons et entrees sans detail", () => {
  const allowed = new Set(["https://a.example/n"]);
  const mkp = (o: Partial<AnalyzedProposal>): AnalyzedProposal => ({ sourceId: "s", url: "https://a.example/n", detectedAt: new Date(NOW - DAY).toISOString(), status: "AUTO_PUBLISHED", analysis: { ...analyzeSnippet("migration notes", NOW), level: "INFO" }, ...o });
  test("une seule entree par source et niveau, la plus recente", () => {
    const out = publicOfficialChanges([mkp({}), mkp({ detectedAt: new Date(NOW - 2 * DAY).toISOString() }), mkp({ detectedAt: new Date(NOW - 3 * DAY).toISOString() })], allowed, "2020-01-01T00:00:00Z", NOW);
    assert.equal(out.length, 1);
    assert.equal(out[0]!.detectedAt, new Date(NOW - DAY).toISOString());
  });
  test("version precedente non conservee : non servie", () => {
    assert.equal(publicOfficialChanges([mkp({ analysis: analyzeChange(null, "x", NOW) })], allowed, "2020-01-01T00:00:00Z", NOW).length, 0);
  });
  test("une vigilance de la source masque ses entrees de niveau inferieur", () => {
    const v = mkp({ analysis: analyzeSnippet("chain sunset", NOW) });
    const out = publicOfficialChanges([mkp({}), v], allowed, "2020-01-01T00:00:00Z", NOW);
    assert.deepEqual(out.map((c) => c.level), ["VIGILANCE"]);
  });
});

describe("revue de la correction", () => {
  const allowed = new Set(["https://a.example/n"]);
  const vig = (text: string, days: number): AnalyzedProposal => ({ sourceId: "s", url: "https://a.example/n", detectedAt: new Date(NOW - days * DAY).toISOString(), status: "AUTO_PUBLISHED", analysis: analyzeSnippet(text, NOW) });
  test("deux vigilances distinctes de la meme source restent toutes deux visibles", () => {
    const out = publicOfficialChanges([vig("bridge shutdown on Monday", 2), vig("withdrawals sunset on Friday", 1), vig("withdrawals sunset on Friday", 3)], allowed, "2020-01-01T00:00:00Z", NOW);
    assert.equal(out.length, 2);
  });
  test("texte de premiere lecture non ecrit : la ligne de base est refaite, la fermeture suivante garde son extrait", async () => {
    const store = new MemoryCacheStore();
    const URL_ = "https://migrate.abs.xyz/";
    let body = page("Welcome", "Docs");
    const run = (at: number) => runSentinelCheck({ store, fetchText: async (u) => (u === URL_ ? { status: 200, text: body } : { status: 404, text: "" }), now: () => at, watchSources: [] });
    const realSet = store.set.bind(store);
    store.set = (async (k: string, v: unknown, ttl?: number) => { if (k.startsWith("sentinel:v1:snap:")) throw new Error("panne"); return realSet(k, v, ttl); }) as typeof store.set;
    await run(NOW);
    store.set = realSet;
    await run(NOW + 6 * 3600_000);
    body = page("Welcome", "Docs", "The chain will sunset");
    await run(NOW + 12 * 3600_000);
    const props = (await store.get<Proposal[]>(SENTINEL_KEYS.proposals)) || [];
    assert.equal(props.length, 1);
    assert.equal(props[0]!.analysis?.level, "VIGILANCE");
    assert.match(props[0]!.analysis?.excerpts[0] ?? "", /sunset/);
  });
});

describe("reclamation : visible quand la fiche ne dit pas la recuperation ouverte", () => {
  const opened = "Remaining assets can be claimed through the official claim portal.";
  const diff = (line: string, claims: boolean) => analyzeChange(normalizeSnapshot(page("Mainnet is closed", "Docs")), normalizeSnapshot(page("Mainnet is closed", "Docs", line)), NOW, claims);
  test("un passage nouveau qui parle de reclamation vaut une vigilance, et seulement dans ce cas", () => {
    assert.equal(diff(opened, true).level, "VIGILANCE");
    assert.match(diff(opened, true).excerpts[0]!, /claim portal/);
    assert.equal(diff(opened, false).level, "INFO", "fiche deja a AVAILABLE : simple information");
    for (const t of ["Redeem your tokens on Ethereum", "Refunds are being processed", "You can recover your assets on Ethereum", "Les remboursements sont ouverts"]) assert.equal(diff(t, true).level, "VIGILANCE", t);
    for (const t of ["Step-up, recovery and login history", "New explorer theme"]) assert.notEqual(diff(t, true).level, "VIGILANCE", t);
  });
  test("reclamation coupee entre deux blocs de la page : vue aussi", () => {
    const next = normalizeSnapshot(page("Mainnet is closed", "Docs", "You can recover", "your assets on Ethereum"));
    assert.equal(analyzeChange(normalizeSnapshot(page("Mainnet is closed", "Docs")), next, NOW, true).level, "VIGILANCE");
    assert.notEqual(analyzeChange(normalizeSnapshot(page("Mainnet is closed", "Docs")), next, NOW, false).level, "VIGILANCE");
  });
  test("mots-cles : liste fermee, jamais du texte de la page", () => {
    assert.deepEqual(diff("You can recover all of your precious assets here", true).keywords, ["recover"]);
  });
  test("collecte : c'est la fiche qui decide", async () => {
    const pick = (open: boolean) => VERIFIED_LIFECYCLE_REGISTRY.flatMap((r) => ((r.recoveryAfterShutdown === "AVAILABLE") === open
      ? Object.values(r.sources).filter((s) => s.official && !s.url.startsWith("https://x.com/")).map((s) => ({ chain: r.chainKey, url: s.url })) : []))[0]!;
    const notOpen = pick(false), open = pick(true);
    let lines = ["Closed", "Docs"];
    const store = new MemoryCacheStore();
    const run = (n: number) => runSentinelCheck({ store, fetchText: async (u) => (u === notOpen.url || u === open.url ? { status: 200, text: page(...lines) } : { status: 404, text: "" }), now: () => n, watchSources: [] });
    await run(NOW);
    lines = [...lines, "Claims are now open"];
    await run(NOW + 6 * 3600_000);
    assert.deepEqual(((await store.get<Proposal[]>(SENTINEL_KEYS.proposals)) || []).map((p) => `${p.chainKey} ${p.analysis!.level}`).sort(), [`${notOpen.chain} VIGILANCE`, `${open.chain} INFO`].sort());
    // Fiche repassee ACTIVE par l'administration : « claim » (recompenses, airdrop) n'y annonce plus une recuperation de fonds.
    await store.set(SENTINEL_KEYS.registry, { version: 2, updatedAt: new Date(NOW).toISOString(), records: [{ ...structuredClone(VERIFIED_LIFECYCLE_REGISTRY.find((r) => r.chainKey === notOpen.chain)!), status: "ACTIVE" }] });
    lines = [...lines, "Claim your rewards"];
    await run(NOW + 12 * 3600_000);
    assert.equal(((await store.get<Proposal[]>(SENTINEL_KEYS.proposals)) || []).filter((p) => p.chainKey === notOpen.chain).at(-1)!.analysis!.level, "INFO");
  });
});

describe("une page n'est signalee que si son texte change", () => {
  const URL_ = "https://migrate.abs.xyz/";
  const KEY = "abstract:abs-migrate";
  const POST = "https://x.com/AbstractChain/status/2132610390798590071";
  const H = 3600_000;
  type Src = { url: string; sha256: string | null; status: string; error?: string; httpStatus?: number; checkedAt: string };
  const setup = () => {
    const store = new MemoryCacheStore();
    const pages: Record<string, { status: number; text: string }> = {};
    const calls: string[] = [];
    const fetchText = async (u: string) => { calls.push(u); return pages[u] ?? { status: 404, text: "" }; };
    const run = (at: number) => runSentinelCheck({ store, fetchText, now: () => at, watchSources: [] });
    const source = async (key = KEY) => ((await store.get<Record<string, Src>>(SENTINEL_KEYS.sources)) || {})[key]!;
    const proposals = async () => (await store.get<Proposal[]>(SENTINEL_KEYS.proposals)) || [];
    return { store, pages, calls, run, source, proposals };
  };
  const shell = `<html><head><title>Abstract Hub</title><script src="/app.js"></script></head><body><div id="root"></div></body></html>`;

  test("seul le code change (jeton, version) : aucune proposition, source inchangee", async () => {
    const { pages, run, source, proposals } = setup();
    for (const [i, build] of ["a1", "b2", "c3"].entries()) {
      pages[URL_] = { status: 200, text: `<html data-build="${build}"><body><script>v="${build}"</script><p>Welcome</p><p>Docs</p></body></html>` };
      await run(NOW + i * 6 * H);
    }
    assert.deepEqual(await proposals(), []);
    assert.equal((await source()).status, "OK");
  });
  test("empreinte d'avant (sur le code) : meme texte, aucun changement a la premiere passe ; le suivant est vu", async () => {
    const { store, pages, run, source, proposals } = setup();
    const before = page("Welcome", "Docs");
    const raw = createHash("sha256").update(before).digest("hex");
    await store.set(SENTINEL_KEYS.sources, { [KEY]: { url: URL_, sha256: raw, checkedAt: new Date(NOW).toISOString(), status: "OK" } });
    await store.set(SENTINEL_KEYS.snap(KEY), { sha: raw, text: normalizeSnapshot(before) });
    pages[URL_] = { status: 200, text: before.replace("<body>", "<body data-v='2'>") };
    await run(NOW + 6 * H);
    assert.deepEqual(await proposals(), []);
    assert.notEqual((await source()).sha256, raw);
    pages[URL_] = { status: 200, text: page("Welcome", "Docs", "The chain will sunset") };
    await run(NOW + 12 * H);
    assert.deepEqual((await proposals()).map((p) => p.analysis!.level), ["VIGILANCE"]);
  });
  test("empreinte d'avant et page plus longue que la zone conservee : pas de faux changement, le suivant est vu, meme apres une panne", async () => {
    const { store, pages, run, proposals } = setup();
    const long = Array.from({ length: 3000 }, (_, i) => `paragraphe numero ${i}`);
    const before = page(...long);
    const raw = createHash("sha256").update(before).digest("hex");
    await store.set(SENTINEL_KEYS.sources, { [KEY]: { url: URL_, sha256: raw, checkedAt: new Date(NOW).toISOString(), status: "OK" } });
    await store.set(SENTINEL_KEYS.snap(KEY), { sha: raw, text: normalizeSnapshot(before) });
    pages[URL_] = { status: 200, text: before.replace("<body>", "<body data-v='2'>") };
    await run(NOW + 6 * H);
    assert.deepEqual(await proposals(), []);
    pages[URL_] = { status: 503, text: "" };
    await run(NOW + 12 * H);
    pages[URL_] = { status: 200, text: page(...long.slice(0, -1), "derniere ligne nouvelle") };
    await run(NOW + 18 * H);
    assert.deepEqual((await proposals()).map((p) => p.analysis!.level), ["INFO"]);
  });
  test("texte precedent perdu : un vrai changement reste signale, sans extrait ; empreinte d'avant : rien a comparer", async () => {
    const { store, pages, run, proposals } = setup();
    await store.set(SENTINEL_KEYS.sources, { [KEY]: { url: URL_, sha256: "a".repeat(64), checkedAt: new Date(NOW).toISOString(), status: "OK" } });
    pages[URL_] = { status: 200, text: page("Welcome", "Docs") };
    await run(NOW);
    assert.deepEqual(await proposals(), []);
    await store.delete(SENTINEL_KEYS.snap(KEY));
    pages[URL_] = { status: 200, text: page("Welcome", "Docs", "The chain will sunset") };
    await run(NOW + 6 * H);
    await run(NOW + 12 * H);
    assert.deepEqual((await proposals()).map((p) => [p.analysis!.level, p.analysis!.detail]), [["INFO", "UNAVAILABLE"]]);
  });
  test("page longue : un changement au-dela de la zone conservee reste signale", async () => {
    const { pages, run, proposals } = setup();
    const long = Array.from({ length: 3000 }, (_, i) => `paragraphe numero ${i}`);
    pages[URL_] = { status: 200, text: page(...long) };
    await run(NOW);
    pages[URL_] = { status: 200, text: page(...long.slice(0, -1), "derniere ligne nouvelle") };
    await run(NOW + 6 * H);
    assert.deepEqual((await proposals()).map((p) => p.analysis!.level), ["INFO"]);
  });
  test("page dessinee par JavaScript : echec NO_TEXT, et la fermeture apparue entre-temps garde son extrait", async () => {
    const { pages, run, source, proposals } = setup();
    pages[URL_] = { status: 200, text: page("Welcome", "Docs") };
    await run(NOW);
    pages[URL_] = { status: 200, text: shell };
    const r = await run(NOW + 6 * H);
    assert.deepEqual([(await source()).status, (await source()).error], ["CHECK_FAILED", "NO_TEXT"]);
    assert.equal(r.health!.sourcesFailed, r.health!.sourcesChecked);
    assert.deepEqual(await proposals(), []);
    pages[URL_] = { status: 200, text: page("Welcome", "Docs", "The chain will sunset") };
    await run(NOW + 12 * H);
    assert.match((await proposals())[0]!.analysis!.excerpts[0]!, /sunset/);
  });
  test("texte conserve qui n'etait que cette coquille : la premiere vraie lecture fait la base", async () => {
    const { store, pages, run, proposals } = setup();
    await store.set(SENTINEL_KEYS.sources, { [KEY]: { url: URL_, sha256: "a".repeat(64), checkedAt: new Date(NOW).toISOString(), status: "OK" } });
    await store.set(SENTINEL_KEYS.snap(KEY), { sha: "a".repeat(64), text: normalizeSnapshot(shell) });
    pages[URL_] = { status: 200, text: shell };
    await run(NOW + 6 * H);
    pages[URL_] = { status: 200, text: page("Welcome", "Docs", "Legacy network sunset") };
    await run(NOW + 12 * H);
    assert.deepEqual(await proposals(), []);
  });
  test("adresse corrigee dans la fiche : deux pages differentes ne se comparent pas", async () => {
    const { store, pages, run, source, proposals } = setup();
    await store.set(SENTINEL_KEYS.sources, { [KEY]: { url: "https://ancienne.example/", sha256: "a".repeat(64), checkedAt: new Date(NOW).toISOString(), status: "OK" } });
    await store.set(SENTINEL_KEYS.snap(KEY), { sha: "a".repeat(64), text: "Ancienne page" });
    pages[URL_] = { status: 503, text: "" };
    await run(NOW + 6 * H);
    pages[URL_] = { status: 200, text: page("Welcome", "Docs", "Legacy network sunset") };
    await run(NOW + 12 * H);
    assert.deepEqual(await proposals(), []);
    assert.equal((await source()).url, URL_);
  });
  test("publication X : presence verifiee par l'API oEmbed publique, jamais comparee ; supprimee = echec", async () => {
    const { pages, calls, run, source, proposals } = setup();
    const embed = `https://publish.x.com/oembed?omit_script=1&url=${encodeURIComponent(POST)}`;
    const json = (text: string) => ({ status: 200, text: JSON.stringify({ url: POST, html: `<blockquote><p>${text}</p></blockquote>` }) });
    pages[embed] = json("Chain sunset");
    await run(NOW);
    assert.equal((await source("abstract:abs-x-limited")).status, "OK");
    pages[embed] = json("Chain sunset, final shutdown");
    await run(NOW + 6 * H);
    assert.deepEqual(await proposals(), []);
    assert.ok(!calls.some((u) => u.startsWith("https://x.com/")), "la page X elle-meme ne rend plus de texte");
    pages[embed] = { status: 200, text: `<html>Something went wrong: ${POST}</html>` };
    await run(NOW + 12 * H);
    assert.deepEqual([(await source("abstract:abs-x-limited")).status, (await source("abstract:abs-x-limited")).error], ["CHECK_FAILED", "NO_TEXT"]);
    pages[embed] = { status: 404, text: "" };
    await run(NOW + 18 * H);
    assert.deepEqual([(await source("abstract:abs-x-limited")).status, (await source("abstract:abs-x-limited")).httpStatus], ["CHECK_FAILED", 404]);
  });
  test("propositions deja enregistrees qui ne montrent rien : retirees ; les vraies restent", async () => {
    const { store, run, proposals } = setup();
    const mk = (id: string, analysis: Proposal["analysis"], o: Partial<Proposal> = {}): Proposal => ({ id, chainKey: "abstract", sourceId: "abs-migrate", url: URL_, previousSha256: "a", newSha256: id, detectedAt: new Date(NOW - DAY).toISOString(), status: "AUTO_PUBLISHED", kind: "SOURCE_CHANGED", analysis, ...o });
    const a = (prev: string[], next: string[]) => analyzeChange(normalizeSnapshot(page(...prev)), normalizeSnapshot(page(...next)), NOW);
    await store.set(SENTINEL_KEYS.proposals, [
      mk("meme-texte", a(["x y z"], ["x y z"])),
      mk("sans-version", analyzeChange(null, "x", NOW)),
      mk("sans-version-recente", analyzeChange(null, "x", NOW), { onText: true }),
      mk("page-longue-meme-texte", { ...a(["x y z"], ["x y z"]), level: "INFO" }),
      mk("sans-version-ancienne", analyzeChange(null, "x", NOW), { kind: undefined }),
      mk("publication-x", a(["x y z"], ["x y z", "Chain sunset"]), { sourceId: "abs-x-limited", url: POST }),
      mk("mineur-reel", a(["x y z"], ["x y z", "Footer updated"])),
      mk("vigilance", a(["x y z"], ["x y z", "Chain sunset"])),
      mk("annonce", analyzeSnippet("chain sunset", NOW), { kind: "ANNOUNCEMENT_KEYWORD", snippet: "chain sunset" }),
      mk("decision", a(["x y z"], ["x y z"]), { status: "REJECTED", decidedAt: new Date(NOW - DAY).toISOString() }),
    ]);
    await run(NOW);
    assert.deepEqual((await proposals()).map((p) => p.id), ["sans-version-recente", "mineur-reel", "vigilance", "annonce", "decision"]);
  });
});
