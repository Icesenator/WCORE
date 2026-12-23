import type { FastifyInstance } from "fastify";
import type { PrismaClient } from "@wcore/db";
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { safeEq } from "../admin-auth.js";
import { apiConfig, resolveCexEncryptionSecret, resolveRelayBaseUrl, resolveRelayToken } from "../config.js";
import { getEurUsdRate, mapWithConcurrencyLimit, MemoryCacheStore, type CacheStore } from "@wcore/core";
import { CexAccountBodySchema, CexAccountParamsSchema } from "../schemas.js";
import { normalizeBinanceBuckets, normalizeBitpandaBuckets, normalizeBitfinexBuckets, normalizeBybitBuckets, normalizeCoinbaseBuckets, normalizeOkxBuckets, type BitfinexBuckets, type BitpandaBuckets, type BybitBuckets, type CoinbaseBuckets, type OkxBuckets, type RawCexRow, type RelayBuckets } from "../cex/normalizers.js";
import { type StockPriceCache } from "../cex/stock-pricing.js";
import { fetchStockPricesViaRelay } from "../cex/stock-relay.js";
import { createKrakenBalanceReader, createPrismaKrakenGuardStore, KrakenGuardError, type KrakenBalanceReader } from "../cex/kraken-guard.js";

export interface CexPluginDeps {
  prisma: PrismaClient;
  sharedCache?: CacheStore;
}

export function createDefaultKrakenReader(prisma: PrismaClient): KrakenBalanceReader {
  return createKrakenBalanceReader({ store: createPrismaKrakenGuardStore(prisma) });
}

export type GsheetKrakenBalancesResult =
  | { ok: true; balances: Record<string, string>; fetchedAt: string; reused: boolean; nonce: string }
  | { ok: false; status: number; error: string; resumeAt?: string };

/**
 * Soldes Kraken bruts du proprietaire du classeur (GSHEET_OWNER_ADDRESS), pour la route
 * /api/gsheet/kraken/balances : SEUL chemin Kraken de l'API (le bouton Sync du site est
 * refuse pour Kraken). Quantites seulement : aucun prix, aucune ecriture des soldes.
 * Les reponses et le journal ne contiennent que des codes fixes, jamais de texte distant.
 */
export async function readGsheetKrakenBalances(prisma: PrismaClient, reader: KrakenBalanceReader, ownerAddress: string | undefined, nonceFloor?: string | null): Promise<GsheetKrakenBalancesResult> {
  if (!ownerAddress) return { ok: false, status: 503, error: "kraken_owner_unconfigured" };
  const user = await prisma.user.findFirst({
    where: { address: { equals: ownerAddress, mode: "insensitive" } },
    select: { cexAccounts: { where: { provider: "kraken" }, orderBy: { createdAt: "asc" }, select: { id: true, encryptedCredentials: true } } },
  });
  const account = user?.cexAccounts[0];
  if (!account) return { ok: false, status: 503, error: "kraken_account_missing" };
  try {
    const result = await reader.readBalances(decryptJson<KrakenCredentials>(account.encryptedCredentials), { nonceFloor });
    return { ok: true, balances: result.balances, fetchedAt: new Date(result.fetchedAtMs).toISOString(), reused: result.reused, nonce: result.nonce };
  } catch (e) {
    if (e instanceof KrakenGuardError) {
      if (e.reason === "kraken_paused") return { ok: false, status: 503, error: "kraken_paused", resumeAt: new Date(e.resumeAtMs ?? 0).toISOString() };
      return { ok: false, status: e.reason === "kraken_busy" ? 409 : 429, error: e.reason };
    }
    const reason = describeCexSyncFailure(e instanceof Error ? e.message : String(e));
    console.error(`[cex] gsheet kraken balances failed: ${reason}`);
    return { ok: false, status: 502, error: reason };
  }
}

// Adapt the generic CacheStore (get returns undefined) to the StockPriceCache
// contract (get returns null) so Yahoo stock prices survive across syncs and
// 429 storms. TTL handled by the pricing layer.
function toStockPriceCache(store: CacheStore | undefined): StockPriceCache | undefined {
  if (!store) return undefined;
  return {
    async get(key) { return (await store.get<{ priceEur: number; source: string }>(key)) ?? null; },
    async set(key, value, ttlMs) { await store.set(key, value, ttlMs); },
  };
}

type EncryptedPayload = { iv: string; tag: string; data: string };
type BinanceCredentials = { apiKey: string; apiSecret: string };
type BitpandaCredentials = { apiKey: string };
type BitfinexCredentials = { apiKey: string; apiSecret: string };
type BybitCredentials = { apiKey: string; apiSecret: string };
type CoinbaseCredentials = { apiKey: string; apiSecret: string };
type OkxCredentials = { apiKey: string; apiSecret: string; apiPassphrase: string };
type KrakenCredentials = { apiKey: string; apiSecret: string };

