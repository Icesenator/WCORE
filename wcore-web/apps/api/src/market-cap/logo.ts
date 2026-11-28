import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";

// Route publique GET /api/logo/<crypto|stock>/<SYMBOLE>.png : sert le logo d'un actif du classement depuis ce domaine,
// pour qu'un client ne contacte jamais un CDN tiers (la liste de ce qu'il affiche ne sort pas). Sans cookie, sans donnee
// utilisateur. L'adresse source vient UNIQUEMENT du classement en memoire (jamais d'un parametre de la requete), elle est
// re-validee (https, hote de la liste blanche, chemin attendu), sans redirection, avec delai et taille plafonnes.

export type LogoKind = "crypto" | "stock";

/** Ligne minimale du classement public (toCryptoMarketCapRow / toStockMarketCapRow). */
export interface LogoRow { rank: number; symbol: string; logoUrl?: string }

/** Hotes autorises pour l'appel sortant, avec le motif exact du chemin attendu pour chacun. */
const SOURCES: ReadonlyArray<{ host: string; kind: LogoKind; path: RegExp }> = [
  { host: "s2.coinmarketcap.com", kind: "crypto", path: /^\/static\/img\/coins\/(?:64x64|128x128)\/\d{1,9}\.png$/ },
  { host: "companiesmarketcap.com", kind: "stock", path: /^\/img\/company-logos\/(?:64|128)\/[A-Za-z0-9.%_-]{1,40}\.png$/ },
];

const SYMBOL = /^[A-Za-z0-9][A-Za-z0-9.$_-]{0,14}$/;
const MAX_BYTES = 150 * 1024;
const FETCH_TIMEOUT_MS = 5_000;
const BYTES_TTL_MS = 7 * 24 * 3600_000;
const BYTES_MAX_ENTRIES = 800;
const FAILURE_TTL_MS = 5 * 60_000;
const INDEX_TTL_MS = 10 * 60_000;
const INDEX_RETRY_MS = 30_000;
const FAILURES_MAX_ENTRIES = 2_000;
const MAX_CONCURRENT_FETCHES = 6;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** `BTC.png` -> `BTC` ; refuse tout ce qui n'est pas un symbole plausible suivi de `.png`. */
export function parseLogoFile(file: unknown): string | null {
  if (typeof file !== "string" || !file.toLowerCase().endsWith(".png")) return null;
  const symbol = file.slice(0, -4);
  return SYMBOL.test(symbol) ? symbol.toUpperCase() : null;
}

/** Symbole (majuscules) -> adresse source, le mieux classe l'emporte quand plusieurs actifs partagent un symbole. */
export function buildLogoIndex(rows: readonly LogoRow[]): Map<string, string> {
  const best = new Map<string, { rank: number; url: string }>();
  for (const row of rows) {
    if (typeof row.symbol !== "string" || typeof row.logoUrl !== "string" || !row.logoUrl) continue;
    const key = row.symbol.trim().toUpperCase();
    if (!SYMBOL.test(key)) continue;
    const prev = best.get(key);
    if (!prev || row.rank < prev.rank) best.set(key, { rank: row.rank, url: row.logoUrl });
  }
  return new Map([...best].map(([k, v]) => [k, v.url]));
}

/** Vrai seulement pour https + hote de la liste blanche + chemin attendu pour CE type, sans identifiants ni port. */
export function isAllowedLogoUrl(raw: string, kind: LogoKind): boolean {
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== "https:" || u.username || u.password || u.port || u.search || u.hash) return false;
  return SOURCES.some((s) => s.kind === kind && s.host === u.hostname && s.path.test(u.pathname));
}

export interface BodyReader { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<unknown> }
export type FetchLike = (url: string, init: { signal: AbortSignal; redirect: "error"; headers: Record<string, string> }) => Promise<{
  ok: boolean; status: number; headers: { get(name: string): string | null }; body: { getReader(): BodyReader } | null;
}>;

const PNG_IEND = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

/** PNG complet : signature, premier bloc IHDR, et bloc final IEND (un fichier tronque est refuse). */
export function isCompletePng(buf: Buffer): boolean {
  return buf.length >= 8 + 25 + 12 && buf.subarray(0, 8).equals(PNG_MAGIC)
    && buf.subarray(12, 16).toString("latin1") === "IHDR" && buf.subarray(buf.length - 12).equals(PNG_IEND);
}

/** Telecharge un logo : PNG complet, au plus MAX_BYTES lus (lecture en flux, coupee au depassement), sans redirection ; null au moindre ecart. */
export async function fetchLogoBytes(url: string, kind: LogoKind, fetchImpl: FetchLike): Promise<Buffer | null> {
  if (!isAllowedLogoUrl(url, kind)) return null;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  let reader: BodyReader | null = null;
  try {
    const res = await fetchImpl(url, { signal: ctl.signal, redirect: "error", headers: { accept: "image/png" } });
    reader = res.body?.getReader() ?? null;
    if (!res.ok || res.status !== 200 || !reader) return null;
    if (!/^image\/png\b/i.test(res.headers.get("content-type") ?? "")) return null;
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_BYTES) return null;
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_BYTES) return null;
      chunks.push(Buffer.from(value));
    }
    const buf = Buffer.concat(chunks);
    return isCompletePng(buf) ? buf : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    ctl.abort(); // ferme la connexion si le corps n'a pas ete lu jusqu'au bout
    if (reader) void reader.cancel().catch(() => undefined);
  }
}

