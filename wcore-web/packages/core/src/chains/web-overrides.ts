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
 *
 * LOG_ENDPOINTS (2026-12-22) = nœuds réservés à la recherche de jetons, interrogés avant ceux de la chaîne,
 * qui la refusent tous (BSC, Avalanche, Ronin ; Robinhood depuis le serveur) ou tous sauf un (Celo, Linea,
 * Scroll). Jamais dans ENDPOINTS : ils ne votent ni les soldes ni la tête de chaîne. Vérifiés sur des adresses
 * actives : mêmes journaux que le nœud de référence. PAGINATE_LOGS y est obligatoire : plusieurs répondent
 * « rien » pour un bloc qu'ils n'ont pas encore, seul le curseur paginé s'en protège.
 * MIN_LOG_SCAN_BLOCKS couvre l'écart entre deux lectures du classeur (jusqu'à 60 min sur BSC, 140 ailleurs)
 * là où 5 000 blocs n'y suffisent pas : 0,45 s par bloc sur BSC, 0,9 sur Avalanche et Shido, 1 sur Unichain,
 * 0,5 sur LightLink, 0,11 sur Robinhood.
 *
 * LOG_CHUNK_BLOCKS + PAGINATE_LOGS (2026-12-23) = plus grande plage qu'un nœud de la chaîne accepte, mesurée avec
 * des adresses actives : tous refusaient la fenêtre de 5 000 blocs (drpc est passé à 100 blocs par appel sur son
 * offre gratuite). Pas MAX_LOG_RANGE : la recherche des contrats GM le lit aussi et perdrait en portée.
 *
 * LLAMA_CHAIN_SLUG (2026-12-23) = nom de la chaîne chez DefiLlama, lu dans sa propre table (@defillama/sdk,
 * providers.json). Sous notre nom, il ne rendait presque rien. Ne pas corriger DEX_SLUG à la place : DexScreener et
 * GeckoTerminal le lisent aussi, sous d'autres noms.
 *
 * GT_NETWORK (2026-12-23) = nom de la chaîne dans la liste de GeckoTerminal (/api/v2/networks). Le registre donnait un
 * nom absent de cette liste ou, pour Sei et HyperEVM, celui de leur autre moitié, qui ne connaît aucun contrat EVM.
 *
 * NAME, NATIVE_SYMBOL, NATIVE_LLAMA_ID, NATIVE_GECKO_ID (2026-12-23) = identité lue sur la chaîne et dans
 * ethereum-lists/chains, là où le registre donnait le nom ou le prix d'une autre monnaie. Le nom, le symbole et le
 * prix se corrigent ensemble : un prix juste sur un solde mal nommé tromperait autant.
 *
 * REST_URLS (2026-12-23) = trois nœuds d'opérateurs différents par chaîne Cosmos, relevés dans cosmos/chain-registry
 * et vérifiés (bon chain_id, tête à moins de 15 s, mêmes soldes). rest.cosmos.directory relaie vers d'autres nœuds et
 * rend parfois leur erreur en HTTP 200 : toujours en dernier. publicnode a cessé de servir Neutron, Noble et Stride (404
 * à tout) ; Neutron n'avait pas d'autre nœud, et Stride n'en a plus aucun de vivant.
 */
