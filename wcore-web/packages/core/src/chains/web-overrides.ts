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
export const WEB_CHAIN_OVERRIDES: Readonly<Record<string, {
  RPC?: { ENDPOINTS?: string[]; MAX_LOG_RANGE?: number; PAGINATE_LOGS?: boolean };
  CHAIN?: { NATIVE_LLAMA_ID: string; NATIVE_GECKO_ID: string };
}>> = {
  // 2026-12-22, comme B2, CYBER, MATCHAIN et MERLIN : aucun nœud n'accepte plus de 1 000 blocs par appel.
  // La fenêtre de 5 000 blocs était refusée partout : aucun jeton découvert, lecture toujours dégradée.
  ASTAR: { RPC: { MAX_LOG_RANGE: 1000, PAGINATE_LOGS: true } },
  B2: { RPC: { MAX_LOG_RANGE: 1000, PAGINATE_LOGS: true } },
  BASE: { RPC: { MAX_LOG_RANGE: 5000 } },
  BOTANIX: { RPC: { MAX_LOG_RANGE: 2000 } },
  CITREA: { RPC: { MAX_LOG_RANGE: 1000 } },
  // 2026-12-22, comme PULSECHAIN et SHIDO_NETWORK : l'identifiant CoinGecko du registre n'a plus de prix
  // vivant (dernier prix vieux de huit ans pour « creditcoin », 214 h pour « shido », 146 h pour « pulsechain »).
  CREDITCOIN: { CHAIN: { NATIVE_LLAMA_ID: "coingecko:creditcoin-2", NATIVE_GECKO_ID: "creditcoin-2" } },
  CRONOS: { RPC: { MAX_LOG_RANGE: 2000 } },
  CYBER: { RPC: { MAX_LOG_RANGE: 1000, PAGINATE_LOGS: true } },
  FLARE: { RPC: { MAX_LOG_RANGE: 30 } }, // nœud Flare : "maximum is set to 30"
  GRAVITY: { RPC: { MAX_LOG_RANGE: 2000 } },
  HYPEREVM: { RPC: { MAX_LOG_RANGE: 1000 } },
  MATCHAIN: { RPC: { MAX_LOG_RANGE: 1000, PAGINATE_LOGS: true } },
  MERLIN: { RPC: { MAX_LOG_RANGE: 1000, PAGINATE_LOGS: true } },
  MORPH: { RPC: { MAX_LOG_RANGE: 5000 } },
  // 2026-11-09 : HTTP 400 -32602 au-delà de 1 000 blocs (rpc.openledger.xyz ; Pocket zkLink Nova).
  // PAGINATE_LOGS : la fenêtre de 5 000 blocs est découpée en segments de MAX_LOG_RANGE au lieu
  // d'être plafonnée (pas de troncature silencieuse de la découverte).
  OPENLEDGER: { RPC: { MAX_LOG_RANGE: 1000, PAGINATE_LOGS: true } },
  PULSECHAIN: { CHAIN: { NATIVE_LLAMA_ID: "coingecko:wrapped-pulse-wpls", NATIVE_GECKO_ID: "wrapped-pulse-wpls" } },
  SEI: { RPC: { MAX_LOG_RANGE: 2000 } },
  SHIDO_NETWORK: { CHAIN: { NATIVE_LLAMA_ID: "coingecko:shido-2", NATIVE_GECKO_ID: "shido-2" } },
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

/**
 * Adresses du registre remplacées (ou retirées : null) par le site, à la même place dans la liste.
 * 2026-12-22 : 1rpc.io a épuisé son quota (« You've reached the usage limit for your current plan ») et
 * prenait une des trois places interrogées à chaque lecture. Remplaçants vérifiés : identifiant de
 * chaîne et lecture Multicall3. Les chaînes à null gardent au moins trois nœuds qui répondent.
 * ZetaChain (arrêtée le 10/12/2026) : deux de ses trois nœuds n'existent plus ; il en faut deux qui
 * répondent pour constater l'arrêt (rpc/chain-head.ts).
 */
export const WEB_RPC_REPLACEMENTS: Readonly<Record<string, string | null>> = {
  "https://1rpc.io/arb": "https://arbitrum.gateway.tenderly.co",
  "https://1rpc.io/aurora": "https://1313161554.rpc.thirdweb.com",
  "https://1rpc.io/base": null,
  "https://1rpc.io/boba/eth": "https://288.rpc.thirdweb.com",
  "https://1rpc.io/celo": "https://celo-rpc.publicnode.com",
  "https://1rpc.io/core": null,
  "https://1rpc.io/eth": "https://1.rpc.thirdweb.com",
  "https://1rpc.io/hyperliquid": null,
  "https://1rpc.io/linea": "https://linea-rpc.publicnode.com",
  "https://1rpc.io/manta": null,
  "https://1rpc.io/mantle": null,
  "https://1rpc.io/matic": "https://polygon.gateway.tenderly.co",
  "https://1rpc.io/mode": null,
  "https://1rpc.io/op": "https://optimism.gateway.tenderly.co",
  "https://1rpc.io/opbnb": "https://204.rpc.thirdweb.com",
  "https://1rpc.io/scroll": "https://scroll-rpc.publicnode.com",
  "https://1rpc.io/unichain": null,
  "https://1rpc.io/zksync2-era": "https://324.rpc.thirdweb.com",
  "https://1rpc.io/zora": null,
  "https://zetachain-evm.blockpi.network/v1/rpc/public": "https://7000.rpc.thirdweb.com",
  "https://zetachain-mainnet.g.allthatnode.com/archive/evm": null,
};
