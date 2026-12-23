import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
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

const SYMBOL = /^[A-Za-z0-9][A-Za-z0-9.$_:-]{0,18}$/; // « : » pour la forme PLACE:TICKER (EPA:MC)
const MAX_BYTES = 150 * 1024;
const FETCH_TIMEOUT_MS = 5_000;
const BYTES_TTL_MS = 7 * 24 * 3600_000;
/** Room for every logo of the rankings (a few KB each): otherwise a full round of them empties the memory again and again. */
const BYTES_MAX_TOTAL = 64 * 1024 * 1024;
const FAILURE_TTL_MS = 60_000; // un rate passager de l'amont ne prive pas les pages de logo plus d'une minute
const INDEX_TTL_MS = 10 * 60_000;
const WARM_RETRY_MS = 30_000;
const WARM_TIMEOUT_MS = 20_000;
const FAILURES_MAX_ENTRIES = 2_000;
const MAX_CONCURRENT_FETCHES = 6;
const MAX_WAITING_FETCHES = 400;
const QUEUE_WAIT_MS = 10_000;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** `BTC.png` -> `BTC` ; refuse tout ce qui n'est pas un symbole plausible suivi de `.png`. */
export function parseLogoFile(file: unknown): string | null {
  if (typeof file !== "string" || !file.toLowerCase().endsWith(".png")) return null;
  const symbol = file.slice(0, -4);
  return SYMBOL.test(symbol) ? symbol.toUpperCase() : null;
}

/** Symbole (majuscules) -> adresse source, le mieux classe l'emporte quand plusieurs actifs partagent un symbole. */
export function buildLogoIndex(rows: readonly LogoRow[], kind?: LogoKind): Map<string, string> {
  type Tier = Map<string, { rank: number; url: string }>;
  const exact: Tier = new Map(); // symbole du classement, ex. MC, SWX:NESN, EPA:MC
  const stems: Tier = new Map(); // nom de fichier CMC : NESN.SW, MC.PA, 1398.HK
  const bare: Tier = new Map(); // ticker nu apres la place : NESN pour SWX:NESN
  const put = (m: Tier, raw: string, row: LogoRow, url: string) => {
    const key = raw.trim().toUpperCase();
    if (!SYMBOL.test(key)) return;
    const prev = m.get(key);
    if (!prev || row.rank < prev.rank) m.set(key, { rank: row.rank, url });
  };
  for (const row of rows) {
    if (typeof row.symbol !== "string" || typeof row.logoUrl !== "string" || !row.logoUrl) continue;
    if (kind && !isAllowedLogoUrl(row.logoUrl, kind)) continue; // une adresse hors liste blanche ne masque pas un homonyme valide
    const url = row.logoUrl;
    put(exact, row.symbol, row, url);
    if (kind === "stock") {
      const stem = /\/([A-Za-z0-9.%_-]{1,40})\.png$/.exec(new URL(url).pathname)?.[1];
      if (stem) { try { put(stems, decodeURIComponent(stem), row, url); } catch { /* pourcentage mal forme : pas d'alias */ } }
      const colon = row.symbol.indexOf(":");
      if (colon > 0) put(bare, row.symbol.slice(colon + 1), row, url);
    }
  }
  // Priorite : un symbole exact l'emporte toujours, quel que soit son rang, sur un alias de fichier,
  // lui-meme prioritaire sur le ticker nu.
  const merged = new Map<string, string>([...exact].map(([k, v]) => [k, v.url]));
  for (const tier of [stems, bare]) for (const [k, v] of tier) if (!merged.has(k)) merged.set(k, v.url);
  return merged;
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

const MAX_DIMENSION = 512;

/**
 * PNG exploitable : signature, suite de blocs bien formes (longueur coherente) qui commence par un IHDR de 13 octets
 * aux dimensions raisonnables, contient au moins un IDAT et se termine exactement par IEND. La somme de controle de
 * CHAQUE bloc est verifiee, et les donnees d'image (IDAT) doivent se decompresser (zlib) en exactement la taille attendue
 * pour une image non entrelacee : un fichier tronque, corrompu, indecodable ou geant est refuse.
 */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const ALLOWED_DEPTHS: Record<number, number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };

