// GeckoTerminal Security Score client — batched, timeout-guarded, fail-graceful.
// GT exposes a 0-100 risk score + holder distribution that GoPlus does not.
// Docs: https://www.geckoterminal.com/dex-api
// Design: enriches ScamEnrichment.gt so detectScam can use market structure.

export interface GtScoreDetails {
  pool?: number;
  transaction?: number;
  creation?: number;
  info?: number;
  holders?: number;
}

export interface GtHolderDistribution {
  top_10?: number;
  "11_30"?: number;
  "31_50"?: number;
  rest?: number;
}

export interface GtVerdict {
  available: boolean;
  /** GT answered that it does not know the token, as opposed to « no answer ». */
  unknown?: boolean;
  gtScore?: number; // 0-100 (GT Security Score)
  gtScoreDetails?: GtScoreDetails;
  gtVerified?: boolean;
  holderCount?: number;
  holderDistribution?: GtHolderDistribution; // percentages (0-100)
  isHoneypot?: boolean;
  categories?: string[];
}

const UNAVAILABLE = (): GtVerdict => ({ available: false });

// chainId → GT network slug (only chains GT covers with a /tokens/{addr}/info endpoint)
// Slugs verified against GET /api/v2/networks on 2026-08-27.
const CHAIN_TO_GT: Record<number, string> = {
  1: "eth",
  56: "bsc",
  137: "polygon_pos",
  10: "optimism",
  42161: "arbitrum",
  43114: "avax",
  8453: "base",
  480: "world-chain",
  // Elysium (mainnet Kinetiq) : endpoint /tokens/{addr}/info verifie le 2026-11-11 (score fourni).
  // Sans lui, le detecteur n'avait aucune donnee de marche sur cette chaine, ou arrivent des
  // jetons envoyes sans demande (ep/acc, faux USDC, $Montra).
  99901: "elysium",
};

export function gtNetworkForChain(chainId: number): string | undefined {
  return CHAIN_TO_GT[chainId];
}

function num(v: unknown): number | undefined {
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function parseDistribution(raw: unknown): GtHolderDistribution | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, string>;
  return {
    top_10: num(r.top_10),
    "11_30": num(r["11_30"]),
    "31_50": num(r["31_50"]),
    rest: num(r.rest),
  };
}

function parseGtTokenInfo(payload: unknown): GtVerdict | null {
  if (!payload || typeof payload !== "object") return null;
  const data = (payload as { data?: { attributes?: Record<string, unknown> } }).data;
  const a = data?.attributes;
  if (!a) return null;
  const score = num(a.gt_score);
  const rawDetails = (a.gt_score_details ?? undefined) as Record<string, unknown> | undefined;
  const holders = (a.holders ?? undefined) as Record<string, unknown> | undefined;
  return {
    available: true,
    gtScore: score,
    gtScoreDetails: rawDetails
      ? {
          pool: num(rawDetails.pool),
          transaction: num(rawDetails.transaction),
          creation: num(rawDetails.creation),
          info: num(rawDetails.info),
          holders: num(rawDetails.holders),
        }
      : undefined,
    gtVerified: a.gt_verified === true,
    holderCount: num(holders?.count),
    holderDistribution: parseDistribution(holders?.distribution_percentage),
    isHoneypot: a.is_honeypot === true,
    categories: Array.isArray(a.categories) ? (a.categories as string[]) : undefined,
  };
}

async function readGtVerdict(res: Response): Promise<GtVerdict> {
  if (res.status === 404) return { available: false, unknown: true };
  if (!res.ok) return UNAVAILABLE();
  return parseGtTokenInfo(await res.json()) ?? UNAVAILABLE();
}

export async function fetchGtVerdict(network: string, address: string, timeoutMs = 5_000): Promise<GtVerdict> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`https://api.geckoterminal.com/api/v2/networks/${network}/tokens/${address.toLowerCase()}/info`, {
      signal: ctrl.signal,
      headers: { accept: "application/json" },
    });
    return await readGtVerdict(res);
  } catch {
    return UNAVAILABLE();
  } finally {
    clearTimeout(timer);
  }
}

