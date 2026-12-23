/** Sliding-window counter, in memory: one API instance, quotas reset on restart. */
export interface Budget {
  tryTake(key?: string): boolean;
  size(): number;
}

const MAX_KEYS = 50_000;

export function createBudget(limit: number, windowMs: number, now: () => number = Date.now): Budget {
  const taken = new Map<string, number[]>();
  let sweptAt = now();
  return {
    size: () => taken.size,
    tryTake(key = "") {
      const t = now();
      if (t - sweptAt >= windowMs) {
        sweptAt = t;
        for (const [k, v] of taken) if (t - (v.at(-1) ?? -Infinity) >= windowMs) taken.delete(k);
      }
      const recent = (taken.get(key) ?? []).filter((at) => t - at < windowMs);
      const ok = recent.length < limit;
      if (ok) recent.push(t);
      taken.delete(key); // back at the end: the key left longest without a call goes first
      taken.set(key, recent);
      if (taken.size > MAX_KEYS) taken.delete(taken.keys().next().value!);
      return ok;
    },
  };
}

export const PROVIDER_LIMITS = {
  lifiKeyed: { limit: 10_000, windowMs: 7_200_000 }, // announced 100/min over 2 h (docs.li.fi/api-reference/rate-limits)
  lifiAnonymous: { limit: 70, windowMs: 7_200_000 }, // announced 75
  tokenLists: { limit: 50, windowMs: 60_000 }, // per provider; LI.FI announces 100/min outside the quote endpoints
  relayKeyed: { limit: 45, windowMs: 60_000 }, // announced 50 (docs.relay.link/references/api/api-keys)
  visitorQuotes: { limit: 10, windowMs: 60_000 }, // WCORE choice
  visitorQuotesAnonymous: { limit: 5, windowMs: 3_600_000 }, // without a LI.FI key: one visitor cannot drain the shared quota
} as const;
