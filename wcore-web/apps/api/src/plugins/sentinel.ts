import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { CacheStore } from "@wcore/core";
import {
  VERIFIED_LIFECYCLE_REGISTRY, LIFECYCLE_STATUSES, evaluateChain, diffAlerts, pendingNotifications, monitorHealthAlert, toPublicAlert, recoveryGuideFor,
  type ChainLifecycleRecord, type RecoveryGuideItem, type SourceRef, type ExposureInput, type SentinelAlert,
} from "@wcore/shared";
import { isPublicHttp } from "../lib/safe-http.js";
import { hasNoText, keywordSnippets, runAnnouncementWatch, saveWatchState, type WatchSource, type WatchStateMap } from "./sentinel-watch.js";
import { WATCH_SOURCES } from "./sentinel-watch-sources.js";
import { analyzeChange, analyzeSnippet, expiryMs, normalizeSnapshot, publicOfficialChanges, SNAPSHOT_MAX, type ChangeAnalysis } from "./sentinel-analysis.js";

/**
 * Chain Sentinel — API.
 *
 * - Collecte serveur periodique, independante du navigateur et du watchdog GAS.
 * - Les sources officielles sont relues ; un changement de contenu cree une
 *   PROPOSITION a valider par un administrateur : aucune date n'est modifiee
 *   automatiquement.
 * - Les alertes privees ne sont servies qu'a l'utilisateur authentifie ; les
 *   routes publiques n'exposent aucune donnee de portefeuille.
 * - Aucune transaction, signature ou operation wallet.
 */

export const SENTINEL_KEYS = {
  registry: "sentinel:v1:registry",
  sources: "sentinel:v1:sources",
  proposals: "sentinel:v1:proposals",
  health: "sentinel:v1:health",
  /** Dernier texte normalise (borne) d'une source : base de comparaison du prochain changement. */
  snap: (sourceKey: string) => `sentinel:v1:snap:${sourceKey}`,
  lock: "sentinel:v1:lock",
  alerts: (userId: string) => `sentinel:v1:alerts:${userId}`,
  acks: (userId: string) => `sentinel:v1:acks:${userId}`,
  history: (userId: string) => `sentinel:v1:history:${userId}`,
} as const;

export interface SourceState { url: string; sha256: string | null; checkedAt: string; status: "OK" | "CHANGED" | "CHECK_FAILED"; httpStatus?: number; error?: string; /** L'empreinte porte sur le texte visible ; absent = sur le code HTML (passes d'avant le 23/12/2026). */ onText?: true }
export interface Proposal { id: string; chainKey: string; sourceId: string; url: string; previousSha256: string | null; newSha256: string; detectedAt: string; status: "PENDING_ADMIN_REVIEW" | "AUTO_PUBLISHED" | "APPROVED" | "REJECTED"; decidedAt?: string; note?: string; kind?: "SOURCE_CHANGED" | "ANNOUNCEMENT_KEYWORD"; snippet?: string; analysis?: ChangeAnalysis; /** Comme SourceState.onText : changement etabli sur le texte visible. */ onText?: true }
export interface SentinelHealth { lastRunAt: string | null; lastSuccessAt: string | null; sourcesChecked: number; sourcesFailed: number; proposalsCreated: number; lastError: string | null; watchChecked?: number; watchFailed?: number }
/** Texte normalise borne d'une source, lie a l'empreinte de la version qu'il represente. */
export interface SourceSnapshot { sha: string; text: string }
export interface RegistryState { version: number; records: ChainLifecycleRecord[]; updatedAt: string }

export type SentinelFetch = (url: string) => Promise<{ status: number; text: string }>;

export interface SentinelDeps {
  store: CacheStore;
  fetchText: SentinelFetch;
  now?: () => number;
  intervalMs?: number;
  /** Pages d'annonces a relever (defaut : WATCH_SOURCES). */
  watchSources?: readonly WatchSource[];
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** Publication X : elle ne change pas, et sa page ne rend plus de texte sans JavaScript (depuis le 19/12/2026). L'API oEmbed publique, sans compte, dit si elle est toujours en ligne. */
const X_POST = /^https:\/\/x\.com\/\w+\/status\/(\d+)$/;
/** Reponse oEmbed de CETTE publication : une page d'erreur qui repete l'adresse demandee ne compte pas. */
function isPostEmbed(text: string, postId: string): boolean {
  try { const j = JSON.parse(text) as { url?: unknown; html?: unknown }; return typeof j.html === "string" && String(j.url).includes(postId); } catch { return false; }
}

/** Bail du verrou de collecte et de decision (une passe normale dure bien moins). */
const LOCK_TTL_MS = 20 * 60 * 1000;
/** Duree maximale du releve du registre (+ veille 3 min + ecritures) : une passe normale ne depasse jamais le bail. */
const PASS_BUDGET_MS = 12 * 60 * 1000;
/** Au-dela, aucune ecriture : 4 minutes de marge sous le bail. */
const PASS_MAX_MS = LOCK_TTL_MS - 4 * 60 * 1000;
/** Delai dur par page (resolution DNS comprise) : une page lente compte comme un echec, jamais comme un blocage de la passe. */
const FETCH_HARD_MS = 15_000;
function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error("fetch_timeout")), ms); timer.unref?.(); });
  return Promise.race([p, limit]).finally(() => { if (timer) clearTimeout(timer); });
}
type MaybeAtomic = CacheStore & { compareAndDelete?: (key: string, expected: unknown) => Promise<boolean> };
/** Libere le verrou seulement si on en est encore le proprietaire (atomique quand le stockage le permet). */
async function releaseLock(store: CacheStore, token: string): Promise<void> {
  const s = store as MaybeAtomic;
  if (typeof s.compareAndDelete === "function") { await s.compareAndDelete(SENTINEL_KEYS.lock, token); return; }
  if ((await store.get<string>(SENTINEL_KEYS.lock)) === token) await store.delete(SENTINEL_KEYS.lock);
}
const iso = (ms: number) => new Date(ms).toISOString();