export function isCompletePng(buf: Buffer): boolean {
  if (buf.length < 8 + 25 + 12 || !buf.subarray(0, 8).equals(PNG_MAGIC)) return false;
  let pos = 8; let first = true; let expected = -1; let rowBytes = 1; let colorType = -1; let palette = false;
  const idats: Buffer[] = [];
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const next = pos + 12 + len;
    if (next > buf.length) return false;
    const type = buf.subarray(pos + 4, pos + 8);
    if (buf.readUInt32BE(next - 4) !== crc32(buf.subarray(pos + 4, next - 4))) return false;
    const name = type.toString("latin1");
    if (first) {
      if (name !== "IHDR" || len !== 13) return false;
      const w = buf.readUInt32BE(pos + 8); const h = buf.readUInt32BE(pos + 12);
      if (w < 1 || h < 1 || w > MAX_DIMENSION || h > MAX_DIMENSION) return false;
      const depth = buf[pos + 16]!; colorType = buf[pos + 17]!;
      const channels = CHANNELS[colorType];
      if (channels === undefined || !ALLOWED_DEPTHS[colorType]!.includes(depth)) return false; // combinaisons de la norme seulement
      // Compression, filtrage et entrelace : seule la methode 0 / 0 / non entrelace est prise en charge (Adam7 refuse).
      if (buf[pos + 18] !== 0 || buf[pos + 19] !== 0 || buf[pos + 20] !== 0) return false;
      rowBytes = 1 + Math.ceil((w * channels * depth) / 8);
      expected = h * rowBytes;
      first = false;
    } else if (name === "PLTE") palette = true;
    else if (name === "IDAT") idats.push(buf.subarray(pos + 8, pos + 8 + len));
    else if (name === "IEND") {
      if (len !== 0 || idats.length === 0 || next !== buf.length || (colorType === 3 && !palette)) return false; // image indexee : palette obligatoire
      try {
        const raw = inflateSync(Buffer.concat(idats), { maxOutputLength: 4 * 1024 * 1024 });
        if (raw.length !== expected) return false;
        for (let i = 0; i < raw.length; i += rowBytes) if (raw[i]! > 4) return false; // chaque ligne commence par un type de filtre 0..4
        return true;
      } catch { return false; }
    }
    pos = next;
  }
  return false;
}

/** Telecharge un logo : PNG exploitable, au plus MAX_BYTES lus (lecture en flux, coupee au depassement), sans redirection ; null au moindre ecart. */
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
  /**
   * Lignes du classement public pour ce type. Appelee SEULEMENT par la minuterie de prechauffage (au demarrage, puis
   * tant qu'un index manque ou a plus de 10 min, avec 30 s d'espacement apres un echec ou une reponse inutilisable) :
   * jamais par une requete de logo.
   */
  loadRows: (kind: LogoKind) => Promise<readonly LogoRow[]>;
  fetchImpl?: FetchLike;
  now?: () => number;
  /** Faux dans les tests : pas de minuterie de prechauffage. */
  autoWarm?: boolean;
  /** Delai d'un prechauffage (tests). */
  warmTimeoutMs?: number;
  /** Periode de la minuterie de prechauffage (tests). */
  warmTickMs?: number;
}

export interface LogoRoutes {
  /** Alimente l'index depuis des lignes deja calculees ailleurs (endpoints publics du classement). */
  feed(kind: LogoKind, rows: readonly LogoRow[]): void;
  /** Prechauffe un index (attend la fin) ; sans effet pendant l'espacement apres un echec. */
  warm(kind: LogoKind): Promise<void>;
}

/** Compteur de telechargements simultanes avec file d'attente bornee et delai d'attente. */
function createLimiter(max: number, maxWaiting: number, waitMs: number) {
  let active = 0;
  const waiting: Array<{ go: () => void; timer: NodeJS.Timeout }> = [];
  return {
    async acquire(): Promise<boolean> {
      if (active < max) { active++; return true; }
      if (waiting.length >= maxWaiting) return false;
      return new Promise<boolean>((resolve) => {
        const entry = { go: () => { clearTimeout(entry.timer); active++; resolve(true); }, timer: setTimeout(() => {
          const i = waiting.indexOf(entry); if (i >= 0) waiting.splice(i, 1); resolve(false);
        }, waitMs) };
        waiting.push(entry);
      });
    },
    release() { active--; waiting.shift()?.go(); },
  };
}

