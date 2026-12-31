// Run: tsx --test apps/api/src/plugins/sentinel.test.ts
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyRequest } from "fastify";
import { MemoryCacheStore } from "@wcore/core";
import type { ChainLifecycleRecord, ExposureInput } from "@wcore/shared";
import { sentinelPlugin, runSentinelCheck, loadRegistry, SENTINEL_KEYS, type SentinelFetch } from "./sentinel.js";

const NOW = Date.parse("2026-11-07T12:00:00Z");
const H = 3600000;

/** Reponse oEmbed de X, seule reponse admise pour une publication citee. */
const embedOf = (url: string) => JSON.stringify({ url: new URL(url).searchParams.get("url"), html: "<blockquote></blockquote>" });

function fetchFrom(map: Record<string, { status: number; text: string } | Error>): SentinelFetch & { calls: string[] } {
  const calls: string[] = [];
  const f = (async (url: string) => {
    calls.push(url);
    const r = map[url] ?? { status: 200, text: url.startsWith("https://publish.x.com/") ? embedOf(url) : `stable:${url}` };
    if (r instanceof Error) throw r;
    return r;
  }) as SentinelFetch & { calls: string[] };
  f.calls = calls;
  return f;
}

async function build(opts: { exposures?: ExposureInput[]; fetchMap?: Record<string, { status: number; text: string } | Error>; now?: () => number } = {}) {
  const store = new MemoryCacheStore();
  const fetchText = fetchFrom(opts.fetchMap || {});
  const app = Fastify();
  await app.register(sentinelPlugin, {
    store, fetchText, now: opts.now || (() => NOW), intervalMs: 6 * H,
    isAdmin: (req: FastifyRequest) => req.headers["x-admin"] === "yes",
    userId: (req: FastifyRequest) => (req.headers["x-user"] as string) || null,
    exposuresFor: async () => opts.exposures || [],
  });
  await app.ready();
  return { app, store, fetchText };
}

const gravityPositive: ExposureInput = { chainKey: "gravity", kind: "NATIVE", asset: "G", covered: true, balance: 5, balanceObservedAt: Date.parse("2026-11-01T08:44:09Z") };

describe("collecteur serveur", () => {
  test("premiere passe : relit les sources officielles uniquement, persiste les empreintes et la sante", async () => {
    const { store, fetchText } = await build();
    const r = await runSentinelCheck({ store, fetchText, now: () => NOW });
    assert.equal(r.ran, true);
    assert.ok(fetchText.calls.length >= 6);
    assert.ok(!fetchText.calls.some((u) => u.includes("cointelegraph") || u.includes("TheBlockCo")), "sources non officielles jamais collectees");
    const h = await store.get<{ lastSuccessAt: string; sourcesFailed: number }>(SENTINEL_KEYS.health);
    assert.equal(h?.lastSuccessAt, new Date(NOW).toISOString());
    assert.equal(h?.sourcesFailed, 0);
    assert.deepEqual(await store.get(SENTINEL_KEYS.proposals), []);
  });

  test("verrou : deux passes simultanees => une seule s execute", async () => {
    const { store, fetchText } = await build();
    await store.add(SENTINEL_KEYS.lock, "busy", 60000);
    const r = await runSentinelCheck({ store, fetchText, now: () => NOW });
    assert.equal(r.ran, false);
    assert.equal(r.reason, "LOCKED");
    assert.equal(fetchText.calls.length, 0);
  });

  test("source officielle modifiee => proposition a valider, registre INCHANGE (aucune date auto)", async () => {
    const url = "https://migrate.abs.xyz/";
    const { store } = await build();
    await runSentinelCheck({ store, fetchText: fetchFrom({ [url]: { status: 200, text: "version 1" } }), now: () => NOW });
    const before = await loadRegistry(store);
    await runSentinelCheck({ store, fetchText: fetchFrom({ [url]: { status: 200, text: "v2 nouvelle date" } }), now: () => NOW + H });
    const proposals = (await store.get<{ chainKey: string; status: string }[]>(SENTINEL_KEYS.proposals)) || [];
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0]!.chainKey, "abstract");
    assert.equal(proposals[0]!.status, "AUTO_PUBLISHED");
    assert.deepEqual(await loadRegistry(store), before);
    // meme contenu une seconde fois : pas de doublon
    await runSentinelCheck({ store, fetchText: fetchFrom({ [url]: { status: 200, text: "v2 nouvelle date" } }), now: () => NOW + 2 * H });
    assert.equal(((await store.get<unknown[]>(SENTINEL_KEYS.proposals)) || []).length, 1);
  });

  test("toutes les sources en echec => pas de faux succes, surveillance signalee", async () => {
    const { store } = await build();
    const failing = (async () => { throw new Error("ETIMEDOUT"); }) as SentinelFetch;
    await runSentinelCheck({ store, fetchText: failing, now: () => NOW });
    const h = await store.get<{ lastSuccessAt: string | null; lastError: string }>(SENTINEL_KEYS.health);
    assert.equal(h?.lastSuccessAt, null);
    assert.equal(h?.lastError, "ALL_SOURCES_FAILED");
  });
});