/**
 * Un registre sauvegarde (apres validation d'une proposition) ne porte pas les traductions
 * ajoutees ensuite au registre embarque. On les reprend, champ d'affichage seulement, et
 * uniquement quand le texte francais sauvegarde est identique a celui du registre embarque :
 * une note modifiee depuis ne recoit jamais une traduction perimee. Aucun fait n'est touche.
 */
export function withEmbeddedTranslations(records: ChainLifecycleRecord[]): ChainLifecycleRecord[] {
  const embedded = new Map(VERIFIED_LIFECYCLE_REGISTRY.map((r) => [r.chainKey, r]));
  return records.map((rec) => {
    const ref = embedded.get(rec.chainKey);
    if (!ref) return rec;
    const out: ChainLifecycleRecord = { ...rec, sources: { ...rec.sources } };
    if (!out.recoveryNoteEn && ref.recoveryNoteEn && rec.recoveryNote === ref.recoveryNote) out.recoveryNoteEn = ref.recoveryNoteEn;
    for (const [id, src] of Object.entries(out.sources)) {
      const refSrc = ref.sources[id];
      if (src && !src.publisherEn && refSrc?.publisherEn && src.publisher === refSrc.publisher) out.sources[id] = { ...src, publisherEn: refSrc.publisherEn };
    }
    return out;
  });
}

/** Nombre pour une chaine EVM, texte pour une chaine Cosmos (« stride-1 ») ; un nombre ecrit en texte est refuse. */
const isChainId = (id: unknown): id is ChainLifecycleRecord["chainId"] => (typeof id === "string" ? /^[a-z][\w.-]{1,49}$/i.test(id) : Number.isFinite(id));

/**
 * Une fiche sauvegardee sous une autre cle que la fiche embarquee de meme chainId (ex. « neon_evm »
 * pour « neon ») n'atteindrait jamais les scans, qui portent la cle canonique : l'alerte privee
 * d'un utilisateur expose serait perdue. Elle est lue sous la cle canonique, ses faits valides
 * inchanges. Si la fiche canonique est aussi sauvegardee, elle prime et l'autre n'est pas lue ;
 * une seule fiche par chaine. Lecture seulement : rien n'est reecrit dans le cache.
 */
export function withCanonicalKeys(records: ChainLifecycleRecord[]): ChainLifecycleRecord[] {
  const canonical = new Map(VERIFIED_LIFECYCLE_REGISTRY.map((r) => [r.chainId, r.chainKey]));
  const taken = new Set(records.map((r) => r.chainKey));
  const out: ChainLifecycleRecord[] = [];
  for (const rec of records) {
    const key = canonical.get(rec.chainId);
    if (!key || key === rec.chainKey) { out.push(rec); continue; }
    if (taken.has(key)) continue;
    taken.add(key);
    out.push({ ...rec, chainKey: key });
  }
  return out;
}
/**
 * Un registre sauvegarde ne porte que des fiches figees a leur validation : une chaine
 * absente (ajoutee ensuite au registre embarque, ou jamais validee par l'administration) y
 * manquerait pour toujours. On ajoute les fiches embarquees absentes, sans jamais toucher a
 * une fiche sauvegardee : pour une chaine deja presente (meme cle ou meme identifiant), la
 * version validee par l'administration prime, y compris ses dates. Les fiches ajoutees ici
 * ne sont pas ecrites par la route d'administration : elles suivent le code.
 */
export function withEmbeddedAdditions(records: ChainLifecycleRecord[]): ChainLifecycleRecord[] {
  const keys = new Set(records.map((r) => r.chainKey));
  const ids = new Set(records.map((r) => r.chainId));
  const missing = VERIFIED_LIFECYCLE_REGISTRY.filter((r) => !keys.has(r.chainKey) && !ids.has(r.chainId));
  return missing.length ? [...records, ...missing.map((r) => structuredClone(r))] : records;
}