// Server-side binance-relay (Railway IP not blocked by Binance HTTP 451).
// The relay signs the per-user request and never exposes RELAY_TOKEN to clients.
// La resolution vit dans config.ts: elle etait dupliquee ici et dans
// stocks/stock-service.ts, avec trois comportements divergents.
function getCexRelayUrl(provider: "binance" | "bybit" | "coinbase" | "okx"): string {
  const base = resolveRelayBaseUrl(process.env, provider);
  if (!base) throw new Error(`${provider.toUpperCase()}_RELAY_URL or CEX_RELAY_URL not configured`);
  return base;
}

// Stock prices use the same relay infra as Binance/Bybit (Yahoo blocks our
// datacenter IP). Returns "" when no relay is configured so callers can skip.
function getStockRelayUrl(): string {
  return resolveRelayBaseUrl(process.env, "stock");
}

const CEX_PRICE_IDS: Record<string, string> = {
  BTC: "coingecko:bitcoin",
  ETH: "coingecko:ethereum",
  BNB: "coingecko:binancecoin",
  SOL: "coingecko:solana",
  XRP: "coingecko:ripple",
  ADA: "coingecko:cardano",
  DOGE: "coingecko:dogecoin",
  DOT: "coingecko:polkadot",
  LINK: "coingecko:chainlink",
  AVAX: "coingecko:avalanche-2",
  MATIC: "coingecko:matic-network",
  POL: "coingecko:polygon-ecosystem-token",
  TRX: "coingecko:tron",
  LTC: "coingecko:litecoin",
  BCH: "coingecko:bitcoin-cash",
  XLM: "coingecko:stellar",
  ATOM: "coingecko:cosmos",
  NEAR: "coingecko:near",
  TON: "coingecko:the-open-network",
  SUI: "coingecko:sui",
  APT: "coingecko:aptos",
  OP: "coingecko:optimism",
  ARB: "coingecko:arbitrum",
  CRO: "coingecko:crypto-com-chain",
  HBAR: "coingecko:hedera-hashgraph",
  LDO: "coingecko:lido-dao",
  OKB: "coingecko:okb",
  ZEC: "coingecko:zcash",
  ETC: "coingecko:ethereum-classic",
  SHIB: "coingecko:shiba-inu",
  UNI: "coingecko:uniswap",
  XMR: "coingecko:monero",
  LEO: "coingecko:leo-token",
  VET: "coingecko:vechain",
  RONIN: "coingecko:ronin",
  ALEO: "coingecko:aleo",
  ETHW: "coingecko:ethereum-pow-iou",
  SOLO: "coingecko:solo-coin",
  BGB: "coingecko:bitget-token",
};

function encryptionKey(): Buffer {
  return createHash("sha256").update(resolveCexEncryptionSecret()).digest();
}

function encryptJson(value: unknown): EncryptedPayload {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv, { authTagLength: 16 });
  const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return { iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
}

function decryptJson<T>(payload: unknown): T {
  const p = payload as EncryptedPayload;
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(p.iv, "base64"), { authTagLength: 16 });
  decipher.setAuthTag(Buffer.from(p.tag, "base64"));
  const text = Buffer.concat([decipher.update(Buffer.from(p.data, "base64")), decipher.final()]).toString("utf8");
  return JSON.parse(text) as T;
}

async function fetchJson(url: string, init: RequestInit): Promise<unknown> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

async function fetchBinanceRows(creds: BinanceCredentials): Promise<RawCexRow[]> {
  const relayToken = resolveRelayToken(process.env);
  if (!relayToken) throw new Error("RELAY_TOKEN not configured");
  const url = `${getCexRelayUrl("binance")}/binance/account`;
  const data = await fetchJson(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-relay-token": relayToken },
    body: JSON.stringify({ token: relayToken, apiKey: creds.apiKey, apiSecret: creds.apiSecret }),
  }) as RelayBuckets & { ok?: boolean; error?: string };
  if (!data?.ok) throw new Error(`Relay error: ${String(data?.error ?? "unknown").slice(0, 300)}`);
  return normalizeBinanceBuckets(data);
}

async function fetchBybitRows(creds: BybitCredentials): Promise<RawCexRow[]> {
  const relayToken = resolveRelayToken(process.env);
  if (!relayToken) throw new Error("RELAY_TOKEN not configured");
  const url = `${getCexRelayUrl("bybit")}/bybit/account`;
  const data = await fetchJson(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-relay-token": relayToken },
    body: JSON.stringify({ token: relayToken, apiKey: creds.apiKey, apiSecret: creds.apiSecret }),
  }) as BybitBuckets & { ok?: boolean; error?: string };
  if (!data?.ok) throw new Error(`Bybit relay error: ${String(data?.error ?? "unknown").slice(0, 300)}`);
  return normalizeBybitBuckets(data);
}

async function fetchCoinbaseRows(creds: CoinbaseCredentials): Promise<RawCexRow[]> {
  const relayToken = resolveRelayToken(process.env);
  if (!relayToken) throw new Error("RELAY_TOKEN not configured");
  const url = `${getCexRelayUrl("coinbase")}/coinbase/account`;
  const data = await fetchJson(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-relay-token": relayToken },
    body: JSON.stringify({ token: relayToken, apiKey: creds.apiKey, apiSecret: creds.apiSecret }),
  }) as CoinbaseBuckets & { ok?: boolean; error?: string };
  if (!data?.ok) throw new Error(`Coinbase relay error: ${String(data?.error ?? "unknown").slice(0, 300)}`);
  return normalizeCoinbaseBuckets(data);
}