describe("routes", () => {
  test("GET /api/sentinel/chains public : registre, echeances, sources, aucune donnee privee", async () => {
    const { app } = await build({ exposures: [gravityPositive] });
    const res = await app.inject({ method: "GET", url: "/api/sentinel/chains" });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { chains: { chainKey: string; chainId: number }[]; alerts: { exposure: string }[] };
    assert.ok(body.chains.some((c) => c.chainKey === "gravity" && c.chainId === 1625));
    assert.ok(body.alerts.every((a) => a.exposure === "AUTH_REQUIRED"));
    assert.doesNotMatch(res.payload, /privateDetail|"balance"/);
    // Une echeance annoncee « around Dec 9 » est servie comme approximative ; une date precise ne l'est pas.
    const deadlinesOf = (k: string) => (body.chains as unknown as { chainKey: string; deadlines: { approximate: boolean }[] }[]).find((c) => c.chainKey === k)?.deadlines ?? [];
    assert.ok(deadlinesOf("zetachain").length > 0 && deadlinesOf("zetachain").every((d) => d.approximate === true));
    assert.ok(deadlinesOf("gravity").every((d) => d.approximate === false));
  });

  test("GET /api/sentinel/chains : guide de recuperation joint, sources resolues ; absent si la chaine n'en a pas", async () => {
    const { app } = await build();
    const body = (await app.inject({ method: "GET", url: "/api/sentinel/chains" })).json() as { chains: { chainKey: string; recoveryGuide: null | { links: { url: string; official: boolean; labelFr: string }[]; steps: { fr: string; en: string; sources: { url: string }[] }[]; opensAt: { at: string; approximate: boolean } | null } }[] };
    const guide = (k: string) => body.chains.find((c) => c.chainKey === k)?.recoveryGuide;
    const blast = guide("blast");
    assert.ok(blast && blast.links.some((l) => l.url === "https://blast.io/" && l.official && l.labelFr));
    assert.ok(blast.steps.length > 0 && blast.steps.every((s) => s.fr && s.en && s.sources.length > 0));
    assert.equal(guide("lisk")?.opensAt?.approximate, true);
    assert.equal(guide("zklinknova"), null);
  });

  test("GET /api/sentinel/alerts : 401 sans session ; avec session, P0 Gravity a reclamer + notification en attente", async () => {
    const { app } = await build({ exposures: [gravityPositive] });
    assert.equal((await app.inject({ method: "GET", url: "/api/sentinel/alerts" })).statusCode, 401);
    const res = await app.inject({ method: "GET", url: "/api/sentinel/alerts", headers: { "x-user": "u1" } });
    const body = res.json() as { alerts: { id: string; code: string; severity: string; acknowledged: boolean }[]; pendingNotificationIds: string[] };
    const g = body.alerts.find((a) => a.code === "RECOVERY_WINDOW_OPEN")!;
    assert.equal(g.severity, "P0");
    assert.ok(body.pendingNotificationIds.includes(g.id));
  });

  test("accuse de reception : la notification quitte la file en attente, l alerte reste visible", async () => {
    const { app } = await build({ exposures: [gravityPositive] });
    const first = (await app.inject({ method: "GET", url: "/api/sentinel/alerts", headers: { "x-user": "u1" } })).json() as { alerts: { id: string; code: string }[] };
    const id = first.alerts.find((a) => a.code === "RECOVERY_WINDOW_OPEN")!.id;
    const ack = await app.inject({ method: "POST", url: `/api/sentinel/alerts/${encodeURIComponent(id)}/ack`, headers: { "x-user": "u1" } });
    assert.equal(ack.statusCode, 200);
    const after = (await app.inject({ method: "GET", url: "/api/sentinel/alerts", headers: { "x-user": "u1" } })).json() as { alerts: { id: string; acknowledged: boolean }[]; pendingNotificationIds: string[] };
    assert.equal(after.alerts.find((a) => a.id === id)!.acknowledged, true);
    assert.equal(after.pendingNotificationIds.includes(id), false);
    assert.equal((await app.inject({ method: "POST", url: "/api/sentinel/alerts/inconnue/ack", headers: { "x-user": "u1" } })).statusCode, 404);
  });

  test("notifications non perdues : P0 non acquittee reste en attente a chaque lecture", async () => {
    const { app } = await build({ exposures: [gravityPositive] });
    for (let i = 0; i < 3; i++) {
      const b = (await app.inject({ method: "GET", url: "/api/sentinel/alerts", headers: { "x-user": "u2" } })).json() as { pendingNotificationIds: string[] };
      assert.ok(b.pendingNotificationIds.length >= 1);
    }
  });

  test("surveillance jamais executee => alerte SENTINEL_STALE dans les alertes privees et /health", async () => {
    const { app } = await build();
    const h = (await app.inject({ method: "GET", url: "/api/sentinel/health" })).json() as { monitoring: { status: string; severity: string } };
    assert.equal(h.monitoring.status, "STALE");
    const a = (await app.inject({ method: "GET", url: "/api/sentinel/alerts", headers: { "x-user": "u1" } })).json() as { alerts: { code: string }[] };
    assert.ok(a.alerts.some((x) => x.code === "SENTINEL_STALE"));
  });

  test("relais d'alerte : /health compte les annonces a valider, sans detail", async () => {
    const { app, store } = await build();
    const mk = (id: string, kind: string, status: string) => ({ id, chainKey: "x", sourceId: "watch", url: "https://secret.example/page", previousSha256: null, newSha256: "h", detectedAt: "2026-01-01T00:00:00Z", status, kind, snippet: "network will sunset" });
    await store.set(SENTINEL_KEYS.proposals, [mk("a", "ANNOUNCEMENT_KEYWORD", "PENDING_ADMIN_REVIEW"), mk("b", "ANNOUNCEMENT_KEYWORD", "APPROVED"), mk("c", "SOURCE_CHANGED","PENDING_ADMIN_REVIEW")]);
    const raw = (await app.inject({ method: "GET", url: "/api/sentinel/health" })).body;
    assert.equal((JSON.parse(raw) as { announcementsPending: number }).announcementsPending, 1);
    assert.ok(!/sunset|secret\.example/.test(raw), "aucun extrait ni URL dans la reponse publique");
    assert.deepEqual(Object.keys(JSON.parse(raw)).sort(), ["announcementsPending", "lastRunAt", "lastSuccessAt", "monitoring", "sourcesChecked", "sourcesFailed", "vigilanceOpen", "watchChecked", "watchFailed"]);
  });

  test("relais d'alerte : liste vide = 0, lecture des propositions en panne = null avec STALE conserve", async () => {
    const { app, store } = await build();
    await store.set(SENTINEL_KEYS.proposals, []);
    assert.equal(((await app.inject({ method: "GET", url: "/api/sentinel/health" })).json() as { announcementsPending: number }).announcementsPending, 0);
    const s = store as unknown as { get: (k: string) => Promise<unknown> };
    const orig = s.get.bind(store);
    s.get = async (k: string) => { if (k === SENTINEL_KEYS.proposals) throw new Error("boom"); return orig(k); };
    const res = await app.inject({ method: "GET", url: "/api/sentinel/health" });
    const j = res.json() as { announcementsPending: number | null; monitoring: { status: string; severity: string } };
    assert.equal(res.statusCode, 200);
    assert.equal(j.announcementsPending, null);
    assert.equal(j.monitoring.status, "STALE");
  });

  test("historique : premiere lecture enregistree, lectures identiques non dupliquees", async () => {
    const { app } = await build({ exposures: [gravityPositive] });
    await app.inject({ method: "GET", url: "/api/sentinel/alerts", headers: { "x-user": "u3" } });
    await app.inject({ method: "GET", url: "/api/sentinel/alerts", headers: { "x-user": "u3" } });
    const h = (await app.inject({ method: "GET", url: "/api/sentinel/history", headers: { "x-user": "u3" } })).json() as { history: unknown[] };
    assert.equal(h.history.length, 1);
  });

  test("admin : rejet avec note, double decision refusee (409), verrou de collecte respecte, liste jamais mise en cache", async () => {
    const url = "https://migrate.abs.xyz/";
    const { app, store } = await build();
    await runSentinelCheck({ store, fetchText: fetchFrom({ [url]: { status: 200, text: "version 1" } }), now: () => NOW });
    await runSentinelCheck({ store, fetchText: fetchFrom({ [url]: { status: 200, text: "version 2" } }), now: () => NOW + H });
    const admin = { "x-admin": "yes" };
    const listRes = await app.inject({ method: "GET", url: "/api/admin/sentinel/proposals", headers: admin });
    assert.equal(listRes.headers["cache-control"], "no-store");
    const pid = encodeURIComponent((listRes.json() as { proposals: { id: string }[] }).proposals[0]!.id);
    await store.add(SENTINEL_KEYS.lock, "x", 60_000);
    assert.equal((await app.inject({ method: "POST", url: `/api/admin/sentinel/proposals/${pid}`, headers: admin, payload: { decision: "REJECTED" } })).statusCode, 409);
    await store.delete(SENTINEL_KEYS.lock);
    const ok = await app.inject({ method: "POST", url: `/api/admin/sentinel/proposals/${pid}`, headers: admin, payload: { decision: "REJECTED", note: "sans suite" } });
    assert.equal(ok.statusCode, 200);
    assert.ok(!(await store.get(SENTINEL_KEYS.lock)));
    const again = await app.inject({ method: "POST", url: `/api/admin/sentinel/proposals/${pid}`, headers: admin, payload: { decision: "REJECTED", note: "ecrase" } });
    assert.equal(again.statusCode, 409);
    const after = (await app.inject({ method: "GET", url: "/api/admin/sentinel/proposals", headers: admin })).json() as { proposals: { status: string; note?: string }[] };
    assert.equal(after.proposals[0]!.status, "REJECTED");
    assert.equal(after.proposals[0]!.note, "sans suite");
  });

  test("admin : 401 sans droits ; approbation exige des dates valides et une source officielle par echeance", async () => {
    const url = "https://migrate.abs.xyz/";
    const { app, store } = await build();
    await runSentinelCheck({ store, fetchText: fetchFrom({ [url]: { status: 200, text: "version 1" } }), now: () => NOW });
    await runSentinelCheck({ store, fetchText: fetchFrom({ [url]: { status: 200, text: "version 2" } }), now: () => NOW + H });
    assert.equal((await app.inject({ method: "GET", url: "/api/admin/sentinel/proposals" })).statusCode, 401);
    const list = (await app.inject({ method: "GET", url: "/api/admin/sentinel/proposals", headers: { "x-admin": "yes" } })).json() as { proposals: { id: string }[] };
    const pid = encodeURIComponent(list.proposals[0]!.id);
    const reg = await loadRegistry(store);
    const abs = structuredClone(reg.records.find((r) => r.chainKey === "abstract")!);
    const bad = { ...abs, deadlines: [{ kind: "WITHDRAW_LAST", at: "2026-12-20T00:00:00Z", sourceIds: ["inconnue"] }] };
    assert.equal((await app.inject({ method: "POST", url: `/api/admin/sentinel/proposals/${pid}`, headers: { "x-admin": "yes" }, payload: { decision: "APPROVED", record: bad } })).statusCode, 400);
    abs.deadlines = [{ kind: "WITHDRAW_LAST", at: "2026-12-20T00:00:00Z", sourceIds: ["abs-migrate"] }, { kind: "NETWORK_SHUTDOWN", at: "2026-12-20T00:00:00Z", sourceIds: ["abs-migrate"] }];
    const ok = await app.inject({ method: "POST", url: `/api/admin/sentinel/proposals/${pid}`, headers: { "x-admin": "yes" }, payload: { decision: "APPROVED", record: abs } });
    assert.equal(ok.statusCode, 200);
    const reg2 = await loadRegistry(store);
    assert.equal(reg2.version, reg.version + 1);
    assert.equal(reg2.records.find((r) => r.chainKey === "abstract")!.deadlines[0]!.at, "2026-12-20T00:00:00Z");
  });

  test("identifiant de reseau en texte (Cosmos) : fiche servie, approuvee, et une seule fois ; vide ou nombre en texte refuse", async () => {
    const url = "https://app.stride.zone/";
    const { app, store } = await build();
    const served = (await app.inject({ method: "GET", url: "/api/sentinel/chains" })).json() as { chains: { chainKey: string; chainId: number | string }[] };
    assert.equal(served.chains.find((c) => c.chainKey === "stride")?.chainId, "stride-1");
    await runSentinelCheck({ store, fetchText: fetchFrom({ [url]: { status: 200, text: "version 1" } }), now: () => NOW });
    await runSentinelCheck({ store, fetchText: fetchFrom({ [url]: { status: 200, text: "version 2" } }), now: () => NOW + H });
    const pid = encodeURIComponent(((await store.get<{ id: string }[]>(SENTINEL_KEYS.proposals)) || [])[0]!.id);
    const stride = structuredClone((await loadRegistry(store)).records.find((r) => r.chainKey === "stride")!);
    const approve = (chainId: unknown) => app.inject({ method: "POST", url: `/api/admin/sentinel/proposals/${pid}`, headers: { "x-admin": "yes" }, payload: { decision: "APPROVED", record: { ...stride, chainId } } });
    for (const invalid of ["", " ", "1625", null, {}, "stride 1", "<b>x</b>"]) assert.equal((await approve(invalid)).statusCode, 400, JSON.stringify(invalid));
    assert.equal((await approve("stride-1")).statusCode, 200);
    assert.equal((await loadRegistry(store)).records.filter((r) => r.chainId === "stride-1").length, 1);
  });

  test("changement de date approuve => alerte DEADLINE_CHANGED (pas de doublon) pour l utilisateur", async () => {
    const url = "https://migrate.abs.xyz/";
    const abstractPositive: ExposureInput = { chainKey: "abstract", kind: "NATIVE", asset: "ETH", covered: true, balance: 1, balanceObservedAt: NOW - H };
    const { app, store } = await build({ exposures: [abstractPositive] });
    await app.inject({ method: "GET", url: "/api/sentinel/alerts", headers: { "x-user": "u4" } });
    await runSentinelCheck({ store, fetchText: fetchFrom({ [url]: { status: 200, text: "version 1" } }), now: () => NOW });
    await runSentinelCheck({ store, fetchText: fetchFrom({ [url]: { status: 200, text: "version 2" } }), now: () => NOW + H });
    const pid = encodeURIComponent(((await store.get<{ id: string }[]>(SENTINEL_KEYS.proposals)) || [])[0]!.id);
    const abs = structuredClone((await loadRegistry(store)).records.find((r) => r.chainKey === "abstract")!);
    abs.deadlines = absDates("2026-12-10T00:00:00Z");
    await app.inject({ method: "POST", url: `/api/admin/sentinel/proposals/${pid}`, headers: { "x-admin": "yes" }, payload: { decision: "APPROVED", record: abs } });
    const b = (await app.inject({ method: "GET", url: "/api/sentinel/alerts", headers: { "x-user": "u4" } })).json() as { changes: { added: number; deadlineChanged: number } };
    assert.equal(b.changes.deadlineChanged, 1);
  });

  test("aucune route de transaction, signature, bridge ou swap", async () => {
    const { app } = await build();
    const routes = app.printRoutes();
    assert.doesNotMatch(routes, /sign|transfer|bridge|swap|withdraw|unstake/i);
  });
});