export async function loadRegistry(store: CacheStore): Promise<RegistryState> {
  const saved = await store.get<RegistryState>(SENTINEL_KEYS.registry);
  if (saved && Array.isArray(saved.records) && saved.records.length) return { ...saved, records: withEmbeddedAdditions(withEmbeddedTranslations(withCanonicalKeys(saved.records))) };
  return { version: 1, records: VERIFIED_LIFECYCLE_REGISTRY.map((r) => structuredClone(r)), updatedAt: "2026-11-07T12:30:00Z" };
}

/** Une passe de collecte. Ne leve jamais : les echecs sont consignes dans la sante. */
export async function runSentinelCheck(deps: SentinelDeps): Promise<{ ran: boolean; reason?: string; health?: SentinelHealth }> {
  const now = (deps.now || Date.now)();
  const lockTtl = LOCK_TTL_MS;
  // Jeton propre a cette passe : on ne libere (et on n'ecrit) que si le verrou nous appartient encore.
  const token = `${now}:${randomUUID()}`;
  const got = await deps.store.add(SENTINEL_KEYS.lock, token, lockTtl);
  if (!got) return { ran: false, reason: "LOCKED" };
  const owns = async () => (await deps.store.get<string>(SENTINEL_KEYS.lock)) === token;
  const prevHealth = (await deps.store.get<SentinelHealth>(SENTINEL_KEYS.health)) || null;
  const health: SentinelHealth = { lastRunAt: iso(now), lastSuccessAt: prevHealth?.lastSuccessAt || null, sourcesChecked: 0, sourcesFailed: 0, proposalsCreated: 0, lastError: null };
  try {
    const registry = await loadRegistry(deps.store);
    const sources = (await deps.store.get<Record<string, SourceState>>(SENTINEL_KEYS.sources)) || {};
    const proposals = (await deps.store.get<Proposal[]>(SENTINEL_KEYS.proposals)) || [];
    // Textes a ecrire AVANT l'empreinte (source deja connue qui change) ou APRES (premiere lecture, reprise d'une source sans
    // texte) : ainsi un texte n'est jamais ecrit pour une source absente de l'index, donc jamais orphelin sans retour.
    const snapBefore = new Map<string, SourceSnapshot>();
    const snapAfter = new Map<string, { sourceKey: string; snap: SourceSnapshot }>();
    const t0 = Date.now();
    const fetchText: SentinelFetch = (u) => withDeadline(deps.fetchText(u), FETCH_HARD_MS);
    const liveKeys = new Set<string>();
    const todo = registry.records.flatMap((rec) => Object.entries(rec.sources).filter(([, s]) => s.official).map(([sourceId, src]) => ({ rec, sourceId, src, key: `${rec.chainKey}:${sourceId}` })));
    for (const t of todo) liveKeys.add(t.key);
    // Les sources relevees le plus anciennement (ou jamais) d'abord : budget epuise, aucune n'est ecartee indefiniment.
    todo.sort((a, b) => (sources[a.key]?.checkedAt ?? "").localeCompare(sources[b.key]?.checkedAt ?? ""));
    for (const { rec, sourceId, src, key } of todo) {
      {
        // Budget de temps : la passe reste largement sous le bail du verrou ; le reste est releve a la passe suivante.
        if (Date.now() - t0 > PASS_BUDGET_MS) continue;
        health.sourcesChecked++;
        const post = X_POST.exec(src.url);
        // Adresse corrigee dans la fiche : deux pages differentes ne se comparent pas, la nouvelle fait sa propre base.
        const last = sources[key]?.url === src.url ? sources[key]! : null;
        const prev = last?.sha256 ?? null;
        const failed = (why: Partial<SourceState>) => { health.sourcesFailed++; sources[key] = { url: src.url, sha256: prev, checkedAt: iso(now), status: "CHECK_FAILED", ...(last?.onText ? { onText: true as const } : {}), ...why }; };
        let res: { status: number; text: string };
        try { res = await fetchText(post ? `https://publish.x.com/oembed?omit_script=1&url=${encodeURIComponent(src.url)}` : src.url); }
        catch (e) { failed({ error: e instanceof Error ? e.message.slice(0, 120) : "fetch_failed" }); continue; }
        if (res.status < 200 || res.status >= 300) { failed({ httpStatus: res.status }); continue; }
        if (post) {
          if (isPostEmbed(res.text, post[1]!)) sources[key] = { url: src.url, sha256: null, checkedAt: iso(now), status: "OK", httpStatus: res.status };
          else failed({ httpStatus: res.status, error: "NO_TEXT" });
          continue;
        }
        const snapKey = SENTINEL_KEYS.snap(key);
        // Le dernier texte conserve (meme s'il date d'une passe dont l'empreinte n'a pas pu etre ecrite) reste une version
        // anterieure de CETTE source : base de comparaison valide, qui garde l'extrait d'une fermeture apparue entre-temps.
        const savedSnap = (await deps.store.get<SourceSnapshot>(snapKey)) ?? null;
        const prevText = savedSnap && prev !== null && typeof savedSnap.text === "string" ? savedSnap.text : null;
        const fullText = normalizeSnapshot(res.text, Infinity);
        const newText = fullText.slice(0, SNAPSHOT_MAX);
        if (hasNoText(res.text)) {
          // Le dernier texte lu reste la base ; s'il n'etait que cette coquille, la premiere vraie lecture en fera une.
          failed({ httpStatus: res.status, error: "NO_TEXT", ...(prevText === newText ? { sha256: null } : {}) });
          continue;
        }
        // Seul le texte compte : le code d'une page (jetons, version du site) change a chaque passe. Une empreinte d'avant le
        // 23/12/2026 portait sur le code : cette fois-la, seul le texte conserve (borne) dit si la page a change.
        const h = sha(fullText);
        const changed = last?.onText ? prev !== null && prev !== h : prevText !== null && prevText !== newText;
        sources[key] = { url: src.url, sha256: h, checkedAt: iso(now), status: changed ? "CHANGED" : "OK", httpStatus: res.status, onText: true };
        if (changed && !proposals.some((p) => p.chainKey === rec.chainKey && p.sourceId === sourceId && p.newSha256 === h)) {
          // Traitement automatique : aucune validation humaine requise ; l'analyse locale classe le changement.
          proposals.push({ id: `${key}:${h.slice(0, 12)}`, chainKey: rec.chainKey, sourceId, url: src.url, previousSha256: prev, newSha256: h, detectedAt: iso(now), status: "AUTO_PUBLISHED", kind: "SOURCE_CHANGED", onText: true, analysis: analyzeChange(prevText, newText, now, rec.status !== "ACTIVE" && rec.recoveryAfterShutdown !== "AVAILABLE") });
          health.proposalsCreated++;
        }
        if (changed) snapBefore.set(snapKey, { sha: h, text: newText });
        else if (savedSnap === null || savedSnap.sha !== h) snapAfter.set(snapKey, { sourceKey: key, snap: { sha: h, text: newText } });
      }
    }
    // Veille des annonces : un echec ici ne doit pas faire perdre la collecte des sources du registre,
    // ni fausser la sante (calculee sur les seules sources du registre, source de verite).
    let watchState: WatchStateMap | null = null;
    try {
      const watch = await runAnnouncementWatch(deps.store, fetchText, now, deps.watchSources ?? WATCH_SOURCES);
      health.watchChecked = watch.checked; health.watchFailed = watch.failed;
      for (const p of watch.proposals) if (!proposals.some((x) => x.id === p.id)) { proposals.push(p); health.proposalsCreated++; }
      watchState = watch.state;
    } catch { /* la veille est un plus : le registre reste la source de verite */ }
    // Propositions encore en attente (veille d'annonces, anciennes propositions) : meme traitement automatique.
    for (const p of proposals) {
      if (p.status !== "PENDING_ADMIN_REVIEW" || p.analysis) continue;
      p.analysis = p.kind === "ANNOUNCEMENT_KEYWORD" && p.snippet ? analyzeSnippet(p.snippet, now) : analyzeChange(null, "", now);
      p.status = "AUTO_PUBLISHED";
    }
    // Annonces deja publiees : relues avec le vocabulaire du jour, a leur date de detection. Un passage de notes de version
    // qui ne parle plus d'arret du reseau est retire (une synthese « +N autres passages » reste, ses passages ne sont pas gardes).
    const strictUrls = new Set((deps.watchSources ?? WATCH_SOURCES).filter((w) => w.strict).map((w) => w.url));
    const outdated = new Set<string>();
    for (const p of proposals) {
      if (p.status !== "AUTO_PUBLISHED" || p.kind !== "ANNOUNCEMENT_KEYWORD" || !p.snippet) continue;
      p.analysis = analyzeSnippet(p.snippet, Date.parse(p.detectedAt) || now);
      if (strictUrls.has(p.url) && !p.id.includes(":watch:more:") && keywordSnippets(p.snippet, true).length === 0) outdated.add(p.id);
    }
    // Rien a montrer : publication X (elle ne change pas), ou aucune ligne de difference. Un changement etabli sur le texte reste
    // montre meme sans detail (version precedente perdue, fin d'une page trop longue), sauf simple changement d'ordre des lignes.
    const empty = (p: Proposal) => p.kind !== "ANNOUNCEMENT_KEYWORD" && !!p.analysis && (X_POST.test(p.url)
      || (p.analysis.addedCount + p.analysis.removedCount === 0 && (!p.onText || p.analysis.level === "MINEUR")));
    // Les traitements automatiques expires depuis longtemps sont retires (la liste ne grossit pas sans fin).
    const DECIDED_KEEP_MS = 180 * 86_400_000;
    const kept = proposals.filter((p) => {
      if (outdated.has(p.id)) return false;
      if (p.status === "AUTO_PUBLISHED" && p.analysis) return !empty(p) && Date.parse(p.detectedAt) + 2 * expiryMs(p.analysis.level) >= now;
      if (p.status === "APPROVED" || p.status === "REJECTED") return (Date.parse(p.decidedAt || p.detectedAt) || 0) + DECIDED_KEEP_MS >= now;
      return true;
    });
    proposals.splice(0, proposals.length, ...kept);
    // Sources retirees du registre : leur etat et leur texte conserve sont supprimes (pas de stockage orphelin).
    const orphanKeys = Object.keys(sources).filter((k) => !liveKeys.has(k));
    // Ordre d'ecriture : propositions, puis textes (lies a leur empreinte), puis empreintes. Une panne entre deux etapes
    // fait redetecter le changement a la passe suivante (sans doublon : la proposition porte l'empreinte), jamais le perdre.
    // Passe trop longue (hors stockage) : aucune ecriture, un successeur a pu prendre le relais.
    if (Date.now() - t0 > PASS_MAX_MS) throw new Error("PASS_TOO_LONG");
    if (!(await owns())) throw new Error("LOCK_LOST");
    await deps.store.set(SENTINEL_KEYS.proposals, proposals);
    for (const [k, v] of snapBefore) await deps.store.set(k, v);
    // Le texte est supprime AVANT l'etat de la source : un echec garde l'etat, la purge reprend a la passe suivante.
    for (const k of orphanKeys) { try { await deps.store.delete(SENTINEL_KEYS.snap(k)); delete sources[k]; } catch { /* retente a la passe suivante */ } }
    await deps.store.set(SENTINEL_KEYS.sources, sources);
    // Texte de premiere lecture non ecrit : l'empreinte est annulee pour que la prochaine passe refasse la ligne de base
    // (sinon une fermeture apparue ensuite serait comparee a rien).
    const unsaved: string[] = [];
    let snapshotsFailed = false;
    for (const [k, v] of snapAfter) { try { await deps.store.set(k, v.snap); } catch { unsaved.push(v.sourceKey); } }
    if (unsaved.length) {
      snapshotsFailed = true;
      for (const key of unsaved) if (sources[key]) sources[key] = { ...sources[key]!, sha256: null };
      await deps.store.set(SENTINEL_KEYS.sources, sources);
    }
    // L'etat « deja vu » n'est ecrit qu'apres les propositions : une panne de stockage ne perd pas une annonce.
    if (watchState) await saveWatchState(deps.store, watchState);
    // Succes = au moins une source officielle relue ; tout en echec n est pas un succes.
    // Un texte qui ne peut plus etre conserve prive la comparaison de base : pas de succes, la supervision finit par alerter.
    if (snapshotsFailed) health.lastError = "SNAPSHOT_WRITE_FAILED";
    else if (health.sourcesChecked > 0 && health.sourcesFailed < health.sourcesChecked) health.lastSuccessAt = iso(now);
    else health.lastError = "ALL_SOURCES_FAILED";
  } catch (e) {
    health.lastError = e instanceof Error ? e.message.slice(0, 160) : "unknown_error";
  } finally {
    // Une passe qui a perdu son verrou n'ecrase ni la sante ni le verrou de son successeur.
    try { if (await owns()) await deps.store.set(SENTINEL_KEYS.health, health); } catch { /* sante inchangee */ }
    try { await releaseLock(deps.store, token); } catch { /* le TTL libere le verrou */ }
  }
  return { ran: true, health };
}

