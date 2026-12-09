// Zero [ATLAS] (chainId 33003) : zone de trading ATLAS de LayerZero Zero (mainnet du 30/11/2026).
// Chaîne propre au site, hors du registre @wcore/chains : ce registre est régénéré depuis les .gs du
// classeur (wcore-gsheet/src), auxquels WCORE ne touche plus (règle du 04/12/2026).
//
// Ce n'est pas une chaîne EVM exécutable. Son RPC (`/zone-rpc`) sert seulement à ajouter le réseau
// dans un portefeuille : la documentation officielle le dit « Not for trading or balances », et il
// renvoie un solde nul pour un compte qui détient des fonds. Les soldes se lisent par
// `atlas.getBalances` sur l'API publique ATLAS (sans authentification), voir engines/atlas.ts.
// L'adresse d'un compte est une adresse 0x de 40 caractères hexadécimaux : `vm` reste "EVM" pour la
// saisie et la sélection des portefeuilles, et FLAGS.BALANCE_SOURCE détourne le scan du moteur EVM.
// Sources : docs.atlas.layerzero.network (API, Account, Authentication), chainlist.org/chain/33003.

import type { ChainConfig } from "@wcore/chains/types";
import { ATLAS_BALANCE_SOURCE } from "@wcore/shared";

export const ZERO_ATLAS: ChainConfig = {
  key: "ZERO_ATLAS",
  vm: "EVM",
  CACHE_VERSION: 1,
  API: {
    REST_URL: "https://api.atlas.layerzero.network",
  },
  CHAIN: {
    NAME: "Zero ATLAS",
    CHAIN_ID: 33003,
    NATIVE_SYMBOL: "ZRO",
    NATIVE_NAME: "LayerZero",
    NATIVE_DECIMALS: 18,
    NATIVE_LLAMA_ID: "coingecko:layerzero",
    NATIVE_GECKO_ID: "layerzero",
  },
  // Seuls ZRO, USDT et XAUT se déposent sur ATLAS (atlas.getAssets : zone de retrait 33002).
  // Les autres actifs de la liste sont des sous-jacents de perps, sans encaisse : non valorisés.
  LLAMA_ID_MAP: {
    ZRO: "coingecko:layerzero",
    USDT: "coingecko:tether",
    XAUT: "coingecko:tether-gold",
  },
  FLAGS: {
    BALANCE_SOURCE: ATLAS_BALANCE_SOURCE,
  },
};