// Abstract n'a plus d'echeance datee (mode limite, 20/12/2026) : les tests d'approbation lui donnent des dates validees.
function absDates(at: string): ChainLifecycleRecord["deadlines"] {
  return [{ kind: "WITHDRAW_LAST", at, sourceIds: ["abs-migrate"] }, { kind: "NETWORK_SHUTDOWN", at, sourceIds: ["abs-migrate"] }];
}

test("a saved registry gets the embedded English texts only where the French text is unchanged", async () => {
  const { withEmbeddedTranslations } = await import("./sentinel.js");
  const { VERIFIED_LIFECYCLE_REGISTRY } = await import("@wcore/shared");
  const ref = VERIFIED_LIFECYCLE_REGISTRY.find((r) => r.recoveryNoteEn && Object.values(r.sources).some((s) => s.publisherEn))!;
  const srcId = Object.keys(ref.sources).find((id) => ref.sources[id]!.publisherEn)!;
  const strip = (r: typeof ref) => {
    const sources = Object.fromEntries(Object.entries(r.sources).map(([id, s]) => { const { publisherEn: _p, ...rest } = s; void _p; return [id, rest]; }));
    const { recoveryNoteEn: _n, ...rest } = r; void _n;
    return { ...rest, sources } as typeof ref;
  };

  const [same] = withEmbeddedTranslations([strip(ref)]);
  assert.equal(same!.recoveryNoteEn, ref.recoveryNoteEn);
  assert.equal(same!.sources[srcId]!.publisherEn, ref.sources[srcId]!.publisherEn);

  const edited = { ...strip(ref), recoveryNote: "Note modifiee par l'administration." };
  edited.sources = { ...edited.sources, [srcId]: { ...edited.sources[srcId]!, publisher: "Autre source" } };
  const [changed] = withEmbeddedTranslations([edited]);
  assert.equal(changed!.recoveryNoteEn, undefined, "a changed French note never gets a stale translation");
  assert.equal(changed!.sources[srcId]!.publisherEn, undefined);
  assert.equal(changed!.recoveryNote, "Note modifiee par l'administration.", "facts are untouched");
});