/** Planification serveur (aucune session utilisateur requise). */
export function startSentinelScheduler(deps: SentinelDeps, log: { warn: (o: unknown, m?: string) => void }, initialDelayMs = 60_000): { stop: () => void } {
  const interval = deps.intervalMs || 6 * 3600 * 1000;
  const tick = () => { runSentinelCheck(deps).catch((e) => log.warn({ err: e instanceof Error ? e.message : String(e) }, "sentinel check failed")); };
  const first = setTimeout(tick, initialDelayMs); first.unref?.();
  const every = setInterval(tick, interval); every.unref?.();
  return { stop: () => { clearTimeout(first); clearInterval(every); } };
}

export interface SentinelPluginOptions extends SentinelDeps {
  isAdmin: (req: FastifyRequest) => boolean;
  /** Identifiant de l utilisateur authentifie, ou null. */
  userId: (req: FastifyRequest) => string | null;
  /** Expositions de l utilisateur, construites depuis ses scans (exposuresFromScans). */
  exposuresFor: (userId: string, chainKeys: string[]) => Promise<ExposureInput[]>;
}

const publicSource = (s: SourceRef) => ({ url: s.url, publisher: s.publisher, publisherEn: s.publisherEn ?? null, official: s.official });

/**
 * Guide « Comment recuperer mes fonds » de la fiche, sources resolues ; null si la chaine n'en a pas
 * ou si la fiche a change d'etat de recuperation depuis la redaction du guide (recoveryGuideFor).
 */
