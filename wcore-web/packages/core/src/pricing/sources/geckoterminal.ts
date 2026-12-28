import { GT_OK, GT_REFUSAL_TTL_MS, GT_UNCONFIRMED, MARKER_TTL_MS, NEED_TRY3 } from "../markers.js";
import type { PricingCache, PricingToken, SourcePrice, SourcePriceLike, TokenPriceSource } from "../types.js";
import { isPositiveFinite, normalizePriceKey } from "../types.js";
import { gtConfirmMarkerKey, gtMarkerKey, gtNetwork } from "../markers.js";

// Defaults: 120 calls / 60s. The web runtime has no 30s execution cap like GSheet,
// so we can afford a much higher budget per scan. Keep the shared throttle to
// prevent 429 storms when SCAN_CONCURRENCY > 1. GT free tier is ~30/min; 120/min
// with short delays between calls stays under their radar. Override via
// GT_THROTTLE_MAX_CALLS (integer) and GT_THROTTLE_WINDOW_MS (ms) in Railway env.
function envInt(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}
const DEFAULT_MAX_CALLS = envInt("GT_THROTTLE_MAX_CALLS", 300);
const DEFAULT_WINDOW_MS = envInt("GT_THROTTLE_WINDOW_MS", 60_000);
const GT_BATCH_SIZE = envInt("GT_BATCH_SIZE", 30);
// Minimum pool reserve ($) before GeckoTerminal pool pricing is trusted.
const GT_MIN_POOL_RESERVE_USD = envInt("GT_MIN_POOL_RESERVE_USD", 50);
// Small inter-call delay to avoid burst 429s (esp. when multiple concurrent scans
// happen to fire calls at the same instant).
const GT_CALL_DELAY_MS = envInt("GT_CALL_DELAY_MS", 10);

const GT_API = "https://api.geckoterminal.com/api/v2";
// The same onchain data behind a free CoinGecko Demo key: its allowance is ours alone, unlike the public address.
const GT_KEYED_API = "https://api.coingecko.com/api/v3/onchain";
// 10 000 credits a month is about 13 an hour. An hourly cap keeps a restart from spending more than an hour's share.
const GT_KEYED_CALLS_PER_HOUR = Math.min(envInt("COINGECKO_DEMO_CALLS_PER_HOUR", 13), 13);
// Process-level shared throttle: every GeckoTerminalPriceSource instance must
// pass through this single gate. Without this, each engine (EVM/SVM/Cosmos)
// instantiates its own source and SCAN_CONCURRENCY > 1 multiplies the budget
// — guaranteed 429 storm. Tests can opt out by passing a per-instance opts
// override; production paths always share.
class GtThrottle {
  private callCount = 0;
  private windowStart = Date.now();
  constructor(private readonly maxCalls: number, private readonly windowMs: number) {}
  tryAcquire(): boolean {
    const now = Date.now();
    if (now - this.windowStart >= this.windowMs) {
      this.callCount = 0;
      this.windowStart = now;
    }
    if (this.callCount >= this.maxCalls) return false;
    this.callCount++;
    return true;
  }
}

const sharedGtThrottle = new GtThrottle(DEFAULT_MAX_CALLS, DEFAULT_WINDOW_MS);
const sharedKeyedThrottle = new GtThrottle(GT_KEYED_CALLS_PER_HOUR, 3_600_000);

const NO_ANSWER_REPORT_DELAY_MS = 5_000;


// One tally for the process: every scan builds its own source.
let unanswered: Record<string, number> = {};
let calls: Record<string, { sent: number; unanswered: number }> = {};
const endpoints = new WeakMap<Response, string>();


/** Which endpoint spends the request budget. */
function endpointOf(url: string): string {
  const kind = url.includes("/simple/") ? (/,|%2C/i.test(url) ? "batch" : "simple") : url.includes("/pools") ? "pools" : "tokens";
  return url.startsWith(GT_KEYED_API) ? `${kind}:key` : kind;
}

