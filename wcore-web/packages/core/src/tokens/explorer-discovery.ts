import { isAtlasBalanceChain } from "@wcore/shared";
import { getChain } from "../chains/index.js";
import type { DiscoveredToken } from "./types.js";
import type { CacheStore } from "../cache/index.js";
import { METADATA_CACHE_TTL_MS } from "../cache/index.js";
import { readBoundedJson } from "../rpc/bounded-json.js";
import { prefetchTokenLogo, resolveTokenLogoCachedOrFallback } from "./token-logo-resolver.js";

interface ExplorerTokenResult {
  tokens: DiscoveredToken[];
  errors: string[];
}

// Blockscout Pro API — endpoint universel avec chain_id + apikey.
// Docs: https://docs.blockscout.com/devs/pro-api-responses-and-routes
// Seules les chaînes listées sur https://chains.blockscout.com/ sont supportées par la Pro API.
// Une chaîne non supportée répond 404 : chaque lecture serait dite incomplète. Ne pas l'ajouter ici.
// Retirées le 2026-12-23, absentes de l'annuaire : EDU_CHAIN, GENSYN, ICB_NETWORK, MATCHAIN, MODE.
// BSC (56) et AVALANCHE (43114) exclus — utilisent BscScan/SnowTrace (Etherscan fork).
const BLOCKSCOUT_CHAIN_IDS: Record<string, number> = {
  // WCORE existantes avec Blockscout Pro API confirmé
  ETHEREUM: 1,
  OPTIMISM: 10,
  ROOTSTOCK: 30,
  GNOSIS: 100,
  SHIBARIUM: 109,
  FUSE: 122,
  UNICHAIN: 130,
  POLYGON: 137,
  HASHKEY: 177,
  TAC: 239,
  FVM: 314,
  ZKSYNC_ERA: 324,
  SHAPE: 360,
  ASTAR: 592,
  FLOW: 747,
  ZETACHAIN: 7000,
  LISK: 1135,
  STORY: 1514,
  REYA: 1729,
  SONEIUM: 1868,
  WORLDCHAIN: 480,
  MEGAETH: 4326,
  INK: 57073,
  BASE: 8453,
  ARBITRUM_ONE: 42161,
  ARBITRUM_NOVA: 42170,
  CELO: 42220,
  ETHERLINK: 42793,
  IMMUTABLE: 13371,
  SCROLL: 534352,
  ETHEREUM_CLASSIC: 61,
  ZILLIQA_EVM: 32769,
  // Chaînes Blockscout Pro API ajoutées (2026-05-18)
  BXN: 488,
  EDEN: 714,
  WORLD_MOBILE: 869,
  PLAYNANCE_PLAYBLOCK: 1829,
  LIGHTLINK: 1890,
  KITEAI: 2366,
  AWAJI: 6497,
  NUMINE: 8021,
  IOTA_EVM: 8822,
  CREDITCOIN: 102030,
  NEON: 245022934,
};

const MAX_ANSWER_BYTES = 8 * 1024 * 1024;
const BLOCKSCOUT_PRO_URL = "https://api.blockscout.com/v2/api";

// Explorateurs Blockscout tenus par les chaînes elles-mêmes, sans clé, absents de la Pro API. Chacun a répondu le
// 2026-12-23 à une adresse active et à une adresse vide. Ils voient les jetons reçus il y a longtemps, hors de portée de
// la recherche dans les blocs récents, mais peuvent être en retard : ils la complètent sans la remplacer
// (hasExplorerDiscovery reste faux pour eux).
// Volontairement absents : Merlin, dont l'explorateur refuse au bout de trois demandes (429), puis ses nœuds aussi ; Shido,
// Somnia et Vana, sans Multicall3 : chaque jeton de plus coûte une demande, et les nœuds de Shido ne suivent plus.
const HOSTED_BLOCKSCOUT_HOSTS: Record<string, string> = {
  AURORA: "explorer.aurora.dev",
  B2: "backend-blockscout.bsquared.network",
  CYBER: "cyberscan.co",
  FLARE: "flare-explorer.flare.network",
  HEMI: "explorer.hemi.xyz",
  LENS: "explorer.lens.xyz",
  METIS: "andromeda-explorer.metis.io",
  MEZO: "api.explorer.mezo.org",
  MOCA: "scan.mocachain.org",
  MORPH: "explorer-api.morph.network",
  OPENLEDGER: "scan.openledger.xyz",
  ROLLUX: "explorer.rollux.com",
  SKALE: "elated-tan-skat.explorer.mainnet.skalenodes.com",
  XRPLEVM: "explorer.xrplevm.org",
};