function publicRecoveryGuide(rec: ChainLifecycleRecord) {
  const g = recoveryGuideFor(rec);
  if (!g) return null;
  // Une source citee mais absente : le guide entier est ecarte, jamais servi ampute en silence.
  const cited = [...g.links.map((l) => l.sourceId), ...[...g.steps, ...(g.eligibility ?? []), ...(g.feesAndRisks ?? [])].flatMap((x) => x.sourceIds), ...(g.opensAt?.sourceIds ?? [])];
  if (!cited.every((id) => Object.prototype.hasOwnProperty.call(g.sources, id))) return null;
  const src = (ids: string[]) => ids.map((id) => g.sources[id]).filter(Boolean).map((s) => publicSource(s!));
  const items = (xs: RecoveryGuideItem[] | undefined) => (xs ?? []).map((x) => ({ fr: x.fr, en: x.en, sources: src(x.sourceIds) }));
  return {
    links: g.links.filter((l) => g.sources[l.sourceId]).map((l) => ({ ...publicSource(g.sources[l.sourceId]!), labelFr: l.labelFr, labelEn: l.labelEn })),
    steps: items(g.steps), eligibility: items(g.eligibility), feesAndRisks: items(g.feesAndRisks),
    opensAt: g.opensAt ? { at: g.opensAt.at, approximate: g.opensAt.approximate === true, labelFr: g.opensAt.labelFr ?? null, labelEn: g.opensAt.labelEn ?? null, sources: src(g.opensAt.sourceIds) } : null,
    verifiedAt: g.verifiedAt,
  };
}

