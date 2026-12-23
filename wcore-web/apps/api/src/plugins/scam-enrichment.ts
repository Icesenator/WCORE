// Scam enrichment loader — reads cached GoPlus verdicts (scam_verdicts), fetches
// missing/expired ones under the SCAN_ENRICHMENT feature flag, persists them and
// logs flagged decisions (scam_scan_logs). Fail-graceful by design: any error
// here must never degrade a scan (spec §2.5).
import { Prisma, type PrismaClient } from "@wcore/db";
import { readBoundedJson } from "@wcore/core";
import type { ScamEnrichment, GoPlusSignal } from "@wcore/shared";
import { safeFetch } from "../lib/safe-http.js";

export type { GoPlusSignal };

const VERDICT_TTL_MS = 30 * 24 * 3600 * 1000; // 30d per spec §2.3
// Short TTL for a provider that does not know the token: asked again daily so a
// token that later lists on GT/GoPlus is re-enriched, without re-querying every
// missing contract on every scan (quota exhaustion loop — incident 2026-09-03).
const MISS_TTL_MS = 24 * 3600 * 1000;
// Past it, no other batch of bytecodes is read: the tokens left are read by the next scan.
const BYTECODE_TIME_BUDGET_MS = 2_000;
const NEXT_NODES_AFTER_MS = 700;
// Past it, the reading no longer waits for its verdicts to be stored: the writes left go on behind it.
const WRITE_TIME_BUDGET_MS = 2_000;

export type ScamEnrichmentLoader =
  (chainId: number, contracts: string[]) => Promise<Map<string, ScamEnrichment>>;

export function isScamEnrichmentEnabled(): boolean {
  return process.env.SCAN_ENRICHMENT === "1";
}

function isEvmAddress(v: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(v);
}

type VerdictRow = {
  address: string;
  verdict: string;
  source: string;
  payload: unknown;
  updatedAt: Date;
};

function normalizePayload(payload: unknown): GoPlusSignal | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const p = payload as Record<string, unknown>;
  if (p.available !== true) return undefined;
  return p as unknown as GoPlusSignal;
}

function normalizeCachedEnrichment(payload: unknown): ScamEnrichment | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const p = payload as Record<string, unknown>;
  // v33+ combined payload.
  if ("goPlus" in p || "gt" in p) {
    const goPlus = normalizePayload(p.goPlus);
    const rawGt = p.gt;
    const gt = rawGt && typeof rawGt === "object" && (rawGt as Record<string, unknown>).available === true
      ? rawGt as ScamEnrichment["gt"]
      : undefined;
    if (!goPlus && !gt) return undefined;
    return { ...(goPlus ? { goPlus } : {}), ...(gt ? { gt } : {}) };
  }
  // Legacy v26-v32 payload: flat GoPlus object.
  const goPlus = normalizePayload(payload);
  return goPlus ? { goPlus } : undefined;
}

/** What is known of a token: the providers' last opinions, and when each last answered, even « unknown ». */
type TokenMemory = ScamEnrichment & { goPlusAt?: number | undefined; gtAt?: number | undefined };

/**
 * A row is dated of GoPlus's answer, GeckoTerminal's own date is in the payload. A row that holds no answer
 * from GoPlus gives it no date: until 2026-12-22 a token it never looked at was stored like one it does not know.
 */
function readMemory(row: VerdictRow | undefined): TokenMemory {
  if (!row) return {};
  const rowAt = new Date(row.updatedAt).getTime();
  const cached = normalizeCachedEnrichment(row.payload);
  const { goPlusUnknown, gtAt } = (row.payload ?? {}) as { goPlusUnknown?: boolean; gtAt?: number };
  return {
    ...cached,
    goPlusAt: cached?.goPlus || goPlusUnknown ? rowAt : undefined,
    gtAt: gtAt ?? (cached?.gt ? rowAt : undefined),
  };
}

function isDue(answeredAt: number | undefined, opinion: unknown, now: number): boolean {
  return answeredAt === undefined || now - answeredAt >= (opinion ? VERDICT_TTL_MS : MISS_TTL_MS);
}

/** GoPlus knows some tokens without having tried to sell them: their bytecode is read too, and they are asked again the next day. */
function tested(v: GoPlusSignal | undefined): boolean {
  return Boolean(v?.available) && v!.isHoneypot !== undefined;
}

