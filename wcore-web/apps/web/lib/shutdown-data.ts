// Lecture cote serveur des pages de fermeture : meme registre que /sentinel.
import { getApiUrl } from "./api";
import { asSentinelChainsResponse, type SentinelChainView } from "./sentinel-view";
import type { ReadChain } from "./shutdown-pages";

/** Registre indisponible = erreur (5xx), jamais une page « indisponible » que les moteurs indexeraient. */
export async function fetchRegistry(): Promise<SentinelChainView[]> {
  const res = await fetch(`${getApiUrl()}/api/sentinel/chains`, { next: { revalidate: 600 } });
  const data = res.ok ? asSentinelChainsResponse(await res.json()) : null;
  if (!data) throw new Error("Sentinel registry unavailable");
  return data.chains;
}

export async function fetchReadChains(): Promise<ReadChain[] | null> {
  try {
    const res = await fetch(`${getApiUrl()}/api/chains`, { next: { revalidate: 3600 } });
    const body = res.ok ? ((await res.json()) as { chains?: unknown }) : null;
    return Array.isArray(body?.chains) ? (body.chains as ReadChain[]) : null;
  } catch {
    return null;
  }
}

/** Heure du rendu serveur, lue hors du composant. */
export const renderTime = (): number => Date.now();
