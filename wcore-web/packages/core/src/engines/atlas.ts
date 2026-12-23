// Moteur de soldes de la zone ATLAS de LayerZero Zero (chaîne ZERO_ATLAS, chainId 33003).
//
// Les soldes ne se lisent pas par RPC : `/zone-rpc` ne sert qu'à ajouter le réseau dans un
// portefeuille (« Not for trading or balances », docs.atlas.layerzero.network/api). On lit
// `atlas.getBalances` sur l'API publique ATLAS : une ligne par actif et par place (`staked`,
// `cross`, `isolated`), `total` en chaîne décimale exacte à 12 décimales.
//
// Règles :
// - encaisse réglée seulement : somme des `total` de toutes les places, sans PnL latent des perps.
//   Les places sont disjointes : la doc d'atlas.getBalances donne une ligne par actif « in each
//   place the account holds it » (position de staking, unité cross, unité isolée d'un marché) ;
// - compte inconnu (-12015) = portefeuille vide, sans erreur ;
// - toute autre erreur ou réponse invalide est levée, jamais lue comme un solde nul ;
// - seuls les actifs de LLAMA_ID_MAP sont valorisés ; un autre actif garde son solde, sans prix.

import { getChain } from "../chains/index.js";
import { isAtlasBalanceChain } from "@wcore/shared";
import { linkAbortSignal } from "../abort.js";
import type { ChainConfig } from "../types.js";
import {
  CoinGeckoPriceSource,
  DefiLlamaPriceSource,
  DexScreenerPriceSource,
  GeckoTerminalPriceSource,
  JupiterPriceSource,
  MemoryPricingCache,
  OnchainV3PriceSource,
  priceTokenCascade,
  type IntraScanCache,
  type PricingCache,
  type PricingSourceSet,
  type PricingToken,
} from "../pricing/index.js";
import type { EvmWalletAssets, EvmWalletToken, WalletAssetPrice } from "./evm-types.js";
import { roundUnitPrice } from "../pricing/rounding.js";

export const ATLAS_UNKNOWN_ACCOUNT = -12015;
/** Budget court : un scan groupé attend ATLAS après le lot EVM, sans nouvelle tentative (scan.ts). */
const ATLAS_TIMEOUT_MS = 5_000;
/** Décimales de tous les actifs ATLAS (atlas.getAssets) ; `total` arrive déjà en unités décimales. */
const ATLAS_ASSET_DECIMALS = 8;
/** Échelle des montants ATLAS : `total` est exact à 12 décimales. */
const AMOUNT_SCALE = 12;
/** Contrat de l'API : `total` exact à 12 décimales au plus ; au-delà, la ligne est refusée, jamais tronquée. */
const DECIMAL_RE = /^-?\d+(?:\.\d{1,12})?$/;

const sharedPriceCache = new MemoryPricingCache();
const defaultSources: PricingSourceSet = {
  defillama: new DefiLlamaPriceSource(),
  dexscreener: new DexScreenerPriceSource(),
  geckoterminal: new GeckoTerminalPriceSource(sharedPriceCache),
  coingecko: new CoinGeckoPriceSource(),
  jupiter: new JupiterPriceSource(),
  onchainV3: new OnchainV3PriceSource(sharedPriceCache),
};

export interface AtlasBalanceRow {
  place: string;
  asset: string;
  total: string;
}

export interface AtlasScanOptions {
  sources?: PricingSourceSet;
  sharedPriceCache?: PricingCache;
  fxRate?: number;
  fetchImpl?: typeof fetch;
  intraScanCache?: IntraScanCache;
  signal?: AbortSignal;
  /** See DispatchOptions.onChainAnswered. */
  onChainAnswered?: () => void;
  /** Contrats demandés par l'appelant : ATLAS n'a pas de contrats, chacun reste « unknown ». */
  customTokens?: string[];
  /** Mode strict (seuls les contrats demandés) : aucun jeton ATLAS n'en est un, la liste reste vide. */
  strictTokens?: boolean;
}