/** Count a call once, when its outcome is known: a report may have gone out while it was in flight. */
function countCall(endpoint: string | undefined, noAnswer: boolean): void {
  if (!endpoint) return;
  const tally = (calls[endpoint] ??= { sent: 0, unanswered: 0 });
  tally.sent++;
  if (noAnswer) tally.unanswered++;
}

/** A token GeckoTerminal alone prices stays without a price when it does not answer, and nothing else says so. */
function countNoAnswer(cause: string, reportDelayMs: number): void {
  if (Object.keys(unanswered).length === 0) {
    setTimeout(() => {
      console.warn(`[gecko] no answer: ${JSON.stringify(unanswered)}`);
      if (Object.keys(calls).length > 0) console.warn(`[gecko-calls] ${JSON.stringify(calls)}`);
      unanswered = {};
      calls = {};
    }, reportDelayMs).unref?.();
  }
  unanswered[cause] = (unanswered[cause] ?? 0) + 1;
}

// Two GeckoTerminal prices for the same token further apart than this ratio disagree.
const GT_MAX_DIVERGENCE = 3;

export function gtPricesAgree(a: number, b: number): boolean {
  return isPositiveFinite(a) && isPositiveFinite(b) && Math.max(a, b) / Math.min(a, b) <= GT_MAX_DIVERGENCE;
}

/**
 * Bulk GT simple prices are served as fresh cache hits without any other check, so a
 * price fabricated by a drained pool would stick. A contract DefiLlama prices keeps that
 * price, as in the per-token cascade. For the others, keep a bulk GT price only when the
 * per-token path recently confirmed it against /tokens price_usd (GT_OK marker).
 * Everything else goes through the per-token cascade.
 */
export async function confirmGtBatchPrices(
  network: string,
  gtBatch: Map<string, number> | null | undefined,
  llamaBatch: Map<string, number> | null | undefined,
  cache: Pick<PricingCache, "getMarker">,
): Promise<Map<string, number>> {
  const confirmed = new Map<string, number>();
  if (!(gtBatch instanceof Map)) return confirmed;
  for (const [contract, priceUsd] of gtBatch) {
    if (llamaBatch instanceof Map && llamaBatch.has(contract)) continue;
    let marker: string | null = null;
    try { marker = await cache.getMarker(gtConfirmMarkerKey(network, contract)); } catch { /* unconfirmed */ }
    if (marker === GT_OK) confirmed.set(contract, priceUsd);
  }
  return confirmed;
}

type PoolQuote = { price: number; reserve: number; volume: number };

// Deepest pool first; then the most traded and the lowest price, so the order of the answer never matters.
function isDeeper(a: PoolQuote, b: PoolQuote | null): boolean {
  if (!b || a.reserve !== b.reserve) return !b || a.reserve > b.reserve;
  return a.volume !== b.volume ? a.volume > b.volume : a.price < b.price;
}

/** What the pools say: `price` is null when a traded pool contradicts the deepest one, or when none reaches the liquidity floor. */
type PoolsPrice = { price: number | null; traded: boolean };

export class GeckoTerminalPriceSource implements TokenPriceSource {
  private readonly throttle: GtThrottle;
  private readonly fetchImpl: typeof fetch;
  private readonly reportDelayMs: number;
  private readonly demoKey: string;
  private readonly keyedThrottle: GtThrottle;
  private static lastCallMs = 0;