const GT_MAX_RETRIES = 4;
const GT_BACKOFF_BASE_MS = 400;
const GT_BACKOFF_MAX_MS = 4_000;
// Cumulative wall-clock budget for one enrichment pass. When the GT quota is
// exhausted (429 on every attempt), sequential retries alone can cost
// ~3.6s-28s per contract — hundreds of seconds on wallets with many missing
// verdicts, which blows the GSheet custom-function 30s deadline and freezes
// the whole chain scan (incident 2026-09-03). Unprocessed addresses degrade
// to UNAVAILABLE and are retried on a later scan (verdicts are persisted
// with a 30d TTL, so the backlog drains progressively).
const GT_TIME_BUDGET_MS = 6_000;

/** null: still rate-limited after the last retry the time left allows. */
async function fetchGtVerdictWithRetry(
  network: string,
  address: string,
  timeoutMs: number,
  maxRetries: number,
  backoffBaseMs: number,
  backoffMaxMs: number,
  deadline: number,
): Promise<GtVerdict | null> {
  const timeLeft = (): number => Math.min(timeoutMs, deadline - Date.now());
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.max(1, timeLeft()));
    try {
      const res = await fetch(`https://api.geckoterminal.com/api/v2/networks/${network}/tokens/${address.toLowerCase()}/info`, {
        signal: ctrl.signal,
        headers: { accept: "application/json" },
      });
      if (res.status === 429) {
        const backoff = Math.min(backoffBaseMs * 2 ** attempt, backoffMaxMs);
        if (attempt === maxRetries - 1 || Date.now() + backoff >= deadline) return null;
        await new Promise((r) => setTimeout(r, backoff));
        continue;
      }
      return await readGtVerdict(res);
    } catch {
      return timeLeft() > 0 ? fetchGtVerdict(network, address, timeLeft()) : UNAVAILABLE();
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

/** `failed`: the addresses asked for and left without an answer, by a spent quota too: the next pass asks the others first. */
export interface GtFetchResult extends Map<string, GtVerdict> {
  failed: Set<string>;
}

export async function fetchGtVerdicts(
  chainId: number,
  addresses: string[],
  timeoutMs = 5_000,
  retry: { maxRetries?: number; backoffBaseMs?: number; backoffMaxMs?: number; timeBudgetMs?: number } = {},
): Promise<GtFetchResult> {
  const failed = new Set<string>();
  const out: GtFetchResult = Object.assign(new Map<string, GtVerdict>(), { failed });
  const network = gtNetworkForChain(chainId);
  if (!network) {
    for (const a of addresses) out.set(a, UNAVAILABLE());
    return out;
  }
  // GT's public free tier is rate-limited (~30 calls/min) and returns 429s
  // under burst load. Fetch sequentially with bounded 429 retries + backoff so
  // every contract in the scan gets a structural verdict instead of the first
  // few. Verdicts are persisted by the loader, so the cost is one-time per
  // contract per 30d TTL window.
  const maxRetries = retry.maxRetries ?? GT_MAX_RETRIES;
  const backoffBaseMs = retry.backoffBaseMs ?? GT_BACKOFF_BASE_MS;
  const backoffMaxMs = retry.backoffMaxMs ?? GT_BACKOFF_MAX_MS;
  const timeBudgetMs = retry.timeBudgetMs ?? GT_TIME_BUDGET_MS;
  const deadline = timeBudgetMs > 0 ? Date.now() + timeBudgetMs : Infinity;
  let refused = false;
  for (const batch of chunk(addresses, 4)) {
    for (const addr of batch) {
      if (refused || Date.now() >= deadline) {
        out.set(addr.toLowerCase(), UNAVAILABLE());
        continue;
      }
      const v = await fetchGtVerdictWithRetry(network, addr, timeoutMs, maxRetries, backoffBaseMs, backoffMaxMs, deadline);
      // The quota is spent for every address: retrying each in turn cost 8.5 s at every scan (2026-12-22).
      refused = v === null;
      if (!v?.available && !v?.unknown) failed.add(addr.toLowerCase());
      out.set(addr.toLowerCase(), v ?? UNAVAILABLE());
    }
  }
  return out;
}

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}