export interface LogoRouteDeps {
  /** Lignes du classement public pour ce type (deja memoisees par l'appelant ou non : ce module les memoise 10 min). */
  loadRows: (kind: LogoKind) => Promise<readonly LogoRow[]>;
  fetchImpl?: FetchLike;
  now?: () => number;
}

export function registerLogoRoutes(app: FastifyInstance, deps: LogoRouteDeps): void {
  const fetchImpl: FetchLike = deps.fetchImpl ?? ((url, init) => fetch(url, init) as ReturnType<FetchLike>);
  const now = deps.now ?? Date.now;
  const indexes = new Map<LogoKind, { at: number; map: Map<string, string> }>();
  const indexLoading = new Map<LogoKind, Promise<Map<string, string> | null>>();
  const bytes = new Map<string, { at: number; buf: Buffer; etag: string }>();
  const failures = new Map<string, number>();
  const inflight = new Map<string, Promise<Buffer | null>>();

  const indexFailedAt = new Map<LogoKind, number>();
  let active = 0; // telechargements sortants en cours (tous logos confondus)

  async function getIndex(kind: LogoKind): Promise<Map<string, string> | null> {
    const hit = indexes.get(kind);
    if (hit && now() - hit.at < INDEX_TTL_MS) return hit.map;
    // Apres un echec, pas de nouvelle reconstruction du classement avant INDEX_RETRY_MS (ancien index sinon rien).
    const failed = indexFailedAt.get(kind);
    if (failed !== undefined && now() - failed < INDEX_RETRY_MS) return hit?.map ?? null;
    let loading = indexLoading.get(kind);
    if (!loading) {
      loading = deps.loadRows(kind)
        .then((rows) => { const map = buildLogoIndex(rows); indexes.set(kind, { at: now(), map }); indexFailedAt.delete(kind); return map; })
        .catch(() => { indexFailedAt.set(kind, now()); return hit?.map ?? null; }) // classement indisponible : on garde l'ancien index s'il existe
        .finally(() => { indexLoading.delete(kind); });
      indexLoading.set(kind, loading);
    }
    return loading;
  }

  function noteFailure(url: string) {
    const t = now();
    for (const [u, at] of failures) if (t - at >= FAILURE_TTL_MS) failures.delete(u);
    if (failures.size >= FAILURES_MAX_ENTRIES) { const oldest = failures.keys().next().value; if (oldest !== undefined) failures.delete(oldest); }
    failures.set(url, t);
  }

  function remember(url: string, buf: Buffer) {
    if (bytes.size >= BYTES_MAX_ENTRIES) { const oldest = bytes.keys().next().value; if (oldest !== undefined) bytes.delete(oldest); }
    bytes.set(url, { at: now(), buf, etag: `"${createHash("sha1").update(buf).digest("hex").slice(0, 20)}"` });
  }

  app.get<{ Params: { kind: string; file: string } }>("/api/logo/:kind/:file", async (req, reply) => {
    const kind = req.params.kind;
    const symbol = parseLogoFile(req.params.file);
    const notFound = () => reply.code(404).header("cache-control", "public, max-age=300").header("cross-origin-resource-policy", "cross-origin").send({ error: "logo_not_found" });
    if ((kind !== "crypto" && kind !== "stock") || !symbol) return notFound();

    const index = await getIndex(kind);
    if (!index) return reply.code(503).header("cache-control", "no-store").send({ error: "logo_unavailable" });
    const url = index.get(symbol);
    if (!url) return notFound(); // symbole inconnu : reponse immediate, aucun appel sortant

    let entry = bytes.get(url);
    if (entry && now() - entry.at >= BYTES_TTL_MS) { bytes.delete(url); entry = undefined; }
    if (!entry) {
      const failedAt = failures.get(url);
      if (failedAt !== undefined && now() - failedAt < FAILURE_TTL_MS) return reply.code(502).header("cache-control", "no-store").send({ error: "logo_upstream_unavailable" });
      let job = inflight.get(url);
      if (!job) {
        if (active >= MAX_CONCURRENT_FETCHES) return reply.code(503).header("retry-after", "2").header("cache-control", "no-store").send({ error: "logo_busy" });
        active++;
        job = fetchLogoBytes(url, kind, fetchImpl).finally(() => { active--; inflight.delete(url); });
        inflight.set(url, job);
      }
      const buf = await job;
      if (!buf) { noteFailure(url); return reply.code(502).header("cache-control", "no-store").send({ error: "logo_upstream_unavailable" }); }
      failures.delete(url);
      remember(url, buf);
      entry = bytes.get(url);
    }
    if (!entry) return reply.code(502).header("cache-control", "no-store").send({ error: "logo_upstream_unavailable" });

    if (req.headers["if-none-match"] === entry.etag) {
      return reply.code(304).header("etag", entry.etag).header("cache-control", "public, max-age=86400, stale-while-revalidate=604800").header("cross-origin-resource-policy", "cross-origin").send();
    }
    return reply
      .code(200)
      .header("content-type", "image/png")
      // Un jour seulement : un symbole partage entre deux actifs change de logo quand le classement bouge.
      .header("cache-control", "public, max-age=86400, stale-while-revalidate=604800")
      .header("etag", entry.etag)
      .header("x-content-type-options", "nosniff")
      .header("cross-origin-resource-policy", "cross-origin")
      .send(entry.buf);
  });
}