export async function getAtlasWalletAssets(
  address: string,
  chainKey: string,
  opts: AtlasScanOptions = {},
): Promise<EvmWalletAssets> {
  const key = String(chainKey || "").trim().toUpperCase();
  const chain = getChain(key);
  if (!chain || !isAtlasBalanceChain(chain)) throw new Error(`unsupported ATLAS chain: ${chainKey}`);
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error(`invalid ATLAS account address`);
  if (!opts.fxRate) throw new Error("FX rate required in opts (use getEurUsdRate from ./fx.js)");
  const fxRate = opts.fxRate;
  const startTime = Date.now();
  const errors: string[] = [];

  const discoveryStart = Date.now();
  const rows = await fetchAtlasBalances(opts.fetchImpl ?? fetch, atlasAccountRpcUrl(chain), address, opts.signal);
  opts.onChainAnswered?.();
  const totals = sumByAsset(rows);
  const discoveryMs = Date.now() - discoveryStart;

  const priceCache = opts.sharedPriceCache ?? sharedPriceCache;
  const sources = opts.sources ?? (opts.sharedPriceCache
    ? {
        ...defaultSources,
        geckoterminal: new GeckoTerminalPriceSource(priceCache),
        onchainV3: new OnchainV3PriceSource(priceCache),
      }
    : defaultSources);
  const nativeSymbol = String(chain.CHAIN?.NATIVE_SYMBOL ?? "ZRO");

  const pricingStart = Date.now();
  const nativeBalance = totals.get(nativeSymbol) ?? 0;
  const native = await priceAtlasAsset(chain, nativeSymbol, nativeBalance, fxRate, sources, priceCache, errors, opts.intraScanCache);
  const nativeMs = Date.now() - pricingStart;

  const requested = [...new Set((opts.customTokens ?? []).map((t) => t.trim()).filter(Boolean))];
  // Mode strict : seuls les contrats demandés comptent, et aucun actif ATLAS n'en est un.
  const strict = opts.strictTokens === true && requested.length > 0;
  const tokens: EvmWalletToken[] = [];
  for (const [symbol, balance] of totals) {
    if (strict || symbol === nativeSymbol || balance === 0) continue;
    const priced = await priceAtlasAsset(chain, symbol, balance, fxRate, sources, priceCache, errors, opts.intraScanCache);
    tokens.push({ ...priced, contract: `atlas:${symbol}`, name: symbol, decimals: ATLAS_ASSET_DECIMALS });
  }
  const pricingMs = Date.now() - pricingStart - nativeMs;

  const totalValueEur = roundMoney((native.valueEur ?? 0) + tokens.reduce((sum, t) => sum + (t.valueEur ?? 0), 0));
  return {
    chain: chain.key.toLowerCase(),
    chainName: String(chain.CHAIN?.NAME ?? chain.key),
    native,
    tokens,
    errors,
    totalValueEur,
    scanMs: Date.now() - startTime,
    phases: { nativeMs, discoveryMs, balancesMs: 0, pricingMs },
    ...(requested.length > 0
      ? { requestedTokens: requested.map((contract) => ({ contract, status: "unknown" as const, reason: "ATLAS has no token contracts" })) }
      : {}),
  };
}

function atlasAccountRpcUrl(chain: ChainConfig): string {
  const base = chain.API?.REST_URL;
  if (typeof base !== "string" || !base) throw new Error(`ATLAS API URL missing for ${chain.key}`);
  return `${base.replace(/\/+$/, "")}/account/rpc`;
}

/**
 * Lignes de solde du compte ; [] pour un compte inconnu ; lève sur toute autre erreur.
 * Les messages levés sont des codes locaux : jamais le texte renvoyé par ATLAS, qui pourrait
 * reprendre l'adresse interrogée et partirait dans les réponses et les journaux.
 */
export async function fetchAtlasBalances(
  rawFetch: typeof fetch,
  url: string,
  address: string,
  signal?: AbortSignal,
): Promise<AtlasBalanceRow[]> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ATLAS_TIMEOUT_MS);
  const unlink = linkAbortSignal(signal, ctrl);
  let body: unknown;
  try {
    let res: Response;
    try {
      res = await rawFetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "atlas.getBalances", params: { accountAddress: address } }),
        signal: ctrl.signal,
      });
    } catch {
      if (signal?.aborted) throw new Error("atlas.getBalances: aborted");
      throw new Error(ctrl.signal.aborted ? "atlas.getBalances: timeout" : "atlas.getBalances: network error");
    }
    if (!res.ok) throw new Error(`atlas.getBalances: HTTP ${res.status}`);
    try {
      body = await res.json();
    } catch {
      throw new Error("atlas.getBalances: invalid response");
    }
  } finally {
    clearTimeout(timer);
    unlink();
  }
  const envelope = body as { result?: unknown; error?: { code?: unknown; message?: unknown } } | null;
  if (envelope && typeof envelope === "object" && envelope.error) {
    if (envelope.error.code === ATLAS_UNKNOWN_ACCOUNT) return [];
    const code = Number.isSafeInteger(envelope.error.code) ? String(envelope.error.code) : "unknown";
    throw new Error(`atlas.getBalances: error ${code}`);
  }
  if (!envelope || !Array.isArray(envelope.result)) throw new Error("atlas.getBalances: invalid response");
  return envelope.result.map((row) => {
    const r = row as Partial<AtlasBalanceRow> | null;
    if (!r || typeof r.asset !== "string" || !r.asset || typeof r.total !== "string" || !DECIMAL_RE.test(r.total)) {
      throw new Error("atlas.getBalances: invalid balance row");
    }
    return { place: String(r.place ?? ""), asset: r.asset.toUpperCase(), total: r.total };
  });
}