function publicChainView(rec: ChainLifecycleRecord, nowMs: number) {
  return {
    chainKey: rec.chainKey, chainId: rec.chainId, name: rec.name, status: rec.status, successorChainId: rec.successorChainId ?? null,
    recoveryAfterShutdown: rec.recoveryAfterShutdown, recoveryNote: rec.recoveryNote ?? null, recoveryNoteEn: rec.recoveryNoteEn ?? null, lastVerifiedAt: rec.lastVerifiedAt,
    deadlines: rec.deadlines.map((d) => ({
      kind: d.kind, at: d.at, approximate: d.approximate === true, assets: d.assets ?? null, countdownMs: Date.parse(d.at) - nowMs,
      sources: d.sourceIds.map((id) => rec.sources[id]).filter(Boolean).map((s) => ({ url: s!.url, publisher: s!.publisher, publisherEn: s!.publisherEn ?? null, official: s!.official })),
    })),
    // Toutes les sources de la fiche, y compris celles qui ne portent aucune echeance (reseau suspendu, recuperation).
    sources: Object.values(rec.sources).map((s) => ({ url: s.url, publisher: s.publisher, publisherEn: s.publisherEn ?? null, official: s.official })),
    recoveryGuide: publicRecoveryGuide(rec),
  };
}

/**
 * Changements officiels affichables, par chaine du registre et pour les chaines surveillees HORS registre
 * (annonces d'une source de veille sans fiche) : meme calcul pour la page publique et le compteur de sante.
 */
export function officialChangesView(reg: RegistryState, proposals: readonly Proposal[], watch: readonly WatchSource[], nowMs: number) {
  const perChain = new Map<string, ReturnType<typeof publicOfficialChanges>>();
  for (const r of reg.records) {
    const allowed = new Set<string>([...Object.values(r.sources).filter((x) => x.official).map((x) => x.url), ...watch.filter((w) => w.chainKey === r.chainKey).map((w) => w.url)]);
    perChain.set(r.chainKey, publicOfficialChanges(proposals.filter((p) => p.chainKey === r.chainKey), allowed, r.lastVerifiedAt, nowMs));
  }
  const known = new Set(reg.records.map((r) => r.chainKey));
  const extra: { chainKey: string; name: string; officialChanges: ReturnType<typeof publicOfficialChanges> }[] = [];
  for (const key of new Set(watch.map((w) => w.chainKey))) {
    if (known.has(key)) continue;
    const mine = watch.filter((w) => w.chainKey === key);
    const changes = publicOfficialChanges(proposals.filter((p) => p.chainKey === key), new Set(mine.map((w) => w.url)), "", nowMs);
    if (changes.length) extra.push({ chainKey: key, name: mine[0]!.publisher, officialChanges: changes });
  }
  return { perChain, extra };
}