const blockscoutCooldownUntil = new Map<string, number>();

export function resetBlockscoutExplorerStateForTests(): void {
  blockscoutCooldownUntil.clear();
}

/** Vrai si la réponse de l'explorateur suffit, sans recherche dans les blocs : Pro API seulement. */
export function hasExplorerDiscovery(chainKey: string): boolean {
  return Boolean(BLOCKSCOUT_CHAIN_IDS[chainKey.toUpperCase()]);
}

/**
 * True if a token received long ago can escape every reading: no explorer lists the tokens of an address, only recent
 * blocks and our own lists do.
 */
export function readsOnlyRecentTokens(chainKey: string): boolean {
  const key = chainKey.toUpperCase();
  const chain = getChain(key);
  return chain?.vm === "EVM" && !isAtlasBalanceChain(chain) && !BLOCKSCOUT_CHAIN_IDS[key] && !HOSTED_BLOCKSCOUT_HOSTS[key];
}

export async function discoverTokensFromExplorer(
  address: string,
  chainKey: string,
  fetchImpl: typeof fetch = fetch,
  cache?: CacheStore,
  signal?: AbortSignal,
): Promise<ExplorerTokenResult> {
  const normalizedChain = chainKey.toUpperCase();
  const chainId = BLOCKSCOUT_CHAIN_IDS[normalizedChain];
  const hostedHost = chainId ? undefined : HOSTED_BLOCKSCOUT_HOSTS[normalizedChain];
  if (!chainId && !hostedHost) return { tokens: [], errors: [] };

  if (getEnv("BLOCKSCOUT_DISABLE") === "1") {
    return { tokens: [], errors: [`explorer disabled for ${normalizedChain}`] };
  }

  const apiKey = getEnv("BLOCKSCOUT_API_KEY");
  if (!apiKey && !hostedHost) return { tokens: [], errors: [`no BLOCKSCOUT_API_KEY for ${normalizedChain}`] };

  const cooldownUntil = blockscoutCooldownUntil.get(normalizedChain) ?? 0;
  if (cooldownUntil > Date.now()) {
    return { tokens: [], errors: [`explorer cooldown active for ${normalizedChain}`] };
  }

  const errors: string[] = [];
  const timeoutMs = getPositiveEnvNumber("BLOCKSCOUT_TIMEOUT_MS", 2500);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const stop = () => controller.abort();
  if (signal?.aborted) stop();
  signal?.addEventListener("abort", stop, { once: true });

  try {
    const query = `module=account&action=tokenlist&address=${address.toLowerCase()}`;
    const url = hostedHost ? `https://${hostedHost}/api?${query}` : `${BLOCKSCOUT_PRO_URL}?${query}&chain_id=${chainId}&apikey=${apiKey}`;
    console.log(`[Blockscout] Calling ${normalizedChain} (${hostedHost ?? `chain_id=${chainId}`})`);
    const res = await fetchImpl(url, { headers: { accept: "application/json" }, signal: controller.signal });
    console.log(`[Blockscout] ${normalizedChain} response: ${res.status}`);
    if (!res.ok) {
      if (shouldCooldown(res.status)) startCooldown(normalizedChain);
      errors.push(`explorer HTTP ${res.status} for ${normalizedChain}`);
      return { tokens: [], errors };
    }
    const data = (await readBoundedJson(res, MAX_ANSWER_BYTES)) as {
      status?: string;
      message?: string;
      result?: Array<{
        contractAddress?: string;
        tokenSymbol?: string;
        symbol?: string;
        tokenName?: string;
        name?: string;
        tokenDecimal?: string;
        decimals?: string;
        type?: string;
      }>;
    };

    // Une réponse sans liste n'est jamais une adresse vide : la lecture passerait pour complète. Blockscout dit « No tokens
    // found » (status "0") quand il n'y a rien. Pour la Pro API, dont la réponse propre dispense de chercher dans les blocs,
    // ce message reste signalé : la recherche suit alors (fiabilité mesurée par [explorer-check], evm-scan.ts).
    const noTokens = hostedHost !== undefined && data.status === "0" && data.message === "No tokens found";
    if (!noTokens && (data.status !== "1" || !Array.isArray(data.result))) {
      errors.push(`explorer API ${data.message || "unreadable answer"} for ${normalizedChain}`);
      return { tokens: [], errors };
    }

    const result = noTokens ? [] : data.result!;
    const maxTokenlist = getPositiveEnvNumber("BLOCKSCOUT_MAX_TOKENLIST", 500);
    let usable = 0;

    const tokens: DiscoveredToken[] = [];
    for (const item of result) {
      const contract = (item.contractAddress ?? "").toLowerCase();
      if (!contract || !/^0x[0-9a-f]{40}$/.test(contract)) continue;
      const listedDecimals = item.tokenDecimal ?? item.decimals;
      // Sans clé ni type certain, seuls les ERC-20 aux décimales connues : 18 par défaut fausserait le solde d'un facteur énorme.
      if (hostedHost && (item.type !== "ERC-20" || !/^\d+$/.test(String(listedDecimals ?? "")))) continue;
      const decimals = Number(listedDecimals ?? 18);
      const symbol = String(item.tokenSymbol ?? item.symbol ?? "");
      const name = String(item.tokenName ?? item.name ?? "");
      if (!symbol || symbol.length < 2) { console.log(`[Blockscout] Skip ${normalizedChain}: empty symbol for ${contract}`); continue; }
      if (name === "Unknown Token" || name === "" || symbol === "UNKNOWN") { console.log(`[Blockscout] Skip ${normalizedChain}: ${symbol} / ${name}`); continue; }
      if (isLikelySpam(symbol, name)) { console.log(`[Blockscout] Skip ${normalizedChain}: spam ${symbol}`); continue; }
      // Counted once the spam is out: anyone can send it, and it must not hide what the wallet holds.
      if (++usable > maxTokenlist) continue;
      const logoUrl = await resolveTokenLogoCachedOrFallback({ symbol, chainKey, contract, cache });
      prefetchTokenLogo({ symbol, chainKey, contract, cache, fetchImpl });
      const token: DiscoveredToken = {
        contract,
        symbol,
        name,
        decimals,
        source: "indexer",
        logoUrl,
        ...(decimals === 0 && (item.type === "ERC-721" || item.type === "ERC-1155") ? { nonFungible: true as const } : {}),
      };
      tokens.push(token);

      // Cache metadata so RPC fallback isn't needed on next scan.
      // Fire-and-forget: don't block the hot path on cache writes.
      if (cache) {
        const metaKey = `meta:${chainKey.toLowerCase()}:${contract}`;
        cache.set(metaKey, { token, errors: [] }, METADATA_CACHE_TTL_MS).catch((err) => {
          console.warn(`[explorer-discovery] cache.set failed for ${metaKey}:`, err instanceof Error ? err.message : String(err));
        });
      }
    }

    if (usable > maxTokenlist) errors.push(`explorer tokenlist too large for ${normalizedChain}: ${usable}`);
    return { tokens, errors };
  } catch (error) {
    // The end of the scan is no failure of the explorer.
    if (!signal?.aborted) startCooldown(normalizedChain);
    errors.push(`explorer error ${normalizedChain}: ${error instanceof Error ? error.message : String(error)}`);
    return { tokens: [], errors };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", stop);
  }
}

function getEnv(name: string): string | undefined {
  return typeof process !== "undefined" ? process.env[name] : undefined;
}

function getPositiveEnvNumber(name: string, fallback: number): number {
  const value = Number(getEnv(name));
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function shouldCooldown(status: number): boolean {
  return status === 402 || status === 403 || status === 429 || status >= 500;
}

function startCooldown(chainKey: string): void {
  const cooldownMs = getPositiveEnvNumber("BLOCKSCOUT_COOLDOWN_MS", 10 * 60_000);
  blockscoutCooldownUntil.set(chainKey, Date.now() + cooldownMs);
}

function isLikelySpam(symbol: string, name: string): boolean {
  if (symbol.startsWith("REALTOKEN-")) return false;
  return symbol.includes("http") || symbol.includes("www.") || symbol.includes(".com")
    || symbol.includes(".io") || symbol.includes(".cc") || symbol.includes(".xyz")
    || symbol.includes("claim") || symbol.includes("airdrop")
    || name.includes("http") || name.includes("www.") || name.includes(".com")
    || name.includes("Claim ") || name.includes("airdrop")
    || symbol === "!" || symbol.length > 20;
}
