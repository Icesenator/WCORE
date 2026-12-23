import type { PricingToken, SourcePrice, SourcePriceLike, TokenPriceSource } from "../types.js";
import { isPositiveFinite, normalizePriceKey } from "../types.js";
import { isListedToken } from "../../tokens/discovery.js";
import { gtPricesAgree } from "./geckoterminal.js";

interface DexPair {
  chainId?: string;
  baseToken?: { address?: string; symbol?: string; name?: string };
  quoteToken?: { address?: string; symbol?: string; name?: string };
  priceUsd?: string | number;
  priceNative?: string | number;
  liquidity?: { usd?: string | number; base?: string | number; quote?: string | number };
}

// The allowlist keeps a pair from being priced off an arbitrary counter asset.
// It was written for EVM and omitted SOL, the dominant quote on Solana, so the
// deepest pairs of major mints were discarded and those tokens showed no price.
const QUOTE_ALLOWLIST = new Set(["usdc", "usdt", "dai", "weth", "wbnb", "wbtc", "cbbtc", "usdce", "frax", "lusd", "busd", "tusd", "crvusd", "susd", "usdd", "mim", "fei"]);
const WSOL_MINT = normalizePriceKey("So11111111111111111111111111111111111111112");

// Addresses nobody can take: Solana's main dollars, and the wrapped ether every OP Stack chain is born with.
const KNOWN_QUOTES = new Set([
  WSOL_MINT,
  ...["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", "0x4200000000000000000000000000000000000006"].map(normalizePriceKey),
]);
// Half of the 50 $ asked of a pool: what a balanced one holds in front of the token.
const MIN_DEPTH_USD = 25;
// Real money in front of the token from which a pool needs no other to agree with it.
const TRUSTED_DEPTH_USD = 1_000;

function isAllowedQuote(symbol: string | undefined, address: string | undefined, vm: string): boolean {
  if (!symbol) return false;
  const normalizedSymbol = symbol.toLowerCase();
  if (normalizedSymbol === "sol" || normalizedSymbol === "wsol") {
    return vm === "SVM" && normalizePriceKey(address ?? "") === WSOL_MINT;
  }
  return QUOTE_ALLOWLIST.has(normalizedSymbol);
}
export class DexScreenerPriceSource implements TokenPriceSource {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  async getTokenPriceUsd(token: PricingToken): Promise<SourcePriceLike> {
    const slug = token.chain.CHAIN?.DEX_SLUG ?? (token.chain.vm === "SVM" ? "solana" : null);
    const contract = normalizePriceKey(token.contract ?? token.key);
    if (!slug || !contract) return null;
    const url = `https://api.dexscreener.com/tokens/v1/${encodeURIComponent(String(slug))}/${contract}`;
    const res = await this.fetchImpl(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const json = (await res.json()) as DexPair[] | { pairs?: DexPair[] };
    const pairs = Array.isArray(json) ? json : json.pairs ?? [];
    // Two rankings. `funded`: the asset in front of the token is one we know by its address, so its amount is
    // real money. `named`: only its symbol is known, and the liquidity proves nothing.
    let funded: SourcePrice & { priceUsd: number; depthUsd: number } | null = null;
    let named: SourcePrice & { priceUsd: number } | null = null;
    let namedLiquidity = -1;
    const quoteAddresses = token.chain.CHAIN?.DEX_QUOTE_ADDRESSES;
    const verifiedQuotes = new Set(Array.isArray(quoteAddresses) ? quoteAddresses.map(address => normalizePriceKey(String(address))) : []);
    const allowedQuote = (symbol: string | undefined, address: string | undefined) =>
      verifiedQuotes.has(normalizePriceKey(address ?? "")) || isAllowedQuote(symbol, address, token.chain.vm);
    for (const pair of pairs) {
      if (pair.chainId && pair.chainId !== String(slug)) continue;
      const liq = Number(pair.liquidity?.usd ?? 0);
      if (!Number.isFinite(liq) || liq < 50) continue;
      const base = normalizePriceKey(pair.baseToken?.address ?? "");
      const quote = normalizePriceKey(pair.quoteToken?.address ?? "");
      const baseUsd = Number(pair.priceUsd);
      if (!isPositiveFinite(baseUsd)) continue;
      if (base !== contract && quote !== contract) continue;
      const [own, counter] = base === contract ? [pair.baseToken, pair.quoteToken] : [pair.quoteToken, pair.baseToken];
      if (!allowedQuote(counter?.symbol, counter?.address)) continue;
      const native = Number(pair.priceNative);
      if (quote === contract && !isPositiveFinite(native)) continue;
      const price = { priceUsd: base === contract ? baseUsd : baseUsd / native, source: "dex", symbol: own?.symbol, name: own?.name };
      const counterKey = normalizePriceKey(counter?.address ?? "");
      const known = KNOWN_QUOTES.has(counterKey) || verifiedQuotes.has(counterKey) || isListedToken(token.chain.key, counterKey);
      const depthUsd = base === contract ? Number(pair.liquidity?.quote) * (baseUsd / native) : Number(pair.liquidity?.base) * baseUsd;
      if (known && Number.isFinite(depthUsd)) {
        if (depthUsd >= MIN_DEPTH_USD && depthUsd > (funded?.depthUsd ?? 0)) funded = { ...price, depthUsd };
      } else if (liq > namedLiquidity) {
        named = price;
        namedLiquidity = liq;
      }
    }
    if (!funded || !named) return funded ?? named;
    // A small pool is cheap to open, and so is one whose other asset is only a name: apart, neither is trusted.
    if (funded.depthUsd < TRUSTED_DEPTH_USD && namedLiquidity > 2 * funded.depthUsd && !gtPricesAgree(funded.priceUsd, named.priceUsd)) return null;
    return funded;
  }
}
