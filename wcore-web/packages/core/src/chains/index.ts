// Manually maintained — do NOT regenerate: this index merges WEB_CHAIN_OVERRIDES
// (see below) on top of @wcore/chains, which build-chains-index.mjs does not know about.
// Source: @wcore/chains (142 chains from wcore-web/chain-registry) + 0 local web-only chains.
// v4.16.66(web): les overrides web-only (RPC.MAX_LOG_RANGE) sont fusionnés
// par-dessus le dist gsheet — voir web-overrides.ts. Le gsheet ne connaît pas
// ce champ, sans override la fenêtre par défaut (5000 blocs) part non bornée
// sur des nœuds qui la rejettent (CITREA/HYPEREVM/SEI/MOONRIVER/FLARE...).

import {
  chains as gsheetChains,
} from "@wcore/chains";
import type { ChainConfig } from "@wcore/chains/types";
import { WEB_CHAIN_OVERRIDES, WEB_RPC_REPLACEMENTS } from "./web-overrides.js";
import { ZERO_ATLAS } from "../web-chains/ZERO_ATLAS.js";
import { isRetiredChain } from "@wcore/shared";

// Local web-only chains (not yet ported to wcore-gsheet/src/*.gs).

// Keep stale upstream/generated registries from resurrecting a removed chain.
const merged = Object.fromEntries(Object.entries(gsheetChains).filter(([key, chain]) =>
  !isRetiredChain(key) && !isRetiredChain(chain.key) && !isRetiredChain(String(chain.CHAIN?.CHAIN_ID)),
)) as Record<string, ChainConfig>;
for (const [overrideKey, override] of Object.entries(WEB_CHAIN_OVERRIDES)) {
  const base = merged[overrideKey];
  if (!base) continue;
  merged[overrideKey] = { ...base, RPC: { ...base.RPC, ...override.RPC }, CHAIN: { ...base.CHAIN, ...override.CHAIN } };
  if (override.API) merged[overrideKey].API = { ...base.API, ...override.API };
  if (override.FLAGS) merged[overrideKey].FLAGS = { ...base.FLAGS, ...override.FLAGS };
}
for (const [key, chain] of Object.entries(merged)) {
  const endpoints = chain.RPC?.ENDPOINTS;
  if (!endpoints?.some((url) => url in WEB_RPC_REPLACEMENTS)) continue;
  const kept = endpoints.map((url) => (url in WEB_RPC_REPLACEMENTS ? WEB_RPC_REPLACEMENTS[url] : url)).filter((url): url is string => !!url);
  merged[key] = { ...chain, RPC: { ...chain.RPC, ENDPOINTS: kept } };
}
// Chaînes propres au site, hors du dossier chains/ (le test Phase 3 exige un .gs pour chaque fichier
// de ce dossier) : Zero ATLAS (33003), lue par l'API ATLAS, voir web-chains/ZERO_ATLAS.ts.
for (const webChain of [ZERO_ATLAS]) {
  if (isRetiredChain(webChain.key) || isRetiredChain(String(webChain.CHAIN?.CHAIN_ID))) continue;
  if (merged[webChain.key]) throw new Error(`web-only chain ${webChain.key} collides with the registry`);
  merged[webChain.key] = webChain;
}

export const chains = merged as typeof gsheetChains;

export type ChainKey = keyof typeof chains;

export const chainList: readonly ChainConfig[] = Object.values(chains);

export function getChain(key: string): ChainConfig | undefined {
  return (chains as Record<string, ChainConfig>)[key];
}