test("a saved registry receives the chains added later to the embedded registry, and keeps its own records", async () => {
  const { withEmbeddedAdditions } = await import("./sentinel.js");
  const { VERIFIED_LIFECYCLE_REGISTRY } = await import("@wcore/shared");
  const abstract = structuredClone(VERIFIED_LIFECYCLE_REGISTRY.find((r) => r.chainKey === "abstract")!);
  abstract.deadlines = absDates("2026-12-20T00:00:00Z");
  const saved = [abstract];

  const merged = withEmbeddedAdditions(saved);
  assert.equal(merged.length, VERIFIED_LIFECYCLE_REGISTRY.length, "every embedded chain is present once");
  assert.equal(merged[0], abstract, "the saved record is kept as is, first");
  assert.equal(merged.filter((r) => r.chainKey === "abstract").length, 1);
  assert.equal(merged.find((r) => r.chainKey === "abstract")!.deadlines[0]!.at, "2026-12-20T00:00:00Z", "the validated date wins");
  assert.ok(merged.some((r) => r.chainKey === "zetachain") && merged.some((r) => r.chainKey === "neon"));
  assert.notEqual(merged.find((r) => r.chainKey === "neon"), VERIFIED_LIFECYCLE_REGISTRY.find((r) => r.chainKey === "neon"), "added records are copies");

  // A saved record with the same chain id under another key is not doubled.
  const renamed = [{ ...structuredClone(VERIFIED_LIFECYCLE_REGISTRY.find((r) => r.chainKey === "neon")!), chainKey: "neon_evm" }];
  assert.equal(withEmbeddedAdditions(renamed).filter((r) => r.chainId === 245022934).length, 1);

  const full = VERIFIED_LIFECYCLE_REGISTRY.map((r) => structuredClone(r));
  assert.equal(withEmbeddedAdditions(full), full, "nothing to add => same array");
});
test("a record saved under another key is read under the embedded key of its chain id, its validated facts kept", async () => {
  const { withCanonicalKeys } = await import("./sentinel.js");
  const { VERIFIED_LIFECYCLE_REGISTRY } = await import("@wcore/shared");
  const neon = structuredClone(VERIFIED_LIFECYCLE_REGISTRY.find((r) => r.chainKey === "neon")!);
  const alt = { ...structuredClone(neon), chainKey: "neon_evm", recoveryNote: "Note validee par l'administration." };
  const [rekeyed] = withCanonicalKeys([alt]);
  assert.equal(rekeyed!.chainKey, "neon");
  assert.equal(rekeyed!.recoveryNote, "Note validee par l'administration.", "facts are untouched");
  assert.deepEqual(withCanonicalKeys([alt, neon]).map((r) => r.chainKey), ["neon"], "the saved canonical record wins");
  assert.equal(withCanonicalKeys([alt, neon])[0], neon);
  assert.deepEqual(withCanonicalKeys([alt, { ...alt, chainKey: "neon-evm" }]).map((r) => r.chainKey), ["neon"], "never two records for one chain");
  const other = { ...structuredClone(neon), chainKey: "unlisted_chain", chainId: 999999999 };
  assert.equal(withCanonicalKeys([other])[0], other, "a chain unknown to the code is kept as is");
});
test("a user exposed on a chain saved under another key still gets the private alert, with the validated date", async () => {
  const { VERIFIED_LIFECYCLE_REGISTRY } = await import("@wcore/shared");
  const neonPositive: ExposureInput = { chainKey: "neon", kind: "NATIVE", asset: "NEON", covered: true, balance: 5, balanceObservedAt: NOW - H };
  const { app, store } = await build({ exposures: [neonPositive] });
  const saved = { ...structuredClone(VERIFIED_LIFECYCLE_REGISTRY.find((r) => r.chainKey === "neon")!), chainKey: "neon_evm" };
  saved.deadlines = [{ kind: "WITHDRAW_LAST", at: "2026-12-20T00:00:00Z", sourceIds: ["neon-site"] }];
  await store.set(SENTINEL_KEYS.registry, { version: 3, records: [saved], updatedAt: new Date(NOW).toISOString() });
  const body = (await app.inject({ method: "GET", url: "/api/sentinel/alerts", headers: { "x-user": "u1" } })).json() as { alerts: { chainKey: string; chainId: number; exposure: string; actionByMs: number | null }[] };
  const neon = body.alerts.filter((a) => a.chainId === 245022934);
  assert.equal(neon.length, 1, "one alert for the chain");
  assert.equal(neon[0]!.chainKey, "neon", "the key of the scans");
  assert.equal(neon[0]!.exposure, "POSITIVE", "the exposure found by the scans reaches the alert");
  assert.equal(new Date(neon[0]!.actionByMs!).toISOString().slice(0, 10), "2026-12-20", "the validated date is kept");
});