export function goPlusWeight(v: GoPlusSignal): number {
  let score = 0;
  if (v.isHoneypot) score += 2;
  if (v.isBlacklisted) score += 1;
  if (v.canTakeBackOwnership) score += 1;
  if (v.slippageModifiable) score += 1;
  if ((v.ownerPercent ?? 0) > 50) score += 2;
  return score;
}

export function classifyGoPlus(v: GoPlusSignal): "clean" | "suspicious" | "scam" {
  const score = goPlusWeight(v);
  if (score >= 6) return "scam";
  if (score >= 2) return "suspicious";
  return "clean";
}

type BytecodeFetcher = (chainId: number, address: string, budget?: AbortSignal) => Promise<string | null>;

/**
 * The bytecode two of the chain's nodes give alike (one, for a chain with a single node): a verdict drawn from it is
 * kept for a month. Empty when they say there is no code there; null when it was not read.
 */
export function createRpcBytecodeFetcher(
  resolveEndpoints: (chainId: number) => string[],
): BytecodeFetcher {
  return async (chainId, address, budget) => {
    const endpoints = resolveEndpoints(chainId).slice(0, 4);
    const signal = AbortSignal.any([AbortSignal.timeout(4_000), ...(budget ? [budget] : [])]);
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getCode", params: [address, "latest"] });
    const read = async (url: string): Promise<string | null> => {
      try {
        const res = await safeFetch(url, { method: "POST", headers: { "content-type": "application/json" }, body, signal });
        if (!res.ok) return null;
        const hex = String((await readBoundedJson(res, 2 * 1024 * 1024) as { result?: unknown }).result ?? "");
        return /^0x[0-9a-fA-F]*$/.test(hex) ? Buffer.from(hex.slice(2), "hex").toString("latin1") : null;
      } catch { return null; }
    };
    const needed = Math.min(2, endpoints.length);
    const answers: string[] = [];
    return new Promise((resolve) => {
      const stop = (value: string | null) => { clearTimeout(next); resolve(value); };
      const ask = async (urls: string[]) => {
        await Promise.all(urls.map(async (url) => {
          const answer = await read(url);
          if (answer !== null && answers.push(answer) && answers.filter((other) => other === answer).length >= needed) stop(answer);
        }));
      };
      const first = ask(endpoints.slice(0, 2));
      let others: Promise<void> | undefined;
      const askOthers = () => (others ??= signal.aborted ? Promise.resolve() : ask(endpoints.slice(2)));
      // A silent node does not use up the time of the next ones.
      const next = setTimeout(askOthers, NEXT_NODES_AFTER_MS);
      void first.then(() => (answers.some((a) => answers.filter((other) => other === a).length >= needed) ? undefined : askOthers())).then(() => stop(null));
    });
  };
}

export interface ScamEnrichmentDeps {
  prisma: PrismaClient;
  warn?: (msg: string) => void;
  bytecodeFetcher?: BytecodeFetcher;
}

export function classifyMaliciousBytecode(ascii: string): GoPlusSignal | null {
  const lower = ascii.toLowerCase();
  const blacklistAt = lower.indexOf("blacklisted address");
  const blacklistPluralAt = lower.indexOf("blacklisted addresses");
  const antiSellAt = Math.max(blacklistAt, blacklistPluralAt);
  const antiSell = antiSellAt >= 0 && lower.slice(antiSellAt, antiSellAt + 160).includes("sell tokens");
  const phantom = lower.includes("invalid phantom amount")
    || lower.includes("exceeds phantom balance");
  if (!antiSell || !phantom) return null;
  return {
    available: true,
    isHoneypot: true,
    isBlacklisted: true,
    canTakeBackOwnership: true,
    isOpenSource: false,
    isInDex: false,
  };
}

