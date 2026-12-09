// Chaînes dont les soldes ne se lisent pas par RPC EVM.
// Zero ATLAS (33003) : adresses 0x de 40 caractères, mais son RPC ne sert qu'à ajouter le réseau
// dans un portefeuille et renvoie toujours un solde nul ; les soldes viennent de l'API ATLAS
// (packages/core/src/engines/atlas.ts). Ces chaînes sont exclues des scans, sondes et
// vérifications RPC EVM.

export const ATLAS_BALANCE_SOURCE = "ATLAS_ACCOUNT_RPC";

/** Chaînes propres au site, absentes du registre @wcore/chains (généré depuis les .gs du classeur). */
export const WEB_ONLY_CHAIN_KEYS = ["ZERO_ATLAS"] as const;

export function isAtlasBalanceChain(chain: { FLAGS?: Record<string, unknown> } | null | undefined): boolean {
  return chain?.FLAGS?.BALANCE_SOURCE === ATLAS_BALANCE_SOURCE;
}

/** Clé de la zone ATLAS, casse indifférente : le moteur ATLAS renvoie la clé en minuscules (atlas.ts). */
export function isAtlasChainKey(chainKey: string | null | undefined): boolean {
  return typeof chainKey === "string" && chainKey.trim().toUpperCase() === "ZERO_ATLAS";
}
