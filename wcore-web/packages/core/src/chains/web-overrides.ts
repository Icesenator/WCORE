/**
 * Overrides web-only appliqués par-dessus @wcore/chains (généré depuis le
 * gsheet, qui ne connaît pas les champs spécifiques au scanner web).
 *
 * MAX_LOG_RANGE = plage max de blocs pour UN appel eth_getLogs. Sans cette
 * limite côté web, la fenêtre par défaut (DEFAULT_LOG_SCAN_BLOCKS = 5000) est
 * envoyée telle quelle et les nœuds bornés rejettent toute la découverte de
 * tokens (-32602/-32000 "block range too large") → scan marqué dégradé alors
 * que les soldes sont corrects.
 *
 * Valeurs relevées des erreurs runtime (2026-08-21) + configs historiques du
 * dépôt. Le dist @wcore/chains ne porte ce champ que pour BSC/DEGEN/MONAD/
 * SOMNIA/TAC/ZERO — toutes les autres chaînes listées ici en étaient dépourvues.
 */
export const WEB_CHAIN_OVERRIDES: Readonly<Record<string, { RPC?: { ENDPOINTS?: string[]; MAX_LOG_RANGE?: number; PAGINATE_LOGS?: boolean } }>> = {
  BASE: { RPC: { MAX_LOG_RANGE: 5000 } },
  BOTANIX: { RPC: { MAX_LOG_RANGE: 2000 } },
  CITREA: { RPC: { MAX_LOG_RANGE: 1000 } },
  CRONOS: { RPC: { MAX_LOG_RANGE: 2000 } },
  FLARE: { RPC: { MAX_LOG_RANGE: 30 } }, // nœud Flare : "maximum is set to 30"
  GRAVITY: { RPC: { MAX_LOG_RANGE: 2000 } },
  HYPEREVM: { RPC: { MAX_LOG_RANGE: 1000 } },
  MERLIN: { RPC: { MAX_LOG_RANGE: 5000 } },
  MORPH: { RPC: { MAX_LOG_RANGE: 5000 } },
  // 2026-11-09 : HTTP 400 -32602 au-delà de 1 000 blocs (rpc.openledger.xyz ; Pocket zkLink Nova).
  // PAGINATE_LOGS : la fenêtre de 5 000 blocs est découpée en segments de MAX_LOG_RANGE au lieu
  // d'être plafonnée (pas de troncature silencieuse de la découverte).
  OPENLEDGER: { RPC: { MAX_LOG_RANGE: 1000, PAGINATE_LOGS: true } },
  SEI: { RPC: { MAX_LOG_RANGE: 2000 } },
  // 2026-12-22 : seuls les deux hôtes de la fondation Solana acceptent encore la lecture des jetons
  // (getTokenAccountsByOwner), chacun avec son propre quota ; ils passent donc en premier. publicnode
  // la refuse après 3 s et Pocket aussitôt : ils ne servent qu'au solde natif. À quatre, la majorité
  // (3 voix) exige toujours un hôte hors de la fondation.
  SOLANA: { RPC: { ENDPOINTS: [
    "https://api.mainnet.solana.com",
    "https://api.mainnet-beta.solana.com",
    "https://solana-rpc.publicnode.com",
    "https://solana.api.pocket.network",
  ] } },
  // 2026-12-22 : rpc.stable.xyz refuse au-delà de 1 024 blocs (-32000).
  STABLE: { RPC: { MAX_LOG_RANGE: 1000, PAGINATE_LOGS: true } },
  ZKLINKNOVA: { RPC: { MAX_LOG_RANGE: 1000, PAGINATE_LOGS: true } },
};