async function fetchOkxRows(creds: OkxCredentials): Promise<RawCexRow[]> {
  const relayToken = resolveRelayToken(process.env);
  if (!relayToken) throw new Error("RELAY_TOKEN not configured");
  const url = `${getCexRelayUrl("okx")}/okx/account`;
  const data = await fetchJson(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-relay-token": relayToken },
    body: JSON.stringify({ token: relayToken, apiKey: creds.apiKey, apiSecret: creds.apiSecret, apiPassphrase: creds.apiPassphrase }),
  }) as OkxBuckets & { ok?: boolean; error?: string };
  if (!data?.ok) throw new Error(`OKX relay error: ${String(data?.error ?? "unknown").slice(0, 300)}`);
  return normalizeOkxBuckets(data);
}

function bitpandaWalletRow(wallet: unknown, symbolKey: string): [string, number] | null {
  const attrs = (wallet as { attributes?: Record<string, unknown> } | null)?.attributes ?? {};
  const symbol = String(attrs[symbolKey] ?? attrs.cryptocoin_symbol ?? attrs.fiat_symbol ?? attrs.symbol ?? "").trim().toUpperCase();
  const balance = Number(String(attrs.balance ?? "0").replace(",", "."));
  if (!symbol || !Number.isFinite(balance) || balance <= 0) return null;
  return [symbol, balance];
}

function walkBitpandaAssets(node: unknown, path: string[], buckets: BitpandaBuckets): void {
  if (!node) return;
  if (Array.isArray(node)) {
    for (const item of node) walkBitpandaAssets(item, path, buckets);
    return;
  }
  if (typeof node !== "object") return;
  const obj = node as Record<string, unknown>;
  if (obj.type === "wallet" && obj.attributes) {
    const row = bitpandaWalletRow(obj, "cryptocoin_symbol");
    if (!row) return;
    const p = path.join(".").toLowerCase();
    if (p.includes("commodity") || p.includes("metal")) (buckets.commodity ??= []).push(row);
    else if (p.includes("stock") || p.includes("equity") || p.includes("security") || p.includes("etf") || p.includes("index") || p.includes("action")) (buckets.stocks ??= []).push(row);
    else if (p.includes("crypto") || p.includes("coin")) return;
    return;
  }
  for (const [key, value] of Object.entries(obj)) walkBitpandaAssets(value, [...path, key], buckets);
}

async function fetchBitpandaRows(creds: BitpandaCredentials): Promise<RawCexRow[]> {
  const headers = { "X-Api-Key": creds.apiKey, Accept: "application/json" };
  const [wallets, fiat, assets, ticker] = await Promise.all([
    fetchJson("https://api.bitpanda.com/v1/wallets", { method: "GET", headers }),
    fetchJson("https://api.bitpanda.com/v1/fiatwallets", { method: "GET", headers }),
    fetchJson("https://api.bitpanda.com/v1/asset-wallets", { method: "GET", headers }),
    fetchJson("https://api.bitpanda.com/v1/ticker", { method: "GET", headers: { Accept: "application/json" } }).catch(() => null),
  ]);
  const buckets: BitpandaBuckets = { crypto: [], fiat: [], commodity: [], stocks: [] };
  const tickerObj = ticker && typeof ticker === "object" ? ticker as Record<string, { EUR?: string }> : {};
  buckets.prices = Object.fromEntries(Object.entries(tickerObj).flatMap(([symbol, quote]) => {
    const priceEur = Number(String(quote?.EUR ?? "").replace(",", "."));
    return Number.isFinite(priceEur) && priceEur > 0 ? [[symbol.toUpperCase(), { priceEur, source: "bitpanda:ticker" }]] : [];
  }));
  for (const wallet of ((wallets as { data?: unknown[] })?.data ?? [])) {
    const row = bitpandaWalletRow(wallet, "cryptocoin_symbol");
    if (row) buckets.crypto!.push(row);
  }
  for (const wallet of ((fiat as { data?: unknown[] })?.data ?? [])) {
    const row = bitpandaWalletRow(wallet, "fiat_symbol");
    if (row) buckets.fiat!.push(row);
  }
  walkBitpandaAssets((assets as { data?: unknown })?.data, [], buckets);
  return normalizeBitpandaBuckets(buckets);
}