  constructor(
    private readonly cache?: PricingCache,
    fetchImpl: typeof fetch = fetch,
    opts?: { maxCallsPerWindow?: number; windowMs?: number; reportDelayMs?: number; demoKey?: string; demoCallsPerHour?: number },
  ) {
    this.reportDelayMs = opts?.reportDelayMs ?? NO_ANSWER_REPORT_DELAY_MS;
    this.demoKey = opts?.demoKey ?? process.env.COINGECKO_DEMO_API_KEY?.trim() ?? "";
    this.keyedThrottle = opts?.demoCallsPerHour != null ? new GtThrottle(opts.demoCallsPerHour, 3_600_000) : sharedKeyedThrottle;
    this.fetchImpl = async (input, init) => {
      const endpoint = endpointOf(String(input));
      try {
        const res = await fetchImpl(input, init);
        endpoints.set(res, endpoint);
        // An accepted answer is counted once its body has been read.
        // 404 is an answer: GeckoTerminal does not know this token.
        if (!res.ok) countCall(endpoint, res.status !== 404);
        if (!res.ok && res.status !== 404) this.countNoAnswer(String(res.status));
        return res;
      } catch (error) {
        countCall(endpoint, true);
        this.countNoAnswer("network");
        throw error;
      }
    };
    // Per-instance throttle only when test/caller overrides limits; otherwise
    // share the process-wide gate so concurrent scans don't multiply budget.
    this.throttle = opts?.maxCallsPerWindow != null || opts?.windowMs != null
      ? new GtThrottle(opts.maxCallsPerWindow ?? DEFAULT_MAX_CALLS, opts.windowMs ?? DEFAULT_WINDOW_MS)
      : sharedGtThrottle;
  }

  /**
   * The key is kept for tokens we vouch for, and travels in a header so that no address or log holds it.
   * A keyed call that fails, for a spent monthly allowance or anything else, says nothing about the token:
   * the public address is asked, as without a key. So the hourly cap needs no durable monthly count.
   */
  private async ask(path: string, vouched: boolean | undefined): Promise<Response> {
    const call = (base: string, headers: Record<string, string> = {}) =>
      this.fetchImpl(`${base}${path}`, { headers: { accept: "application/json", ...headers }, signal: AbortSignal.timeout(5000) });
    if (vouched === true && this.demoKey !== "" && this.keyedThrottle.tryAcquire()) {
      const keyed = await call(GT_KEYED_API, { "x-cg-demo-api-key": this.demoKey }).catch(() => null);
      // The copy is read first: a body that cannot be read is a failed call like any other.
      if (keyed?.ok && (await keyed.clone().json().then(() => true, () => false))) return keyed;
      if (keyed?.ok) await this.readJson(keyed).catch(() => null);
      else await keyed?.body?.cancel();
    }
    // The local limit is the public API's: past it nothing is sent there, and the caller reads an unanswered call.
    if (!this.checkThrottle()) return new Response(null, { status: 429 });
    return call(GT_API);
  }

  private checkThrottle(): boolean {
    const allowed = this.throttle.tryAcquire();
    if (!allowed) this.countNoAnswer("local-limit");
    return allowed;
  }

  private countNoAnswer(cause: string): void {
    countNoAnswer(cause, this.reportDelayMs);
  }

  /** A body that fails or is not JSON is no answer either; the error goes on to the caller. */
  private async readJson(res: Response): Promise<unknown> {
    try {
      const json: unknown = await res.json();
      countCall(endpoints.get(res), false);
      return json;
    } catch (error) {
      countCall(endpoints.get(res), true);
      this.countNoAnswer("body");
      throw error;
    }
  }

  /** Spread calls to avoid burst 429s from concurrent scans. */
  private static async paceCall(): Promise<void> {
    const now = Date.now();
    const elapsed = now - GeckoTerminalPriceSource.lastCallMs;
    if (elapsed < GT_CALL_DELAY_MS) {
      await new Promise((r) => setTimeout(r, GT_CALL_DELAY_MS - elapsed));
    }
    GeckoTerminalPriceSource.lastCallMs = Date.now();
  }