test("a partial saved registry is completed on load, for the public list and for the collector", async () => {
  const { VERIFIED_LIFECYCLE_REGISTRY } = await import("@wcore/shared");
  const { app, store, fetchText } = await build();
  const abstract = structuredClone(VERIFIED_LIFECYCLE_REGISTRY.find((r) => r.chainKey === "abstract")!);
  await store.set(SENTINEL_KEYS.registry, { version: 4, records: [abstract], updatedAt: new Date(NOW).toISOString() });

  const reg = await loadRegistry(store);
  assert.equal(reg.version, 4);
  assert.deepEqual(reg.records.map((r) => r.chainKey).sort(), VERIFIED_LIFECYCLE_REGISTRY.map((r) => r.chainKey).sort());

  const listed = (await app.inject({ method: "GET", url: "/api/sentinel/chains" })).json() as { chains: { chainKey: string }[] };
  assert.ok(listed.chains.some((c) => c.chainKey === "zetachain") && listed.chains.some((c) => c.chainKey === "neon"));

  await runSentinelCheck({ store, fetchText, now: () => NOW });
  assert.ok(fetchText.calls.includes("https://www.zetachain.com/blog/zeta-moves-to-solana-dec-9"), "the added chain's official source is read");
  assert.ok(fetchText.calls.includes("https://neonevm.org/"));
});