// Bitfinex authenticated POST (API v2). Unlike Binance, Bitfinex does not block
// datacenter IPs, so we call api.bitfinex.com directly server-side. Signature is
// HMAC-SHA384 over `/api/<path><nonce><body>` with a strictly increasing nonce.
async function bitfinexAuthPost(path: string, creds: BitfinexCredentials): Promise<unknown> {
  const body = "{}";
  const nonce = String(Date.now() * 1000);
  const signaturePayload = `/api/${path}${nonce}${body}`;
  const signature = createHmac("sha384", creds.apiSecret).update(signaturePayload).digest("hex");
  const res = await fetch(`https://api.bitfinex.com/${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "bfx-nonce": nonce,
      "bfx-apikey": creds.apiKey,
      "bfx-signature": signature,
    },
    body,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (res.status === 451 || res.status === 403) throw new Error(`Bitfinex IP/geo blocked (HTTP ${res.status}): ${text.slice(0, 200)}`);
  if (!res.ok) throw new Error(`Bitfinex ${path} HTTP ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

async function fetchBitfinexRows(creds: BitfinexCredentials): Promise<RawCexRow[]> {
  const data = await bitfinexAuthPost("v2/auth/r/wallets", creds);
  const wallets = Array.isArray(data) ? data : [];
  // Keep only the "exchange" (spot) wallet, mirroring 37_BITFINEX_SYNC.gs.
  // Wallet array: [WALLET_TYPE, CURRENCY, BALANCE, UNSETTLED_INTEREST, AVAILABLE_BALANCE, ...]
  const spot: Array<[string, number]> = [];
  for (const w of wallets) {
    if (!Array.isArray(w) || w.length < 3) continue;
    if (String(w[0] ?? "").trim().toLowerCase() !== "exchange") continue;
    const total = Number(String(w[2] ?? "0").replace(",", "."));
    if (Number.isFinite(total) && total > 0) spot.push([String(w[1] ?? ""), total]);
  }
  const buckets: BitfinexBuckets = { spot };
  return normalizeBitfinexBuckets(buckets);
}

export function convertUsdPriceToEur(priceUsd: number, fxRate: number): number | null {
  if (!Number.isFinite(priceUsd) || priceUsd <= 0 || !Number.isFinite(fxRate) || fxRate <= 0) return null;
  const priceEur = priceUsd * fxRate;
  return Number.isFinite(priceEur) && priceEur > 0 ? priceEur : null;
}

async function priceSymbolEur(symbol: string, fxCache?: CacheStore): Promise<{ priceEur: number | null; source: string | null }> {
  const s = symbol.toUpperCase();
  if (s === "EUR" || s === "EURI" || s === "EURC" || s === "BCPEUR") return { priceEur: 1, source: "fiat-eur" };
  const eurUsd = await getEurUsdRate({ cache: fxCache });
  if (["USD", "USDT", "USDC", "TUSD", "FDUSD", "BUSD", "DAI"].includes(s)) return { priceEur: convertUsdPriceToEur(1, eurUsd), source: "stable-usd" };
  const llamaId = CEX_PRICE_IDS[s];
  if (!llamaId) return { priceEur: null, source: null };
  try {
    const res = await fetch(`https://coins.llama.fi/prices/current/${llamaId}?searchWidth=4h`, { signal: AbortSignal.timeout(5000) });
    const data = await res.json() as { coins?: Record<string, { price?: number }> };
    const priceUsd = data.coins?.[llamaId]?.price;
    if (priceUsd != null) {
      const priceEur = convertUsdPriceToEur(priceUsd, eurUsd);
      if (priceEur != null) return { priceEur, source: "defillama" };
    }
  } catch (e) { console.error("cex price defillama error:", (e as Error).message); }
  return { priceEur: null, source: null };
}

const STOCK_PRICE_TTL_MS = 6 * 60 * 60 * 1000;

// Ticker public Bitpanda (sans clé). Toutes devises par symbole.
// Cache 60 s : le GAS l'interroge à chaque sync CEX (7 onglets × hourly).
let bitpandaTickerCache: { at: number; data: Record<string, { EUR?: string }> } | null = null;

export function resetBitpandaTickerCacheForTest(): void {
  bitpandaTickerCache = null;
}

async function fetchBitpandaTicker(): Promise<Record<string, { EUR?: string }>> {
  if (bitpandaTickerCache && Date.now() - bitpandaTickerCache.at < 60_000) return bitpandaTickerCache.data;
  const res = await fetch("https://api.bitpanda.com/v1/ticker", { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`bitpanda ticker HTTP ${res.status}`);
  const data = (await res.json()) as Record<string, { EUR?: string }>;
  if (!data || typeof data !== "object") throw new Error("bitpanda ticker invalid body");
  bitpandaTickerCache = { at: Date.now(), data };
  return data;
}

/**
 * v4.16.35: provider ticker-first for Bitpanda crypto CEX sheets (fix dcdeb923, lost in refactors).
 * The public ticker is THE Bitpanda quote: for delisted/micro-cap assets it lists the symbol
 * with EUR "0.0000". That zero is authoritative — returning it as null with source
 * "bitpanda-ticker" lets the GSheet skip every fallback (DefiLlama, priceMap) and write 0,
 * breaking the rank-5002 price feedback loop (Details!D -> Portfolio C -> priceMap -> CEX E).
 * Symbols absent from the ticker are NOT authoritative: they fall back to DefiLlama
 * (matches dcdeb923 `if (bp)` semantics). Only the crypto bucket: stocks keep the
 * dedicated relay branch (Yahoo, homonym-safe).
 */
export async function priceSymbolsViaBitpandaTicker(symbols: string[]): Promise<Record<string, CexPriceResult>> {
  const out: Record<string, CexPriceResult> = {};
  try {
    const ticker = await fetchBitpandaTicker();
    for (const symbol of symbols) {
      if (!Object.prototype.hasOwnProperty.call(ticker, symbol)) continue;
      const eur = Number(String(ticker[symbol]?.EUR ?? "").replace(",", "."));
      out[symbol] = Number.isFinite(eur) && eur > 0
        ? { priceEur: eur, source: "bitpanda-ticker" }
        : { priceEur: null, source: "bitpanda-ticker" };
    }
  } catch (e) {
    console.error("cex bitpanda ticker error:", (e as Error).message);
    return {};
  }
  return out;
}

async function priceStockSymbolEur(symbol: string, cache?: StockPriceCache): Promise<{ priceEur: number | null; source: string | null }> {
  const key = `stockprice:${symbol.trim().toUpperCase()}`;
  if (cache) {
    try {
      const cached = await cache.get(key);
      if (cached && cached.priceEur > 0) return { priceEur: cached.priceEur, source: cached.source };
    } catch (e) { console.error("cex stock price cache read error:", (e as Error).message); }
  }
  const relayUrl = getStockRelayUrl();
  const relayToken = resolveRelayToken(process.env);
  if (!relayUrl || !relayToken) return { priceEur: null, source: null };
  const prices = await fetchStockPricesViaRelay([symbol], { relayUrl, relayToken });
  const hit = prices[symbol.trim().toUpperCase()];
  if (hit && hit.priceEur > 0) {
    if (cache) {
      try { await cache.set(key, { priceEur: hit.priceEur, source: hit.source }, STOCK_PRICE_TTL_MS); } catch (e) { console.error("cex stock price cache write error:", (e as Error).message); }
    }
    return { priceEur: hit.priceEur, source: hit.source };
  }
  return { priceEur: null, source: null };
}

type CexPriceResult = { priceEur: number | null; source: string | null };

/**
 * Rows priced at once. Each distinct symbol is looked up once (shared promises below), but
 * an account holding many symbols used to fire every DefiLlama and stock-relay lookup
 * together: bursts against provider quotas (audit of 10/11, point 11).
 */
export const CEX_ROW_PRICING_CONCURRENCY = 5;

interface PriceCexRowsDeps {
  priceStockSymbolEur: (symbol: string) => Promise<CexPriceResult>;
  priceSymbolEur: (symbol: string) => Promise<CexPriceResult>;
}

export async function priceCexRowsForTest(rows: RawCexRow[], deps: PriceCexRowsDeps): Promise<Array<RawCexRow & { priceEur: number | null; valueEur: number | null; priceSource: string | null }>> {
  const priceCache = new Map<string, Promise<CexPriceResult>>();
  const stockPriceCache = new Map<string, Promise<CexPriceResult>>();
  const symbolPrice = (symbol: string) => {
    if (!priceCache.has(symbol)) priceCache.set(symbol, deps.priceSymbolEur(symbol));
    return priceCache.get(symbol)!;
  };
  return mapWithConcurrencyLimit(rows, CEX_ROW_PRICING_CONCURRENCY, async (row) => {
    const sym = row.symbol.toUpperCase();
    // Fiat/euro cash fast-path (EUR, EURC, Bitpanda Cash Plus BCP*): never a stock,
    // never a crypto homonym. Must resolve before the stock branch.
    if (/^BCP/.test(sym) || sym === "EUR" || sym === "EURI" || sym === "EURC") {
      const px = await symbolPrice(row.symbol);
      if (px.priceEur != null) return { ...row, priceEur: px.priceEur, valueEur: row.balance * px.priceEur, priceSource: px.source };
    }
    const isStock = row.bucket === "stocks" || (row.source === "bitpanda-stocks" && row.bucket !== "fiat");
    if (isStock) {
      // Stocks MUST be priced via the stock relay FIRST. The provider quote and
      // DefiLlama can both return a crypto homonym price (CVX=Convex, MC=Merit
      // Circle, ACN, WMT...) which silently misprices the security.
      if (!stockPriceCache.has(row.symbol)) stockPriceCache.set(row.symbol, deps.priceStockSymbolEur(row.symbol));
      const price = await stockPriceCache.get(row.symbol)!;
      if (price.priceEur != null) return { ...row, priceEur: price.priceEur, valueEur: row.balance * price.priceEur, priceSource: price.source };
      // Fallback for positions the relay cannot price: provider quote if present.
      if (row.quoteEur != null && row.quoteEur > 0) {
        return { ...row, priceEur: row.quoteEur, valueEur: row.balance * row.quoteEur, priceSource: row.quoteSource ?? `${row.source}:provider-price` };
      }
      // Never fall through to crypto pricing for a stock row.
      return { ...row, priceEur: null, valueEur: null, priceSource: null };
    }
    // Crypto/fiat rows: provider-native EUR price takes priority (ticker direct EUR, matches GSheet).
    if (row.quoteEur != null && row.quoteEur > 0) {
      return { ...row, priceEur: row.quoteEur, valueEur: row.balance * row.quoteEur, priceSource: row.quoteSource ?? `${row.source}:provider-price` };
    }
    // Fallback: DefiLlama (USD -> EUR via FX rate).
    const cexPrice = await symbolPrice(row.symbol);
    if (cexPrice.priceEur != null) {
      return { ...row, priceEur: cexPrice.priceEur, valueEur: row.balance * cexPrice.priceEur, priceSource: cexPrice.source };
    }
    return { ...row, priceEur: null, valueEur: null, priceSource: null };
  });
}

async function pricedRows(rows: RawCexRow[], stockCache?: StockPriceCache, fxCache?: CacheStore): Promise<Array<RawCexRow & { priceEur: number | null; valueEur: number | null; priceSource: string | null }>> {
  return priceCexRowsForTest(rows, { priceStockSymbolEur: (s) => priceStockSymbolEur(s, stockCache), priceSymbolEur: (s) => priceSymbolEur(s, fxCache) });
}

/**
 * Turns an upstream failure into a stable, safe reason.
 *
 * The exchange helpers embed up to 300 characters of the raw response in their error
 * message, and that message used to be returned to the browser and stored verbatim on
 * the account. Those bodies can carry request ids, internal hostnames and account
 * context. Each reason below is still actionable for the user, which is the only part
 * of the detail that was ever worth showing.
 */
export function describeCexSyncFailure(raw: string): string {
  if (/\b(401|403)\b|unauthorized|invalid api|invalid key|signature|permission denied/i.test(raw)) {
    return "credentials_rejected";
  }
  if (/\b429\b|rate limit|too many requests/i.test(raw)) return "rate_limited_by_exchange";
  // Kraken: EGeneral:Temporary lockout (ban temporaire IP/cle, ~15-60 min) et
  // EGeneral:Invalid nonce (deux clients partagent la meme cle API). Les deux
  // exigent d'ATTENDRE sans retry, pas une reconnexion des credentials.
  if (/temporary lockout|egeneral|invalid nonce|nonce.*(too small|too low|invalid|expired|not increasing)/i.test(raw)) {
    return "rate_limited_by_exchange";
  }
  if (/timeout|timed out|aborted|etimedout|econnreset|enotfound|fetch failed/i.test(raw)) {
    return "exchange_unreachable";
  }
  const status = raw.match(/\bHTTP (\d{3})\b/);
  if (status) return `exchange_http_${status[1]}`;
  return "sync_failed";
}

/**
 * One sync at a time per CEX account (audit of 10/11, point 11). Two syncs of the same account
 * used to run side by side, and whichever finished last replaced the holdings, whatever the order
 * in which the exchange had answered. The lock lives in the shared cache (Redis SET NX), so it
 * holds across API instances; its lifetime outlasts a slow sync, and it is released at the end.
 * A sync that outlives the lifetime has lost the lock: each holder has its own token, and one
 * that no longer owns the key writes nothing and leaves the newer lock alone.
 */
export const CEX_SYNC_LOCK_TTL_MS = 3 * 60_000;
export const cexSyncLockKey = (accountId: string) => `cex_sync:${accountId}`;
/**
 * Exchanges and the relay see one address for every user: after an attempt, the same user does not
 * reach the same exchange again for this long, whatever the attempt gave. The key is not the
 * account's, so deleting and creating it again changes nothing.
 */
const CEX_SYNC_PAUSE_MS = 20_000;
export const cexSyncPauseKey = (userId: string, provider: string) => `cex_sync_pause:${userId}:${provider}`;

export async function cexPlugin(app: FastifyInstance, deps: CexPluginDeps) {
  const { prisma } = deps;
  const stockPriceCache = toStockPriceCache(deps.sharedCache);
  const syncLocks: CacheStore = deps.sharedCache ?? new MemoryCacheStore();

  app.get("/api/cex/prices", async (req, reply) => {
    const expectedToken = apiConfig.integrations.gsheetApiToken;
    const presented = req.headers["x-gsheet-token"];
    // Constant time, like the admin token: `!==` leaks the shared secret one byte at
    // a time to anyone who can measure the response, and this token opens the whole
    // /api/gsheet surface.
    if (!expectedToken || typeof presented !== "string" || !safeEq(presented, expectedToken)) {
      return reply.code(401).send({ error: "unauthorized" });
    }

    const query = req.query as Record<string, unknown>;
    const raw = String(query.symbols ?? "");
    if (!raw) return reply.code(400).send({ error: "missing_symbols" });
    const requested = raw.split(",").map((symbol) => symbol.trim().toUpperCase()).filter(Boolean);
    if (requested.length === 0) return reply.code(400).send({ error: "empty_symbols" });
    if (requested.length > 50) return reply.code(400).send({ error: "too_many_symbols", max: 50 });
    const symbols = [...new Set(requested)];
    if (symbols.some((symbol) => !/^[A-Z0-9][A-Z0-9._:-]{0,31}$/.test(symbol))) {
      return reply.code(400).send({ error: "invalid_symbols" });
    }

    const prices: Record<string, CexPriceResult> = Object.fromEntries(
      symbols.map((symbol) => [symbol, { priceEur: null, source: null }]),
    );
    const isStocks = String(query.bucket ?? "").toLowerCase() === "stocks";

    if (isStocks) {
      const missing: string[] = [];
      await Promise.all(symbols.map(async (symbol) => {
        const cached = await stockPriceCache?.get(`stockprice:${symbol}`).catch(() => null);
        if (cached?.priceEur && cached.priceEur > 0) prices[symbol] = cached;
        else missing.push(symbol);
      }));

      const relayUrl = getStockRelayUrl();
      const relayToken = resolveRelayToken(process.env);
      if (missing.length > 0 && relayUrl && relayToken) {
        const fresh = await fetchStockPricesViaRelay(missing, { relayUrl, relayToken });
        await Promise.all(Object.entries(fresh).map(async ([symbol, price]) => {
          prices[symbol] = price;
          await stockPriceCache?.set(`stockprice:${symbol}`, price, STOCK_PRICE_TTL_MS).catch(() => {});
        }));
      }
      return { prices };
    }

    // v4.16.35: Bitpanda ticker-first (authoritative null for delisted assets like APP).
    // Symbols listed on the public ticker resolve there; the rest keep DefiLlama fallback.
    if (String(query.provider ?? "").toLowerCase() === "bitpanda") {
      const tickerPrices = await priceSymbolsViaBitpandaTicker(symbols);
      const missing = symbols.filter((symbol) => tickerPrices[symbol] == null);
      for (const [symbol, price] of Object.entries(tickerPrices)) prices[symbol] = price;
      if (missing.length > 0) {
        await Promise.all(missing.map(async (symbol) => {
          prices[symbol] = await priceSymbolEur(symbol, deps.sharedCache);
        }));
      }
      return { prices };
    }

    // Keep authenticated batch requests bounded even when upstream pricing is slow.
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(5, symbols.length) }, async () => {
      while (cursor < symbols.length) {
        const symbol = symbols[cursor++]!;
        prices[symbol] = await priceSymbolEur(symbol, deps.sharedCache);
      }
    }));
    return { prices };
  });

  app.get("/api/cex/accounts", async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: "not_authenticated" });
    const accounts = await prisma.cexAccount.findMany({
      where: { userId: req.user.id },
      orderBy: { createdAt: "asc" },
      include: { holdings: { orderBy: [{ provider: "asc" }, { bucket: "asc" }, { symbol: "asc" }] } },
    });
    return {
      accounts: accounts.map((account) => ({
        id: account.id,
        provider: account.provider,
        label: account.label,
        lastSyncAt: account.lastSyncAt,
        lastSyncStatus: account.lastSyncStatus,
        lastSyncError: account.lastSyncError,
        holdings: account.holdings.map((h) => ({ id: h.id, symbol: h.symbol, bucket: h.bucket, balance: h.balance, priceEur: h.priceEur, valueEur: h.valueEur, source: h.source, updatedAt: h.updatedAt })),
      })),
    };
  });

  app.post("/api/cex/accounts", async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: "not_authenticated" });
    const parsed = CexAccountBodySchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_body", message: parsed.error.issues[0]?.message ?? "invalid body" });
    const body = parsed.data;
    // Bitpanda needs apiKey only. OKX additionally requires a passphrase.
    const credentials = body.provider === "okx"
      ? (body.apiKey && body.apiSecret && body.apiPassphrase ? { apiKey: body.apiKey, apiSecret: body.apiSecret, apiPassphrase: body.apiPassphrase } satisfies OkxCredentials : null)
      : (body.provider === "binance" || body.provider === "bitfinex" || body.provider === "bybit" || body.provider === "coinbase" || body.provider === "kraken")
      ? (body.apiKey && body.apiSecret ? { apiKey: body.apiKey, apiSecret: body.apiSecret } satisfies BinanceCredentials : null)
      : (body.apiKey ? { apiKey: body.apiKey } satisfies BitpandaCredentials : null);
    if (!credentials) return reply.code(400).send({ error: "missing_credentials" });
    const account = await prisma.cexAccount.upsert({
      where: { userId_provider: { userId: req.user.id, provider: body.provider } },
      create: { userId: req.user.id, provider: body.provider, label: body.label ?? null, encryptedCredentials: encryptJson(credentials), lastSyncStatus: "configured" },
      update: { label: body.label ?? null, encryptedCredentials: encryptJson(credentials), lastSyncStatus: "configured", lastSyncError: null },
      select: { id: true, provider: true, label: true, lastSyncStatus: true },
    });
    return { account };
  });

  app.delete("/api/cex/accounts/:id", async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: "not_authenticated" });
    const { id } = CexAccountParamsSchema.parse(req.params);
    const account = await prisma.cexAccount.findUnique({ where: { id }, select: { id: true, userId: true } });
    if (!account || account.userId !== req.user.id) return reply.code(404).send({ error: "not_found" });
    await prisma.cexAccount.delete({ where: { id } });
    return { ok: true };
  });

  app.post("/api/cex/accounts/:id/sync", async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: "not_authenticated" });
    const { id } = CexAccountParamsSchema.parse(req.params);
    const account = await prisma.cexAccount.findUnique({ where: { id } });
    if (!account || account.userId !== req.user.id) return reply.code(404).send({ error: "not_found" });
    // P2-DATA-KRAKEN-VIA-API : un seul appelant de la cle Kraken. Le site ne l'appelle
    // plus ; le seul chemin est /api/gsheet/kraken/balances, a la demande du classeur.
    // Aucune ecriture du compte : son dernier etat reste lisible.
    if (account.provider === "kraken") return reply.code(409).send({ error: "sync_failed", message: "kraken_sync_via_gsheet_only" });
    const pauseKey = cexSyncPauseKey(account.userId, account.provider);
    if (await syncLocks.get(pauseKey)) {
      if (account.lastSyncStatus !== "ok") return reply.code(429).send({ error: "sync_failed", message: "sync_too_soon" });
      const kept = await prisma.cexHolding.findMany({ where: { accountId: account.id }, select: { valueEur: true } });
      return { ok: true, rows: kept.length, totalEur: kept.reduce((sum, h) => sum + (h.valueEur ?? 0), 0) };
    }
    const syncLock = cexSyncLockKey(account.id);
    const owner = randomBytes(16).toString("hex");
    if (!(await syncLocks.add(syncLock, owner, CEX_SYNC_LOCK_TTL_MS))) {
      return reply.code(409).send({ error: "sync_failed", message: "sync_in_progress" });
    }
    const ownsLock = async () => (await syncLocks.get(syncLock)) === owner;
    // Read under the lock: the fence below refuses to overwrite a sync committed after this point.
    let fence: Date | null = account.lastSyncAt;
    try {
      await syncLocks.set(pauseKey, true, CEX_SYNC_PAUSE_MS);
      fence = (await prisma.cexAccount.findUnique({ where: { id }, select: { lastSyncAt: true } }))?.lastSyncAt ?? null;
      const rows = account.provider === "binance"
        ? await fetchBinanceRows(decryptJson<BinanceCredentials>(account.encryptedCredentials))
        : account.provider === "bybit"
        ? await fetchBybitRows(decryptJson<BybitCredentials>(account.encryptedCredentials))
        : account.provider === "coinbase"
        ? await fetchCoinbaseRows(decryptJson<CoinbaseCredentials>(account.encryptedCredentials))
        : account.provider === "okx"
        ? await fetchOkxRows(decryptJson<OkxCredentials>(account.encryptedCredentials))
        : account.provider === "bitfinex"
        ? await fetchBitfinexRows(decryptJson<BitfinexCredentials>(account.encryptedCredentials))
        : await fetchBitpandaRows(decryptJson<BitpandaCredentials>(account.encryptedCredentials));
      const holdings = await pricedRows(rows, stockPriceCache, deps.sharedCache);
      // Return the body without send() inside this block: Fastify then answers after the lock is released.
      if (!(await ownsLock())) { reply.code(409); return { error: "sync_failed", message: "sync_in_progress" }; }
      // The lock check above and the writes are not atomic. The account row is: it is claimed
      // first, only if no other sync committed meanwhile, and stays locked until the commit.
      const written = await prisma.$transaction(async (tx) => {
        const claim = await tx.cexAccount.updateMany({ where: { id: account.id, lastSyncAt: fence }, data: { lastSyncAt: new Date(), lastSyncStatus: "ok", lastSyncError: null } });
        if (claim.count === 0) return false;
        await tx.cexHolding.deleteMany({ where: { accountId: account.id } });
        if (holdings.length > 0) {
          await tx.cexHolding.createMany({
            data: holdings.map((h) => ({ accountId: account.id, provider: account.provider, symbol: h.symbol, bucket: h.bucket, balance: h.balance, priceEur: h.priceEur, valueEur: h.valueEur, source: h.priceSource ? `${h.source}:${h.priceSource}` : h.source })),
          });
        }
        return true;
      });
      if (!written) { reply.code(409); return { error: "sync_failed", message: "sync_in_progress" }; }
      return { ok: true, rows: holdings.length, totalEur: holdings.reduce((sum, h) => sum + (h.valueEur ?? 0), 0) };
    } catch (e) {
      const raw = e instanceof Error ? e.message : String(e);
      // The raw text stays in the server log, where it is useful, and never reaches
      // the response or the stored record.
      console.error(`[cex] sync failed for ${account.provider} account ${account.id}:`, raw);
      const reason = describeCexSyncFailure(raw);
      if (await ownsLock().catch(() => false)) {
        await prisma.cexAccount.updateMany({ where: { id: account.id, lastSyncAt: fence }, data: { lastSyncAt: new Date(), lastSyncStatus: "error", lastSyncError: reason } }).catch(() => {});
      }
      reply.code(502);
      return { error: "sync_failed", message: reason };
    } finally {
      // Read then delete, not atomic: the window is one cache round trip, after a three minute sync.
      if (await ownsLock().catch(() => false)) await syncLocks.delete(syncLock).catch(() => {});
    }
  });
}