/** Somme exacte des `total` par actif, toutes places confondues. */
export function sumByAsset(rows: readonly AtlasBalanceRow[]): Map<string, number> {
  const scaled = new Map<string, bigint>();
  for (const row of rows) scaled.set(row.asset, (scaled.get(row.asset) ?? 0n) + toScaled(row.total));
  const out = new Map<string, number>();
  for (const [asset, value] of scaled) out.set(asset, fromScaled(value));
  return out;
}

function toScaled(decimal: string): bigint {
  const negative = decimal.startsWith("-");
  const [whole = "0", fraction = ""] = (negative ? decimal.slice(1) : decimal).split(".");
  const digits = BigInt(whole + fraction.slice(0, AMOUNT_SCALE).padEnd(AMOUNT_SCALE, "0"));
  return negative ? -digits : digits;
}

function fromScaled(value: bigint): number {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const divisor = 10n ** BigInt(AMOUNT_SCALE);
  const fraction = (abs % divisor).toString().padStart(AMOUNT_SCALE, "0").replace(/0+$/, "");
  const text = `${(abs / divisor).toString()}${fraction ? `.${fraction}` : ""}`;
  return Number(negative ? `-${text}` : text);
}

async function priceAtlasAsset(
  chain: ChainConfig,
  symbol: string,
  balance: number,
  fxRate: number,
  sources: PricingSourceSet,
  cache: PricingCache,
  errors: string[],
  intraScanCache?: IntraScanCache,
): Promise<WalletAssetPrice> {
  // Solde nul : rien à valoriser, aucun appel de prix (cas de la plupart des adresses scannées).
  if (balance === 0) return { symbol, balance, priceEur: null, valueEur: 0 };
  const llamaId = chain.LLAMA_ID_MAP?.[symbol];
  if (!llamaId) {
    if (balance !== 0) errors.push(`${symbol} price: unsupported ATLAS asset`);
    return { symbol, balance, priceEur: null, valueEur: null };
  }
  // Chaque actif ATLAS est valorisé comme un natif : identifiant DefiLlama et CoinGecko fixés ici,
  // jamais deviné depuis un contrat (il n'y en a pas dans la zone).
  const assetChain: ChainConfig = {
    ...chain,
    CHAIN: {
      ...chain.CHAIN,
      NATIVE_SYMBOL: symbol,
      NATIVE_NAME: symbol,
      NATIVE_LLAMA_ID: llamaId,
      NATIVE_GECKO_ID: llamaId.startsWith("coingecko:") ? llamaId.slice("coingecko:".length) : undefined,
    },
  };
  const token: PricingToken = {
    key: `native@${chain.key.toLowerCase()}:${symbol.toLowerCase()}`,
    contract: "native",
    symbol,
    name: symbol,
    chain: assetChain,
    isNative: true,
  };
  const priced = await priceTokenCascade({ token, fxRate, cache, sources, intraScanCache });
  if (priced.reason) errors.push(`${symbol} price: ${priced.reason}`);
  return {
    symbol,
    balance,
    priceEur: priced.priceEur == null ? null : roundUnitPrice(priced.priceEur),
    valueEur: priced.priceEur == null ? null : roundMoney(balance * priced.priceEur),
    priceSource: priced.source ?? null,
    // STALE_IS_NOT_FRESH : un prix repris du cache périmé le reste, comme dans le moteur EVM.
    ...(priced.stale ? { priceStale: true, priceTs: priced.priceTs } : {}),
  };
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}