export const WEB_CHAIN_OVERRIDES: Readonly<Record<string, {
  API?: { REST_URLS: string[] };
  RPC?: {
    ENDPOINTS?: string[]; MAX_LOG_RANGE?: number; PAGINATE_LOGS?: boolean;
    LOG_ENDPOINTS?: string[]; LOG_CHUNK_BLOCKS?: number; MIN_LOG_SCAN_BLOCKS?: number;
  };
  CHAIN?: {
    NAME?: string; NATIVE_SYMBOL?: string; NATIVE_NAME?: string; NATIVE_LLAMA_ID?: string; NATIVE_GECKO_ID?: string;
    LLAMA_CHAIN_SLUG?: string; GT_NETWORK?: string; DEX_SLUG?: string;
  };
}>> = {
  // Ses deux nœuds servaient BitYuan, qui répond aussi 2999 : ses soldes passaient pour de l'ETH. Chainlist range
  // BitYuan sous ce numéro : ne jamais importer ses nœuds pour Aevo.
  AEVO: { RPC: { ENDPOINTS: ["https://rpc-aevo-mainnet-prod-0.t.conduit.xyz"] } },
  ARBITRUM_NOVA: { RPC: { LOG_CHUNK_BLOCKS: 2_000, PAGINATE_LOGS: true }, CHAIN: { LLAMA_CHAIN_SLUG: "arbitrum_nova" } },
  ARC: { CHAIN: { LLAMA_CHAIN_SLUG: "arc", DEX_SLUG: "arc" } },
  // 2026-12-22, comme B2, CYBER, MATCHAIN et MERLIN : aucun nœud n'accepte plus de 1 000 blocs par appel.
  // La fenêtre de 5 000 blocs était refusée partout : aucun jeton découvert, lecture toujours dégradée.
  ASTAR: { RPC: { MAX_LOG_RANGE: 1000, PAGINATE_LOGS: true } },
  AVALANCHE: { RPC: {
    LOG_ENDPOINTS: ["https://avalanche-mainnet.gateway.tenderly.co", "https://avax.api.pocket.network"],
    PAGINATE_LOGS: true, LOG_CHUNK_BLOCKS: 10_000, MIN_LOG_SCAN_BLOCKS: 10_000,
  } },
  AWAJI: { CHAIN: { NAME: "Awaji (testnet)", NATIVE_SYMBOL: "MIZU", NATIVE_NAME: "MIZU" } }, // réseau d'essai de MIZUHIKI, sans prix
  B2: { RPC: { MAX_LOG_RANGE: 1000, PAGINATE_LOGS: true } },
  BASE: { RPC: { MAX_LOG_RANGE: 5000 } },
  BOTANIX: { RPC: { MAX_LOG_RANGE: 2000 } },
  // fastnode ne garde que les 10 000 derniers blocs.
  BSC: { RPC: {
    LOG_ENDPOINTS: ["https://public-bsc-mainnet.fastnode.io", "https://bsc.api.pocket.network"],
    PAGINATE_LOGS: true, MIN_LOG_SCAN_BLOCKS: 9_000,
  } },
  BXN: { CHAIN: { NATIVE_LLAMA_ID: "coingecko:bxn", NATIVE_GECKO_ID: "bxn" } },
  CELESTIA: { API: { REST_URLS: [
    "https://celestia-rest.publicnode.com", "https://rest.lavenderfive.com/celestia", "https://celestia-api.polkachu.com",
  ] } },
  CELO: { RPC: { LOG_ENDPOINTS: ["https://celo.api.pocket.network"], PAGINATE_LOGS: true, LOG_CHUNK_BLOCKS: 10_000 } },
  CITREA: { RPC: { MAX_LOG_RANGE: 1000 } },
  COSMOS_HUB: { API: { REST_URLS: [
    "https://cosmos-rest.publicnode.com", "https://rest.lavenderfive.com/cosmoshub", "https://cosmos-api.polkachu.com",
  ] } },
  // 2026-12-22, comme PULSECHAIN et SHIDO_NETWORK : l'identifiant CoinGecko du registre n'a plus de prix
  // vivant (dernier prix vieux de huit ans pour « creditcoin », 214 h pour « shido », 146 h pour « pulsechain »).
  CREDITCOIN: {
    RPC: { LOG_CHUNK_BLOCKS: 2_000, PAGINATE_LOGS: true },
    CHAIN: { NATIVE_LLAMA_ID: "coingecko:creditcoin-2", NATIVE_GECKO_ID: "creditcoin-2" },
  },
  CRONOS: { RPC: { MAX_LOG_RANGE: 2000 } },
  CYBER: { RPC: { MAX_LOG_RANGE: 1000, PAGINATE_LOGS: true }, CHAIN: { LLAMA_CHAIN_SLUG: "cyeth" } },
  DYDX: { API: { REST_URLS: [
    "https://dydx-rest.publicnode.com", "https://rest.lavenderfive.com/dydx", "https://dydx-api.polkachu.com",
  ] } },
  EDEN: { CHAIN: { NATIVE_SYMBOL: "TIA", NATIVE_NAME: "Celestia", NATIVE_LLAMA_ID: "coingecko:celestia", NATIVE_GECKO_ID: "celestia" } },
  EDU_CHAIN: { CHAIN: { LLAMA_CHAIN_SLUG: "occ", NATIVE_LLAMA_ID: "coingecko:edu-coin", NATIVE_GECKO_ID: "edu-coin" } },
  ENDURANCE: { CHAIN: { NATIVE_LLAMA_ID: "coingecko:endurance", NATIVE_GECKO_ID: "endurance" } }, // « fusionist » ne répond plus
  // 1 000 blocs : accepté aussi par deux nœuds de la chaîne, qui prennent le relais.
  ETHEREUM: { RPC: {
    LOG_ENDPOINTS: ["https://rpc.mevblocker.io", "https://public-eth.nownodes.io"],
    PAGINATE_LOGS: true, LOG_CHUNK_BLOCKS: 1_000,
  } },
  ETHEREUM_CLASSIC: { CHAIN: { GT_NETWORK: "ethereum_classic" } },
  ETHERLINK: { RPC: { LOG_CHUNK_BLOCKS: 500, PAGINATE_LOGS: true } },
  FANTOM: { RPC: {
    LOG_ENDPOINTS: ["https://rpc.fantom.network", "https://rpcapi.fantom.network"],
    PAGINATE_LOGS: true, LOG_CHUNK_BLOCKS: 5_000,
  } },
  FLARE: { RPC: { MAX_LOG_RANGE: 30 } }, // nœud Flare : "maximum is set to 30"
  FVM: { RPC: { LOG_CHUNK_BLOCKS: 2_000, PAGINATE_LOGS: true } },
  GENSYN: { CHAIN: { NATIVE_SYMBOL: "ETH", NATIVE_NAME: "Ether", NATIVE_LLAMA_ID: "coingecko:ethereum", NATIVE_GECKO_ID: "ethereum" } },
  GRAVITY: { RPC: { MAX_LOG_RANGE: 2000 } },
  HASHKEY: { CHAIN: { LLAMA_CHAIN_SLUG: "hsk" } },
  HYPEREVM: { RPC: { MAX_LOG_RANGE: 1000 }, CHAIN: { GT_NETWORK: "hyperevm" } },
  ICB_NETWORK: { RPC: { LOG_CHUNK_BLOCKS: 1_000, PAGINATE_LOGS: true } },
  IMMUTABLE: { CHAIN: { LLAMA_CHAIN_SLUG: "imx" } },
  INJECTIVE: { API: { REST_URLS: [
    "https://sentry.lcd.injective.network", "https://injective-rest.publicnode.com", "https://rest.lavenderfive.com/injective",
  ] } },
  IOTA_EVM: { RPC: { LOG_CHUNK_BLOCKS: 1_000, PAGINATE_LOGS: true }, CHAIN: { LLAMA_CHAIN_SLUG: "iotaevm" } },
  KAVA: { API: { REST_URLS: [
    "https://kava-rest.publicnode.com", "https://kava-api.polkachu.com", "https://kava.api.pocket.network",
  ] } },
  KITEAI: { CHAIN: { NATIVE_LLAMA_ID: "coingecko:kite-2", NATIVE_GECKO_ID: "kite-2" } },
  // Le numéro 2800 est celui d'AERE Network, dont la monnaie n'a de prix nulle part.
  LAYERAI: { CHAIN: {
    NAME: "AERE Network", NATIVE_SYMBOL: "AERE", NATIVE_NAME: "AERE", NATIVE_LLAMA_ID: undefined, NATIVE_GECKO_ID: undefined,
  } },
  LIGHTLINK: { RPC: { LOG_CHUNK_BLOCKS: 2_000, PAGINATE_LOGS: true, MIN_LOG_SCAN_BLOCKS: 17_000 }, CHAIN: { LLAMA_CHAIN_SLUG: "lightlink_phoenix", GT_NETWORK: "lightlink-phoenix" } },
  LINEA: { RPC: { LOG_ENDPOINTS: ["https://linea.api.pocket.network"], PAGINATE_LOGS: true, LOG_CHUNK_BLOCKS: 10_000 } },
  MATCHAIN: { RPC: { MAX_LOG_RANGE: 1000, PAGINATE_LOGS: true } },
  MERLIN: { RPC: { MAX_LOG_RANGE: 1000, PAGINATE_LOGS: true }, CHAIN: { LLAMA_CHAIN_SLUG: "merlin" } },
  // Le numéro 1111 est celui de WEMIX3.0 ; la vraie Moonchain porte le 18686.
  MOONCHAIN: { CHAIN: {
    NAME: "WEMIX3.0", NATIVE_SYMBOL: "WEMIX", NATIVE_NAME: "WEMIX", NATIVE_LLAMA_ID: "coingecko:wemix-token", NATIVE_GECKO_ID: "wemix-token",
    LLAMA_CHAIN_SLUG: "wemix", GT_NETWORK: "wemix",
  } },
  MORPH: { RPC: { MAX_LOG_RANGE: 5000 } },
  NEO_X: { CHAIN: { NATIVE_LLAMA_ID: "coingecko:gas", NATIVE_GECKO_ID: "gas" } }, // sa monnaie est le GAS, pas le NEO
  NEUTRON: { API: { REST_URLS: [
    "https://rest.lavenderfive.com/neutron", "https://neutron-api.polkachu.com", "https://rest.neutron.solva.solutions",
  ] } },
  NOBLE: { API: { REST_URLS: [
    "https://noble-api.polkachu.com", "https://rest.lavenderfive.com/noble", "https://rest.cosmos.directory/noble",
  ] } },
  // 2026-11-09 : HTTP 400 -32602 au-delà de 1 000 blocs (rpc.openledger.xyz ; Pocket zkLink Nova).
  // PAGINATE_LOGS : la fenêtre de 5 000 blocs est découpée en segments de MAX_LOG_RANGE au lieu
  // d'être plafonnée (pas de troncature silencieuse de la découverte).
  OPENLEDGER: { RPC: { MAX_LOG_RANGE: 1000, PAGINATE_LOGS: true } },
  OSMOSIS: { API: { REST_URLS: [
    "https://osmosis-rest.publicnode.com", "https://rest.lavenderfive.com/osmosis", "https://lcd.osmosis.zone",
  ] } },
  PLUME: { CHAIN: { LLAMA_CHAIN_SLUG: "plume_mainnet" } },
  PULSECHAIN: { CHAIN: { NATIVE_LLAMA_ID: "coingecko:wrapped-pulse-wpls", NATIVE_GECKO_ID: "wrapped-pulse-wpls" } },
  ROBINHOOD_CHAIN: { RPC: {
    LOG_ENDPOINTS: ["https://robinhood.api.pocket.network"],
    PAGINATE_LOGS: true, LOG_CHUNK_BLOCKS: 10_000, MIN_LOG_SCAN_BLOCKS: 100_000,
  } },
  RONIN: { RPC: { LOG_ENDPOINTS: ["https://ronin.gateway.tenderly.co"], PAGINATE_LOGS: true, LOG_CHUNK_BLOCKS: 5_000 } },
  SCROLL: { RPC: {
    LOG_ENDPOINTS: ["https://scroll-mainnet.gateway.tenderly.co", "https://scroll.api.pocket.network"],
    PAGINATE_LOGS: true, LOG_CHUNK_BLOCKS: 5_000,
  } },
  SEI: { RPC: { MAX_LOG_RANGE: 2000 }, CHAIN: { LLAMA_CHAIN_SLUG: "sei", GT_NETWORK: "sei-evm" } },
  SHIDO_NETWORK: {
    RPC: { LOG_CHUNK_BLOCKS: 2_000, PAGINATE_LOGS: true, MIN_LOG_SCAN_BLOCKS: 10_000 },
    CHAIN: { NATIVE_LLAMA_ID: "coingecko:shido-2", NATIVE_GECKO_ID: "shido-2", GT_NETWORK: "shido-network" },
  },
  SKALE: { RPC: { LOG_CHUNK_BLOCKS: 2_000, PAGINATE_LOGS: true }, CHAIN: { LLAMA_CHAIN_SLUG: "europa", GT_NETWORK: "skale-europa" } },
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
  SONEIUM: { RPC: { LOG_CHUNK_BLOCKS: 1_000, PAGINATE_LOGS: true } },
  // 2026-12-22 : rpc.stable.xyz refuse au-delà de 1 024 blocs (-32000).
  STABLE: { RPC: { MAX_LOG_RANGE: 1000, PAGINATE_LOGS: true } },
  STORY: { CHAIN: { LLAMA_CHAIN_SLUG: "sty" } },
  TERRA: { API: { REST_URLS: [
    "https://terra-rest.publicnode.com", "https://terra-api.polkachu.com", "https://rest.cosmos.directory/terra2",
  ] } },
  UNICHAIN: { RPC: {
    LOG_ENDPOINTS: ["https://unichain.gateway.tenderly.co", "https://unichain.api.pocket.network"],
    PAGINATE_LOGS: true, LOG_CHUNK_BLOCKS: 5_000, MIN_LOG_SCAN_BLOCKS: 9_000,
  } },
  ZETACHAIN: { CHAIN: { LLAMA_CHAIN_SLUG: "zeta" } },
  ZKFAIR: { CHAIN: { NATIVE_SYMBOL: "USDC", NATIVE_NAME: "USD Coin", NATIVE_LLAMA_ID: "coingecko:usd-coin", NATIVE_GECKO_ID: "usd-coin" } }, // les frais s'y paient en USDC
  ZKLINKNOVA: { RPC: { MAX_LOG_RANGE: 1000, PAGINATE_LOGS: true }, CHAIN: { LLAMA_CHAIN_SLUG: "zklink" } },
};

