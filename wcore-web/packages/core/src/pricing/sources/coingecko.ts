import type { CoinGeckoSource, PricingToken, SourcePriceLike } from "../types.js";
import { isPositiveFinite } from "../types.js";

/** Same limit as our own stale cache (cascade.ts) and as DefiLlama's default search window. */
const MAX_PRICE_AGE_SECONDS = 6 * 60 * 60;
const CLOCK_GAP_SECONDS = 10 * 60;

/** One coin of a `simple/price` answer, asked with `include_last_updated_at=true`. */
export interface CoinGeckoSimplePrice {
  usd?: number;
  last_updated_at?: number;
}

/**
 * CoinGecko keeps serving the last price of a coin whose market is gone or moved to another id, for
 * years, with nothing but this date to tell. An old, undated or future-dated price is no price.
 */
export function freshCoinGeckoUsd(coin: CoinGeckoSimplePrice | undefined): number | undefined {
  const ageSeconds = Date.now() / 1000 - Number(coin?.last_updated_at);
  const fresh = ageSeconds >= -CLOCK_GAP_SECONDS && ageSeconds <= MAX_PRICE_AGE_SECONDS;
  return fresh && isPositiveFinite(coin?.usd) ? coin?.usd : undefined;
}

export class CoinGeckoPriceSource implements CoinGeckoSource {
  private callCount = 0;
  private windowStart = Date.now();
  private readonly maxCallsPerWindow = 30;
  private readonly windowMs = 60_000;

  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  private checkRateLimit(): boolean {
    const now = Date.now();
    if (now - this.windowStart >= this.windowMs) {
      this.callCount = 0;
      this.windowStart = now;
    }
    if (this.callCount >= this.maxCallsPerWindow) return false;
    this.callCount++;
    return true;
  }

  async getNativePriceUsd(_token: PricingToken, geckoId?: string): Promise<SourcePriceLike> {
    return this.fetchId(geckoId);
  }

  async getTokenPriceUsd(_token: PricingToken, geckoId?: string): Promise<SourcePriceLike> {
    return this.fetchId(geckoId);
  }

  private async fetchId(geckoId?: string): Promise<SourcePriceLike> {
    if (!geckoId) return null;
    if (!this.checkRateLimit()) return null;
    const id = String(geckoId).toLowerCase();
    const url = `https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(id)}&vs_currencies=usd&include_last_updated_at=true`;
    const res = await this.fetchImpl(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const json = (await res.json()) as Record<string, CoinGeckoSimplePrice>;
    const price = freshCoinGeckoUsd(json[id]);
    return price == null ? null : { priceUsd: price, source: "coingecko" };
  }
}