export function registerLogoRoutes(app: FastifyInstance, deps: LogoRouteDeps): LogoRoutes {
  const fetchImpl: FetchLike = deps.fetchImpl ?? ((url, init) => fetch(url, init) as ReturnType<FetchLike>);
  const now = deps.now ?? Date.now;
  const indexes = new Map<LogoKind, { at: number; map: Map<string, string>; peak: number }>();
  const warming = new Map<LogoKind, Promise<void>>();
  const warmFailedAt = new Map<LogoKind, number>();
  const bytes = new Map<string, { at: number; buf: Buffer; etag: string }>();
  let bytesTotal = 0;
  const failures = new Map<string, number>();
  const inflight = new Map<string, Promise<Buffer | "busy" | null>>();
  const limiter = createLimiter(MAX_CONCURRENT_FETCHES, MAX_WAITING_FETCHES, QUEUE_WAIT_MS);

  function feed(kind: LogoKind, rows: readonly LogoRow[]) {
    const map = buildLogoIndex(rows, kind);
    if (map.size === 0) return; // un classement vide (source muette) ne remplace jamais un index existant
    // Un instantane nettement plus petit (reponse partielle) ne remplace pas non plus l'index, et ne rajeunit pas sa date :
    // l'index reste perime, donc le prechauffage retente (espace de 30 s).
    // La comparaison se fait avec le PLUS GRAND instantane accepte (pic), pas avec le precedent : pas de reduction par paliers.
    const prev = indexes.get(kind);
    if (prev && map.size * 2 < prev.peak) return;
    indexes.set(kind, { at: now(), map, peak: Math.max(prev?.peak ?? 0, map.size) });
    warmFailedAt.delete(kind);
  }

  function warm(kind: LogoKind): Promise<void> {
    const running = warming.get(kind);
    if (running) return running;
    const failed = warmFailedAt.get(kind);
    if (failed !== undefined && now() - failed < WARM_RETRY_MS) return Promise.resolve();
    // Un chargement qui depasse le delai est abandonne : son resultat tardif n'est jamais publie (pas d'ecrasement d'un index plus recent).
    let abandoned = false;
    let timer: NodeJS.Timeout | undefined;
    const job = Promise.race([
      Promise.resolve().then(() => deps.loadRows(kind)).then((rows) => { if (!abandoned) feed(kind, rows); }),
      new Promise<void>((_, reject) => { timer = setTimeout(() => { abandoned = true; reject(new Error("warm timeout")); }, deps.warmTimeoutMs ?? WARM_TIMEOUT_MS); }), // efface en fin de tache : pas de unref (sinon un test sans autre handle voit la boucle se vider)
    ]).then(() => { if (!indexes.has(kind)) warmFailedAt.set(kind, now()); }, () => { warmFailedAt.set(kind, now()); })
      .finally(() => { clearTimeout(timer); warming.delete(kind); });
    warming.set(kind, job);
    return job;
  }

  // Seul declencheur de prechauffage (jamais une requete de logo) : au demarrage, puis tant qu'un index manque ou est perime
  // (warm espace lui-meme les essais de 30 s apres un echec).
  if (deps.autoWarm !== false) {
    const tick = () => { for (const k of ["crypto", "stock"] as const) { const i = indexes.get(k); if (!i || now() - i.at >= INDEX_TTL_MS) void warm(k); } };
    const first = setTimeout(tick, deps.warmTickMs ?? 3_000);
    const every = setInterval(tick, deps.warmTickMs ?? WARM_RETRY_MS);
    first.unref(); every.unref();
    app.addHook("onClose", async () => { clearTimeout(first); clearInterval(every); });
  }

  function noteFailure(url: string) {
    const t = now();
    for (const [u, at] of failures) if (t - at >= FAILURE_TTL_MS) failures.delete(u);
    if (failures.size >= FAILURES_MAX_ENTRIES) { const oldest = failures.keys().next().value; if (oldest !== undefined) failures.delete(oldest); }
    failures.set(url, t);
    app.log.warn({ logoSource: url }, "logo refuse ou indisponible"); // signal d'exploitation (adresse publique d'un CDN)
  }

  function remember(url: string, buf: Buffer): Buffer {
    const drop = (key: string) => { bytesTotal -= bytes.get(key)?.buf.length ?? 0; bytes.delete(key); };
    drop(url); // remplacer une copie expiree ne prend pas de place : aucun autre logo n'est evince pour elle
    for (const oldest of bytes.keys()) { if (bytesTotal + buf.length <= BYTES_MAX_TOTAL) break; drop(oldest); }
    bytesTotal += buf.length;
    bytes.set(url, { at: now(), buf, etag: `"${createHash("sha1").update(buf).digest("hex").slice(0, 20)}"` });
    return buf;
  }

  /** Tache partagee par toutes les requetes du meme logo : un seul telechargement, une seule ecriture en memoire. */
  function download(url: string, kind: LogoKind): Promise<Buffer | "busy" | null> {
    let job = inflight.get(url);
    if (!job) {
      job = (async () => {
        if (!(await limiter.acquire())) return "busy"; // file saturee : ce n'est pas un echec du CDN, rien n'est memorise
        try {
          const buf = await fetchLogoBytes(url, kind, fetchImpl);
          if (buf) { failures.delete(url); return remember(url, buf); }
          noteFailure(url);
          return null;
        } finally { limiter.release(); }
      })().finally(() => { inflight.delete(url); });
      inflight.set(url, job);
    }
    return job;
  }

  const sameEtag = (header: string | undefined, etag: string) =>
    typeof header === "string" && header.split(",").some((t) => t.trim().replace(/^W\//, "") === etag);

  app.get<{ Params: { kind: string; file: string } }>("/api/logo/:kind/:file", async (req, reply) => {
    // Images publiques, sans cookie ni identifiant : lisibles (canvas) depuis n'importe quelle origine, par exemple pour mesurer
    // leur luminosite. Un navigateur refuse « * » avec des identifiants : aucune donnee d'utilisateur ne peut etre exposee.
    // Pose ici, apres le plugin CORS global (qui limite les autres routes a une liste d'origines), donc ce reglage prime.
    reply.header("access-control-allow-origin", "*");
    reply.removeHeader("access-control-allow-credentials"); // le plugin global l'active (credentials: true) pour ses origines
    const kind = req.params.kind;
    const symbol = parseLogoFile(req.params.file);
    const notFound = () => reply.code(404).header("cache-control", "public, max-age=300").header("cross-origin-resource-policy", "cross-origin").send({ error: "logo_not_found" });
    if ((kind !== "crypto" && kind !== "stock") || !symbol) return notFound();

    // L'index ne se reconstruit jamais ici : lecture seule (le prechauffage et les endpoints du classement l'alimentent).
    const index = indexes.get(kind);
    if (!index) return reply.code(503).header("retry-after", "5").header("cache-control", "no-store").send({ error: "logo_warming_up" });
    const url = index.map.get(symbol);
    if (!url) return notFound(); // symbole inconnu : reponse immediate, aucun appel sortant

    let entry = bytes.get(url);
    // Une copie expiree reste en memoire : elle est servie si l'amont ne repond pas, jusqu'a un telechargement reussi.
    const stale = entry && now() - entry.at >= BYTES_TTL_MS ? entry : undefined;
    if (stale) entry = undefined;
    if (entry) { bytes.delete(url); bytes.set(url, entry); } // LRU : l'entree consultee devient la plus recente
    let cache = "public, max-age=86400"; // un jour, sans revalidation perimee : le logo d'un symbole change quand le classement bouge
    if (!entry) {
      const failedAt = failures.get(url);
      const buf = failedAt !== undefined && now() - failedAt < FAILURE_TTL_MS ? null : await download(url, kind);
      entry = buf && buf !== "busy" ? bytes.get(url) : undefined;
      if (!entry && stale) { entry = stale; cache = "public, max-age=300"; } // copie expiree, redemandee sous 5 min
      if (!entry && buf === null) return reply.code(502).header("cache-control", "no-store").send({ error: "logo_upstream_unavailable" });
      if (!entry) return reply.code(503).header("retry-after", "2").header("cache-control", "no-store").send({ error: "logo_busy" });
    }

    if (sameEtag(req.headers["if-none-match"], entry.etag)) {
      return reply.code(304).header("etag", entry.etag).header("cache-control", cache).header("cross-origin-resource-policy", "cross-origin").send();
    }
    return reply
      .code(200)
      .header("content-type", "image/png")
      .header("cache-control", cache)
      .header("etag", entry.etag)
      .header("x-content-type-options", "nosniff")
      .header("cross-origin-resource-policy", "cross-origin")
      .send(entry.buf);
  });

  return { feed, warm };
}