/**
 * Adresses du registre remplacées (ou retirées : null) par le site, à la même place dans la liste.
 * 2026-12-22 : 1rpc.io a épuisé son quota (« You've reached the usage limit for your current plan ») et
 * prenait une des trois places interrogées à chaque lecture. Remplaçants vérifiés : identifiant de
 * chaîne et lecture Multicall3. Les chaînes à null gardent au moins trois nœuds qui répondent.
 * ZetaChain (arrêtée le 10/12/2026) : deux de ses trois nœuds n'existent plus ; il en faut deux qui
 * répondent pour constater l'arrêt (rpc/chain-head.ts).
 * 2026-12-23 : deux nœuds arrêtés, qui répondaient encore avec les soldes de leur dernier jour (Shido :
 * 20/12 ; zkLink Nova : 29/10). Aucun autre nœud public à jour : il en reste un pour Shido, deux pour zkLink Nova.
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
  "https://shido-mainnet-archive-lb-nw5es9.zeeve.net/USjg7xqUmCZ4wCsqEOOE/rpc": null,
  "https://zetachain-evm.blockpi.network/v1/rpc/public": "https://7000.rpc.thirdweb.com",
  "https://zetachain-mainnet.g.allthatnode.com/archive/evm": null,
  "https://zklink-nova.api.pocket.network/": null,
};