export function createScamEnrichmentLoader(deps: ScamEnrichmentDeps): ScamEnrichmentLoader {
  const { prisma, warn, bytecodeFetcher } = deps;

  // Tokens a provider was asked for in vain, the oldest first. They are asked last: at the head of
  // the list, they would spend the pass at every scan and the tokens behind would never be asked.
  const inVain = { goPlus: new Set<string>(), gt: new Set<string>() };
  const inVainLast = (tokens: Set<string>, chainId: number, addresses: string[]): string[] => {
    const rank = new Map([...tokens].map((key, i) => [key, i + 1]));
    const of = (a: string): number => rank.get(`${chainId}:${a}`) ?? 0;
    return [...addresses].sort((a, b) => of(a) - of(b));
  };
  const noteInVain = (tokens: Set<string>, chainId: number, failed: Set<string>): void => {
    for (const a of failed) {
      tokens.delete(`${chainId}:${a}`);
      tokens.add(`${chainId}:${a}`);
    }
  };

  // Tokens whose bytecode was read and found harmless: it does not change.
  const harmless = new Set<string>();
  /** What the bytecode tells of each token; one missing from the result was not read in time. */
  const readBytecodes = async (chainId: number, addresses: string[]): Promise<Map<string, GoPlusSignal | null>> => {
    const isHarmless = (a: string): boolean => harmless.has(`${chainId}:${a}`);
    const read = new Map<string, GoPlusSignal | null>(addresses.filter(isHarmless).map((a) => [a, null]));
    const toRead = addresses.filter((a) => !isHarmless(a));
    const deadline = Date.now() + BYTECODE_TIME_BUDGET_MS;
    const budget = AbortSignal.timeout(BYTECODE_TIME_BUDGET_MS);
    for (let i = 0; i < toRead.length && Date.now() < deadline; i += 8) {
      await Promise.all(toRead.slice(i, i + 8).map(async (a) => {
        const ascii = bytecodeFetcher ? await bytecodeFetcher(chainId, a, budget).catch(() => null) : "";
        // Not read: left out, so that the token is asked again at the next scan.
        if (typeof ascii !== "string") return;
        const malicious = classifyMaliciousBytecode(ascii);
        if (ascii && !malicious) harmless.add(`${chainId}:${a}`);
        read.set(a, malicious);
      }));
    }
    return read;
  };

  return async (chainId: number, contracts: string[]): Promise<Map<string, ScamEnrichment>> => {
    const out = new Map<string, ScamEnrichment>();
    try {
      if (!isScamEnrichmentEnabled() || !Number.isFinite(chainId) || chainId <= 0 || contracts.length === 0) {
        return out;
      }
      const { fetchGoPlusVerdicts, fetchGtVerdicts, gtNetworkForChain } = await import("@wcore/core");
      const gtSupported = Boolean(gtNetworkForChain(chainId));
      const addrs = [...new Set(contracts.map((c) => c.toLowerCase()))].filter(isEvmAddress);
      if (addrs.length === 0) return out;

      let rows: VerdictRow[] = [];
      try {
        rows = await prisma.scamVerdict.findMany({ where: { chainId, address: { in: addrs } } });
      } catch (e) {
        warn?.(`scam-verdicts read failed: ${(e as Error).message}`);
      }

      const known = new Map(rows.map((r) => [r.address.toLowerCase(), r]));

      const now = Date.now();
      const memory = new Map<string, TokenMemory>();
      for (const a of addrs) {
        const row = known.get(a);
        // Admin verdicts are deliberate: they never expire and are applied as-is.
        if (row?.source === "admin") out.set(a, {});
        else memory.set(a, readMemory(row));
      }
      const dueGoPlus = [...memory].filter(([, m]) => isDue(m.goPlusAt, tested(m.goPlus), now)).map(([a]) => a);
      const dueGt = gtSupported ? [...memory].filter(([, m]) => isDue(m.gtAt, m.gt, now)).map(([a]) => a) : [];

      const askGoPlus = async () => {
        const verdicts = await fetchGoPlusVerdicts(chainId, inVainLast(inVain.goPlus, chainId, dueGoPlus));
        noteInVain(inVain.goPlus, chainId, verdicts.failed);
        const noOpinion = dueGoPlus.filter((a) => !tested(verdicts.get(a)));
        // First the tokens GoPlus answered for: this reading settles them.
        const bytecodes = await readBytecodes(chainId, [
          ...noOpinion.filter((a) => verdicts.answered.has(a)),
          ...noOpinion.filter((a) => !verdicts.answered.has(a)),
        ]);
        return { verdicts, bytecodes };
      };
      const [{ verdicts, bytecodes }, gtVerdicts] = await Promise.all([
        askGoPlus(),
        fetchGtVerdicts(chainId, inVainLast(inVain.gt, chainId, dueGt)),
      ]);
      noteInVain(inVain.gt, chainId, gtVerdicts.failed);

      const toStore: Array<{ address: string; row: Omit<VerdictRow, "address" | "payload"> & { payload: object } }> = [];
      for (const [address, before] of memory) {
        const verdict = verdicts.get(address);
        const bytecode = bytecodes.get(address);
        const goPlus = tested(verdict) ? verdict : bytecode ?? (verdict?.available ? verdict : undefined);
        const goPlusSettled = Boolean(goPlus) || (verdicts.answered.has(address) && bytecode === null);
        const gt = gtVerdicts.get(address);
        const gtSettled = Boolean(gt?.available || gt?.unknown);
        // An opinion past its time still counts until its provider answers again.
        const after: TokenMemory = {
          ...(goPlusSettled ? { goPlus, goPlusAt: now } : { goPlus: before.goPlus, goPlusAt: before.goPlusAt }),
          ...(gtSettled ? { gt: gt?.available ? gt : undefined, gtAt: now } : { gt: before.gt, gtAt: before.gtAt }),
        };
        const enrichment: ScamEnrichment = { ...(after.goPlus ? { goPlus: after.goPlus } : {}), ...(after.gt ? { gt: after.gt } : {}) };
        if (after.goPlus || after.gt) out.set(address, enrichment);

        // Stored ONLY once GoPlus answered for this token (or its bytecode told): an
        // outage or a spent quota must not open a scam-detection blind spot.
        if (after.goPlusAt === undefined || !(goPlusSettled || gtSettled)) continue;
        const fromBytecode = goPlusSettled ? after.goPlus !== verdict : known.get(address)?.source === "bytecode";
        toStore.push({ address, row: {
          verdict: after.goPlus ? classifyGoPlus(after.goPlus) : "clean",
          source: after.goPlus
            ? after.gt ? "goplus+gt" : fromBytecode ? "bytecode" : "goplus"
            : after.gt ? "gt" : gtSupported && after.gtAt === undefined ? "gt-miss" : "miss",
          payload: {
            ...enrichment,
            ...(after.goPlus ? {} : { goPlusUnknown: true }),
            ...(after.gtAt === undefined ? {} : { gtAt: after.gtAt }),
          },
          updatedAt: new Date(after.goPlusAt),
        } });
      }

      const store = async (): Promise<void> => {
        for (let i = 0; i < toStore.length; i += 8) {
          await Promise.all(toStore.slice(i, i + 8).map(async ({ address, row }) => {
            const read = known.get(address);
            try {
              // Only over the row this reading started from: another one, or an admin, may have written since.
              if (read) {
                const payload = { equals: read.payload === null ? Prisma.AnyNull : read.payload as Prisma.InputJsonValue };
                await prisma.scamVerdict.updateMany({ where: { chainId, address, source: read.source, updatedAt: read.updatedAt, payload }, data: row });
              } else {
                await prisma.scamVerdict.createMany({ data: [{ chainId, address, ...row }], skipDuplicates: true });
              }
            } catch (e) {
              warn?.(`scam-verdict write failed (${address}): ${(e as Error).message}`);
            }
          }));
        }
      };
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([store(), new Promise<void>((resolve) => { timer = setTimeout(resolve, WRITE_TIME_BUDGET_MS); })]);
      clearTimeout(timer);
      return out;
    } catch (e) {
      warn?.(`scam-enrichment disabled this scan: ${(e as Error).message}`);
      return out;
    }
  };
}

export interface ScamScanLogEntry {
  chainId: number;
  address: string;
  symbol: string;
  heuristicScore: number;
  totalScore: number;
  level: string;
  decision: string;
  reason: string;
  goPlus?: GoPlusSignal;
}

export function createScamDecisionLogger(prisma: PrismaClient) {
  return (entry: ScamScanLogEntry): void => {
    void prisma.scamScanLog.create({
      data: {
        chainId: entry.chainId,
        address: entry.address,
        symbol: entry.symbol.slice(0, 32),
        heuristicScore: Math.max(0, Math.round(entry.heuristicScore)),
        ...(entry.goPlus ? { goPlusPayload: entry.goPlus as object } : {}),
        totalScore: entry.totalScore,
        level: entry.level,
        decision: entry.decision,
        reason: entry.reason.slice(0, 500),
      },
    }).catch(() => { /* best-effort audit log */ });
  };
}