test("approving a proposal saves only validated records: embedded ones keep following the code", async () => {
  const { VERIFIED_LIFECYCLE_REGISTRY } = await import("@wcore/shared");
  const url = "https://migrate.abs.xyz/";
  const { app, store } = await build();
  await runSentinelCheck({ store, fetchText: fetchFrom({ [url]: { status: 200, text: "version 1" } }), now: () => NOW });
  await runSentinelCheck({ store, fetchText: fetchFrom({ [url]: { status: 200, text: "version 2" } }), now: () => NOW + H });
  const pid = encodeURIComponent(((await store.get<{ id: string }[]>(SENTINEL_KEYS.proposals)) || [])[0]!.id);
  const abs = structuredClone((await loadRegistry(store)).records.find((r) => r.chainKey === "abstract")!);
  abs.deadlines = absDates("2026-12-20T00:00:00Z");
  const ok = await app.inject({ method: "POST", url: `/api/admin/sentinel/proposals/${pid}`, headers: { "x-admin": "yes" }, payload: { decision: "APPROVED", record: abs } });
  assert.equal(ok.statusCode, 200);

  const saved = (await store.get<{ records: { chainKey: string }[] }>(SENTINEL_KEYS.registry))!;
  assert.deepEqual(saved.records.map((r) => r.chainKey), ["abstract"], "only the approved record is written");

  const reg = await loadRegistry(store);
  assert.equal(reg.records.length, VERIFIED_LIFECYCLE_REGISTRY.length, "every chain is still served");
  assert.equal(reg.records.find((r) => r.chainKey === "abstract")!.deadlines[0]!.at, "2026-12-20T00:00:00Z");
  assert.deepEqual(reg.records.find((r) => r.chainKey === "zetachain"), VERIFIED_LIFECYCLE_REGISTRY.find((r) => r.chainKey === "zetachain"), "an embedded record is served as the code has it");

  // A second approval keeps the first validated record and adds nothing else.
  await runSentinelCheck({ store, fetchText: fetchFrom({ [url]: { status: 200, text: "v3" } }), now: () => NOW + 2 * H });
  const pending = ((await store.get<{ id: string; status: string }[]>(SENTINEL_KEYS.proposals)) || []).find((p) => p.status === "AUTO_PUBLISHED")!;
  abs.deadlines = absDates("2026-12-21T00:00:00Z");
  await app.inject({ method: "POST", url: `/api/admin/sentinel/proposals/${encodeURIComponent(pending.id)}`, headers: { "x-admin": "yes" }, payload: { decision: "APPROVED", record: abs } });
  const saved2 = (await store.get<{ version: number; records: { chainKey: string; deadlines: { at: string }[] }[] }>(SENTINEL_KEYS.registry))!;
  assert.deepEqual(saved2.records.map((r) => r.chainKey), ["abstract"]);
  assert.equal(saved2.records[0]!.deadlines[0]!.at, "2026-12-21T00:00:00Z");
  assert.equal(saved2.version, reg.version + 1);
});