  async batchTokenPrices(network: string, contracts: string[]): Promise<Map<string, number>> {
    const prices = new Map<string, number>();
    if (!contracts.length) return prices;
    const normalized = [...new Set(contracts.map((c) => c.toLowerCase()))];
    for (let i = 0; i < normalized.length; i += GT_BATCH_SIZE) {
      if (!this.checkThrottle()) return prices;
      await GeckoTerminalPriceSource.paceCall();
      const joined = normalized.slice(i, i + GT_BATCH_SIZE).join(",");
      const url = `https://api.geckoterminal.com/api/v2/simple/networks/${encodeURIComponent(network)}/token_price/${joined}`;
      try {
        const res = await this.fetchImpl(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(5000) });
        if (!res.ok) continue;
        const json = (await this.readJson(res)) as { data?: { attributes?: { token_prices?: Record<string, string | number | null> } } };
        const tokenPrices = json.data?.attributes?.token_prices;
        if (!tokenPrices) continue;
        for (const [address, raw] of Object.entries(tokenPrices)) {
          const p = Number(raw);
          if (isPositiveFinite(p)) prices.set(address.toLowerCase(), p);
        }
      } catch {
        // keep other chunks usable on network/timeout errors
      }
    }
    return prices;
  }

  async getTokenPriceUsd(token: PricingToken): Promise<SourcePriceLike> {
    const net = gtNetwork(token.chain);
    const contract = normalizePriceKey(token.contract ?? token.key);
    if (!net || !contract) return null;

    const marker = this.cache ? await this.cache.getMarker(gtMarkerKey(token)) : null;
    const skipTry2 = marker === NEED_TRY3;
    // GeckoTerminal itself has no price for the token. An endpoint that does not answer says nothing of the kind.
    let unpriced = skipTry2;
    let refused = false;
    if (!skipTry2) {
      const try1 = await this.tryTokenPrice(net, contract, token.vouched);
      const try2 = await this.tryToken(token, contract);
      // All its pools together hold less than the floor asked of a single one: nobody could trade at this price.
      if (try2?.drained) {
        await this.cache?.setMarker(gtConfirmMarkerKey(net, contract), NEED_TRY3, GT_REFUSAL_TTL_MS);
        return { priceUsd: null, source: "gt", reason: "gt_untraded_price" };
      }
      const try2Price = try2 && isPositiveFinite(try2.priceUsd) ? try2.priceUsd : null;
      const identity = { ...(try2?.symbol ? { symbol: try2.symbol } : {}), ...(try2?.name ? { name: try2.name } : {}) };
      const agreed = isPositiveFinite(try1) && try2Price != null && gtPricesAgree(try1, try2Price);
      // Its last word replaces the previous one as soon as it answers: otherwise the bulk path would serve a
      // price it no longer confirms, and an outage would bring back a refusal it has since lifted.
      const lastWord = gtConfirmMarkerKey(net, contract);
      unpriced = try2 ? try2Price == null : try1 === null;
      if (unpriced) await this.cache?.setMarker(lastWord, NEED_TRY3, GT_REFUSAL_TTL_MS);
      else if (try2 && !agreed) await this.cache?.setMarker(lastWord, GT_UNCONFIRMED, MARKER_TTL_MS);
      // A quote that nothing confirms yet still ends a refusal. It withdraws nothing from an earlier GT_OK.
      else if (isPositiveFinite(try1) && (await this.cache?.getMarker(lastWord)) === NEED_TRY3) {
        await this.cache?.setMarker(lastWord, GT_UNCONFIRMED, MARKER_TTL_MS);
      }
      // Both endpoints can agree on the price of a pool nobody trades (CYBER on Cyber: $0.2299 against
      // $0.1475 on its traded pool). Pools are read only when GeckoTerminal reports no volume at all, and
      // only a traded pool replaces the price. An untraded one can only support it: when the deepest pool above
      // the floor says something else, or when there is none, nobody vouches for the price. Unreadable pools leave it.
      let confirmed = true;
      if (try2?.untraded && (agreed || !isPositiveFinite(try1))) {
        const pools = await this.tryPools(net, contract, token.vouched).catch(() => null);
        const quote = agreed ? try1 : try2Price;
        const unsupported = pools != null && quote != null && (pools.price == null || !gtPricesAgree(pools.price, quote));
        if (pools?.traded || unsupported) {
          if (agreed) await this.cache?.setMarker(lastWord, GT_UNCONFIRMED, MARKER_TTL_MS);
          const priceUsd = pools.traded ? pools.price : null;
          return { priceUsd, source: "gt", ...identity, ...(priceUsd == null ? { reason: "gt_untraded_price" } : {}) };
        }
        confirmed = pools != null;
      }
      if (isPositiveFinite(try1)) {
        if (agreed) {
          if (confirmed) await this.cache?.setMarker(lastWord, GT_OK, MARKER_TTL_MS);
          return { priceUsd: try1, source: "gt-batch", ...identity };
        }
        // The simple price can come from a drained pool (IJN: $0.000214 simple vs
        // $0.0000046 on its only real pool): unconfirmed, only the deepest pool above
        // the liquidity floor may price the token, otherwise it stays unpriced. An untraded
        // pool must also confirm the price of /tokens, or the simple one if /tokens is silent.
        const pools = await this.tryPools(net, contract, token.vouched);
        const quote = try2 ? try2Price : try1;
        if (isPositiveFinite(pools?.price) && (pools.traded || (quote != null && gtPricesAgree(pools.price, quote)))) {
          return { priceUsd: pools.price, source: "gt", ...identity };
        }
        // Observability: a /tokens call that never answered (429, non-2xx, local throttle)
        // is not evidence of disagreement. Same outcome (unpriced), distinct reason.
        return { priceUsd: null, source: "gt", reason: try2 ? "gt_simple_unconfirmed" : "gt_confirm_unavailable" };
      }
      if (try2Price != null) return { priceUsd: try2Price, source: "gt", ...identity };
      refused = try2 != null;
      if (refused) await this.cache?.setMarker(gtMarkerKey(token), NEED_TRY3, MARKER_TTL_MS);
      if (!unpriced) unpriced = (await this.cache?.getMarker(lastWord)) === NEED_TRY3;
    }

    // No price from GeckoTerminal itself: only a traded pool may give one. The reserve of an untraded pool
    // proves nothing, both of its tokens can be priced by that pool alone (FTW / UCF on Arbitrum One).
    const try3 = await this.tryPools(net, contract, token.vouched);
    if (isPositiveFinite(try3?.price) && (try3.traded || !unpriced)) return { priceUsd: try3.price, source: "gt" };
    // The marker skips both endpoints for 6 hours: only their refusal sets it, and a skipped reading never extends it.
    return { priceUsd: null, source: "gt", ...(refused ? { marker: NEED_TRY3 } : {}), reason: "try3_no_price" };
  }

  /** undefined: no answer. null: GeckoTerminal answered, without a price for this token. */
  private async tryTokenPrice(net: string, contract: string, vouched?: boolean): Promise<number | null | undefined> {
    await GeckoTerminalPriceSource.paceCall();
    const res = await this.ask(`/simple/networks/${encodeURIComponent(net)}/token_price/${contract}`, vouched);
    if (!res.ok) return undefined;
    const json = (await this.readJson(res)) as { data?: { attributes?: { token_prices?: Record<string, string | number | null> } } };
    const price = Number(json.data?.attributes?.token_prices?.[contract]);
    return isPositiveFinite(price) ? price : null;
  }

  /** null: no answer. A 404 is an answer: GeckoTerminal does not know this token or its network. */
  private async tryToken(token: PricingToken, contract: string): Promise<(SourcePrice & { untraded?: boolean; drained?: boolean }) | null> {
    const vouched = token.vouched;
    const net = gtNetwork(token.chain);
    await GeckoTerminalPriceSource.paceCall();
    const res = await this.ask(`/networks/${encodeURIComponent(net)}/tokens/${contract}`, vouched);
    if (res.status === 404) return { priceUsd: null, source: "gt" };
    if (!res.ok) return null;
    const json = (await this.readJson(res)) as {
      data?: { attributes?: { price_usd?: string | number | null; token_price_usd?: string | number | null; symbol?: string; name?: string; volume_usd?: { h24?: string | number | null }; total_reserve_in_usd?: string | number | null } };
    };
    const attr = json.data?.attributes;
    const price = Number(attr?.price_usd ?? attr?.token_price_usd);
    const volume = attr?.volume_usd?.h24;
    const untraded = volume != null && volume !== "" && Number(volume) === 0;
    const reserve = attr?.total_reserve_in_usd;
    const drained = reserve != null && reserve !== "" && Number(reserve) < GT_MIN_POOL_RESERVE_USD;
    if (isPositiveFinite(price)) return { priceUsd: price, source: "gt", symbol: attr?.symbol, name: attr?.name, untraded, drained };
    return { priceUsd: null, source: "gt" };
  }

  /** null: pools unreadable. */
  private async tryPools(net: string, contract: string, vouched?: boolean): Promise<PoolsPrice | null> {
    await GeckoTerminalPriceSource.paceCall();
    const res = await this.ask(`/networks/${encodeURIComponent(net)}/tokens/${contract}/pools?page=1`, vouched);
    if (!res.ok) return null;
    const json = (await this.readJson(res)) as {
      data?: Array<{
        attributes?: {
          base_token_price_usd?: string | number | null;
          quote_token_price_usd?: string | number | null;
          token_price_usd?: string | number | null;
          reserve_in_usd?: string | number | null;
          volume_usd?: { h24?: string | number | null };
        };
        relationships?: {
          base_token?: { data?: { id?: string } };
          quote_token?: { data?: { id?: string } };
        };
      }>;
    };
    if (!Array.isArray(json.data)) return null;
    let best: PoolQuote | null = null;
    let traded: PoolQuote | null = null;
    for (const pool of json.data) {
      const attr = pool.attributes;
      if (!attr) continue;
      const baseId = String(pool.relationships?.base_token?.data?.id ?? "").toLowerCase();
      const quoteId = String(pool.relationships?.quote_token?.data?.id ?? "").toLowerCase();
      const isBase = baseId.includes(contract);
      const isQuote = quoteId.includes(contract);
      if (!isBase && !isQuote) continue;
      const price = isBase ? Number(attr.base_token_price_usd) : Number(attr.quote_token_price_usd);
      if (!isPositiveFinite(price)) continue;
      const reserve = Number(attr.reserve_in_usd ?? 0);
      const safeReserve = Number.isFinite(reserve) && reserve >= 0 ? reserve : 0;
      // Liquidity floor aligned with DexScreener (liq >= $50): pools holding
      // dust reserves ($0.0001-1) report fabricated prices (e.g. sbFUSE on
      // Fuse ~$0.31 from a $0.00016 pool) and must be ignored.
      if (safeReserve < GT_MIN_POOL_RESERVE_USD) continue;
      const h24 = Number(attr.volume_usd?.h24);
      const quote: PoolQuote = { price, reserve: safeReserve, volume: isPositiveFinite(h24) ? h24 : 0 };
      if (isDeeper(quote, best)) best = quote;
      if (quote.volume > 0 && isDeeper(quote, traded)) traded = quote;
    }
    // The reserve of a pool nobody trades is computed from its own stale price, so a pool traded in the
    // last 24h is preferred. When both disagree neither is trusted: one tiny trade must not set a price.
    if (!best) return { price: null, traded: false };
    if (!traded) return { price: best.price, traded: false };
    return { price: gtPricesAgree(traded.price, best.price) ? traded.price : null, traded: true };
  }
}
