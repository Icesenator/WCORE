// GoPlus Security API client — timeout-guarded, fail-graceful.
// Design: docs/superpowers/specs/2026-08-23-scam-detector-auto-blocking-design.md §3.1
// Verdicts are cached upstream (scam_verdicts table); this client never caches.

export interface GoPlusVerdict {
  available: boolean;
  isHoneypot?: boolean;
  canTakeBackOwnership?: boolean;
  isBlacklisted?: boolean;
  slippageModifiable?: boolean;
  ownerPercent?: number;
  isOpenSource?: boolean;
  isInDex?: boolean;
}

const UNAVAILABLE = (): GoPlusVerdict => ({ available: false });

/** GoPlus leaves out what it did not test: absent is not « no ». */
function bool(v: unknown): boolean | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  return v === "1" || v === 1 || v === true;
}
/** Announced as a fraction of the supply (1 = all of it). */
function pct(v: unknown): number | undefined {
  const n = v === undefined || v === null || v === "" ? NaN : Number(v);
  return Number.isFinite(n) ? n * 100 : undefined;
}

type RawEntry = Record<string, unknown>;

export function parseGoPlusResponse(payload: unknown): Map<string, GoPlusVerdict> {
  const out = new Map<string, GoPlusVerdict>();
  const result = (payload as { result?: Record<string, RawEntry> } | null)?.result ?? {};
  for (const [addr, raw] of Object.entries(result)) {
    out.set(addr.toLowerCase(), {
      available: true,
      isHoneypot: bool(raw.is_honeypot),
      canTakeBackOwnership: bool(raw.can_take_back_ownership),
      isBlacklisted: bool(raw.is_blacklisted),
      slippageModifiable: bool(raw.slippage_modifiable),
      ownerPercent: pct(raw.owner_percent),
      isOpenSource: bool(raw.is_open_source),
      isInDex: bool(raw.is_in_dex),
    });
  }
  return out;
}

export interface FetchOpts { timeoutMs?: number; timeBudgetMs?: number; }

/** The scan waits for this pass: past it, the tokens left are asked by the next scan. */
const TIME_BUDGET_MS = 4_000;
const MAX_FAILURES_IN_A_ROW = 3;

// GoPlus answers HTTP 200 whatever happens; its own code tells.
const OK = 1;
const CHAIN_NOT_SUPPORTED = 2022;
const TOO_MANY_REQUESTS = 4029;

/**
 * `answered`: the addresses GoPlus replied for, known to it or not. Only those may be stored as a miss:
 * a token it never looked at must be asked again, not trusted for a day.
 * `failed`: those it was asked for and left without an answer; a spent quota says nothing of them.
 */
export interface GoPlusFetchResult extends Map<string, GoPlusVerdict> {
  answered: Set<string>;
  failed: Set<string>;
}

/** One address per call: since 2026-12-21 the free service answers only for the first of a list, silently. */
export async function fetchGoPlusVerdicts(
  chainId: number,
  contracts: string[],
  opts: FetchOpts = {},
): Promise<GoPlusFetchResult> {
  const addresses = contracts.map((a) => a.toLowerCase());
  const answered = new Set<string>();
  const failed = new Set<string>();
  const verdicts: GoPlusFetchResult = Object.assign(new Map(addresses.map((a) => [a, UNAVAILABLE()] as const)), { answered, failed });
  const deadline = Date.now() + (opts.timeBudgetMs ?? TIME_BUDGET_MS);
  let failures = 0;
  for (const address of addresses) {
    if (Date.now() >= deadline || failures >= MAX_FAILURES_IN_A_ROW) break;
    const payload = await askGoPlus(`/api/v1/token_security/${chainId}?contract_addresses=${address}`, deadline, opts.timeoutMs ?? 5_000);
    if (payload?.code === TOO_MANY_REQUESTS) break;
    if (payload?.code === CHAIN_NOT_SUPPORTED) {
      for (const a of addresses) answered.add(a);
      break;
    }
    if (payload?.code !== OK) { failures += 1; failed.add(address); continue; }
    failures = 0;
    answered.add(address);
    const verdict = parseGoPlusResponse(payload).get(address);
    if (verdict) verdicts.set(address, verdict);
  }
  return verdicts;
}

/** The first host that replies; null when none does (fail-graceful: no signal added, design §2.5). */
async function askGoPlus(path: string, deadline: number, timeoutMs: number): Promise<{ code?: number } | null> {
  for (const host of ["api.gopluslabs.io", "api.gopluslabs.com"]) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.max(1, Math.min(timeoutMs, deadline - Date.now())));
    try {
      const res = await fetch(`https://${host}${path}`, { signal: ctrl.signal });
      if (res.status === 429) return { code: TOO_MANY_REQUESTS };
      if (res.ok) return await res.json() as { code?: number } | null;
    } catch {
      continue;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}