export async function sentinelPlugin(app: FastifyInstance, opts: SentinelPluginOptions) {
  const now = () => (opts.now || Date.now)();
  const interval = opts.intervalMs || 6 * 3600 * 1000;

  app.get("/api/sentinel/chains", async () => {
    const reg = await loadRegistry(opts.store);
    const n = now();
    let proposals: Proposal[] = [];
    try { proposals = (await opts.store.get<Proposal[]>(SENTINEL_KEYS.proposals)) || []; } catch { /* pas de bandeau, jamais d'erreur */ }
    const view = officialChangesView(reg, proposals, opts.watchSources ?? WATCH_SOURCES, n);
    const chains = reg.records.map((r) => ({ ...publicChainView(r, n), officialChanges: view.perChain.get(r.chainKey) ?? [] }));
    // Alertes publiques evaluees SANS portefeuille : exposition masquee.
    const alerts = reg.records.map((r) => evaluateChain(r, [], n)).filter((a): a is SentinelAlert => !!a).map(toPublicAlert);
    return { version: reg.version, generatedAt: iso(n), chains, alerts, extraOfficialChanges: view.extra };
  });

  app.get("/api/sentinel/health", async () => {
    const h = (await opts.store.get<SentinelHealth>(SENTINEL_KEYS.health)) || null;
    const n = now();
    const stale = monitorHealthAlert(h?.lastSuccessAt ? Date.parse(h.lastSuccessAt) : null, n, interval);
    // Relais d'alerte : nombre seul (jamais de chaine, d'extrait ni d'URL) de propositions d'annonces a valider ;
    // le detail reste reserve a l'administrateur. Null = decompte indisponible (jamais « 0 » par defaut).
    let announcementsPending: number | null = null;
    let vigilanceOpen: number | null = null;
    try { announcementsPending = ((await opts.store.get<Proposal[]>(SENTINEL_KEYS.proposals)) || []).filter((p) => p.kind === "ANNOUNCEMENT_KEYWORD" && p.status === "PENDING_ADMIN_REVIEW").length; } catch { /* inconnu */ }
    // Vigilances traitees automatiquement, non expirees et non couvertes par une fiche validee : nombre seul.
    try {
      // Meme calcul que l'affichage public : une vigilance non servie (source hors fiche, expiree, couverte) n'est pas comptee.
      const reg = await loadRegistry(opts.store);
      const all = (await opts.store.get<Proposal[]>(SENTINEL_KEYS.proposals)) || [];
      const view = officialChangesView(reg, all, opts.watchSources ?? WATCH_SOURCES, n);
      vigilanceOpen = [...view.perChain.values(), ...view.extra.map((e) => e.officialChanges)].reduce((sum, l) => sum + l.filter((c) => c.level === "VIGILANCE").length, 0);
    } catch { /* inconnu */ }
    return { lastRunAt: h?.lastRunAt ?? null, lastSuccessAt: h?.lastSuccessAt ?? null, sourcesChecked: h?.sourcesChecked ?? 0, sourcesFailed: h?.sourcesFailed ?? 0, watchChecked: h?.watchChecked ?? 0, watchFailed: h?.watchFailed ?? 0, announcementsPending, vigilanceOpen, monitoring: stale ? { status: "STALE", severity: stale.severity } : { status: "OK" } };
  });

  app.get("/api/sentinel/alerts", async (req, reply) => {
    const uid = opts.userId(req);
    if (!uid) return reply.code(401).send({ error: "not_authenticated" });
    const reg = await loadRegistry(opts.store);
    const n = now();
    const exposures = await opts.exposuresFor(uid, reg.records.map((r) => r.chainKey));
    const alerts = reg.records.map((r) => evaluateChain(r, exposures.filter((e) => e.chainKey === r.chainKey), n)).filter((a): a is SentinelAlert => !!a);
    const h = (await opts.store.get<SentinelHealth>(SENTINEL_KEYS.health)) || null;
    const healthAlert = monitorHealthAlert(h?.lastSuccessAt ? Date.parse(h.lastSuccessAt) : null, n, interval);
    if (healthAlert) alerts.push(healthAlert);
    const previous = (await opts.store.get<SentinelAlert[]>(SENTINEL_KEYS.alerts(uid))) || [];
    const diff = diffAlerts(previous, alerts);
    await opts.store.set(SENTINEL_KEYS.alerts(uid), alerts);
    if (diff.added.length || diff.deadlineChanged.length || diff.resolved.length) {
      const hist = (await opts.store.get<unknown[]>(SENTINEL_KEYS.history(uid))) || [];
      hist.push({ at: iso(n), added: diff.added.map((a) => a.id), deadlineChanged: diff.deadlineChanged.map((a) => a.id), resolved: diff.resolved });
      await opts.store.set(SENTINEL_KEYS.history(uid), hist.slice(-200));
    }
    const acks = new Set((await opts.store.get<string[]>(SENTINEL_KEYS.acks(uid))) || []);
    const pending = pendingNotifications(alerts, acks).map((a) => a.id);
    return { generatedAt: iso(n), alerts: alerts.map((a) => ({ ...a, acknowledged: acks.has(a.id) })), pendingNotificationIds: pending, changes: { added: diff.added.length, deadlineChanged: diff.deadlineChanged.length, resolved: diff.resolved.length } };
  });

  app.post<{ Params: { id: string } }>("/api/sentinel/alerts/:id/ack", async (req, reply) => {
    const uid = opts.userId(req);
    if (!uid) return reply.code(401).send({ error: "not_authenticated" });
    const id = decodeURIComponent(req.params.id);
    const current = (await opts.store.get<SentinelAlert[]>(SENTINEL_KEYS.alerts(uid))) || [];
    if (!current.some((a) => a.id === id)) return reply.code(404).send({ error: "unknown_alert" });
    const acks = new Set((await opts.store.get<string[]>(SENTINEL_KEYS.acks(uid))) || []);
    acks.add(id);
    await opts.store.set(SENTINEL_KEYS.acks(uid), Array.from(acks).slice(-500));
    return { ok: true, id };
  });

  app.get<{ Querystring: { limit?: string } }>("/api/sentinel/history", async (req, reply) => {
    const uid = opts.userId(req);
    if (!uid) return reply.code(401).send({ error: "not_authenticated" });
    const hist = (await opts.store.get<unknown[]>(SENTINEL_KEYS.history(uid))) || [];
    return { history: hist.slice(-Math.min(200, Math.max(1, Number(req.query.limit) || 50))) };
  });

  // --- Administration ---
  app.get("/api/admin/sentinel/proposals", async (req, reply) => {
    if (!opts.isAdmin(req)) return reply.code(401).send({ error: "unauthorized" });
    reply.header("Cache-Control", "no-store");
    return { proposals: (await opts.store.get<Proposal[]>(SENTINEL_KEYS.proposals)) || [], sources: (await opts.store.get<Record<string, SourceState>>(SENTINEL_KEYS.sources)) || {} };
  });

  app.post<{ Params: { id: string }; Body: { decision?: string; record?: ChainLifecycleRecord; note?: string } }>("/api/admin/sentinel/proposals/:id", async (req, reply) => {
    if (!opts.isAdmin(req)) return reply.code(401).send({ error: "unauthorized" });
    // Meme verrou que la collecte : une decision ne se melange jamais a une passe qui reecrit la liste.
    const token = `${now()}:${randomUUID()}`;
    const got = await opts.store.add(SENTINEL_KEYS.lock, token, LOCK_TTL_MS);
    if (!got) return reply.code(409).send({ error: "busy" });
    try {
      return await decideProposal(req, reply, async () => (await opts.store.get<string>(SENTINEL_KEYS.lock)) === token);
    } finally {
      try { await releaseLock(opts.store, token); } catch { /* le TTL libere le verrou */ }
    }
  });

  const decideProposal = async (req: FastifyRequest<{ Params: { id: string }; Body: { decision?: string; record?: ChainLifecycleRecord; note?: string } }>, reply: FastifyReply, owns: () => Promise<boolean>) => {
    const id = decodeURIComponent(req.params.id);
    const proposals = (await opts.store.get<Proposal[]>(SENTINEL_KEYS.proposals)) || [];
    const p = proposals.find((x) => x.id === id);
    if (!p) return reply.code(404).send({ error: "unknown_proposal" });
    if (p.status !== "PENDING_ADMIN_REVIEW" && p.status !== "AUTO_PUBLISHED") return reply.code(409).send({ error: "already_decided" });
    const decision = req.body?.decision;
    if (decision !== "APPROVED" && decision !== "REJECTED") return reply.code(400).send({ error: "invalid_decision" });
    if (decision === "APPROVED") {
      const rec = req.body?.record;
      // Validation minimale : meme chaine, dates ISO valides, au moins une source officielle par echeance.
      if (!rec || rec.chainKey !== p.chainKey || typeof rec.name !== "string" || !rec.name || !isChainId(rec.chainId) || !(LIFECYCLE_STATUSES as readonly string[]).includes(rec.status) || !["AVAILABLE", "PLANNED", "NOT_AVAILABLE", "UNKNOWN"].includes(rec.recoveryAfterShutdown) || !Array.isArray(rec.deadlines) || rec.deadlines.length === 0 || !rec.sources || typeof rec.sources !== "object" || rec.deadlines.some((d) => !Number.isFinite(Date.parse(d.at)) || !d.sourceIds?.some((s) => rec.sources?.[s]?.official))) {
        return reply.code(400).send({ error: "invalid_record" });
      }
      // Revue securite M1 (2026-11-08) : toute URL de source doit etre https et publique (anti-SSRF au stockage,
      // URL rendue aux visiteurs et relue par la collecte). Une URL malformee ou interne est refusee.
      const badSource = Object.values(rec.sources || {}).some((src) => {
        const u = String((src && src.url) || "");
        return !u.startsWith("https://") || !isPublicHttp(u);
      });
      if (badSource) return reply.code(400).send({ error: "invalid_source_url" });
      const reg = await loadRegistry(opts.store);
      // Seules les fiches deja sauvegardees et la fiche approuvee sont ecrites. Une fiche lue du registre
      // embarque (jamais validee ici) reste lue du code : une correction livree dans le code l'atteint encore.
      if (!(await owns())) return reply.code(409).send({ error: "busy" });
      const saved = await opts.store.get<RegistryState>(SENTINEL_KEYS.registry);
      const kept = (saved && Array.isArray(saved.records) ? saved.records : []).filter((r) => r.chainKey !== rec.chainKey);
      await opts.store.set(SENTINEL_KEYS.registry, { version: reg.version + 1, records: [...kept, { ...rec, lastVerifiedAt: iso(now()) }], updatedAt: iso(now()) });
    }
    if (!(await owns())) return reply.code(409).send({ error: "busy" });
    p.status = decision; p.decidedAt = iso(now()); p.note = req.body?.note?.slice(0, 500);
    await opts.store.set(SENTINEL_KEYS.proposals, proposals);
    return { ok: true, proposal: p };
  };
}
