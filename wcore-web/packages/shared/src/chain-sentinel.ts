/**
 * Chain Sentinel — detection anticipee des fermetures et migrations de reseaux.
 *
 * Module metier pur (aucun reseau, aucune operation wallet) partage par l'API
 * (job serveur periodique) et le Web (rubrique « Chain Sentinel », badges).
 *
 * Invariants :
 * - une exposition n'est jamais declaree nulle sur la base d'un prix manquant
 *   ou d'un cache ancien : seul un solde 0 observe recemment vaut ZERO_ATTESTED ;
 * - une panne RPC ne change pas le statut de cycle de vie (seules des sources
 *   officielles le font) ;
 * - une alerte publique ne contient ni montant, ni adresse, ni position.
 */

import type { ScanResult as _ScanResultForAdapter } from "./scan-result";
export const LIFECYCLE_STATUSES = ["ACTIVE", "WINDING_DOWN", "RETIRED", "UNKNOWN"] as const;
export type LifecycleStatus = (typeof LIFECYCLE_STATUSES)[number];

export const DEADLINE_KINDS = [
  "NON_NATIVE_BRIDGE_LAST",
  "BRIDGE_WITHDRAW_LAST",
  "UNSTAKE_LAST",
  "WITHDRAW_LAST",
  "NETWORK_SHUTDOWN",
  "CLAIM_END",
  /** Le reseau continue sans ses applications DeFi : positions a fermer et actifs a sortir, la sortie officielle reste ouverte ensuite. */
  "DEFI_EXIT_LAST",
] as const;
export type DeadlineKind = (typeof DEADLINE_KINDS)[number];

export interface SourceRef {
  url: string;
  publisher: string;
  /** Libelle anglais de la source, quand il differe (interface anglaise). */
  publisherEn?: string;
  /** true seulement pour un canal officiel du projet (site, docs, compte officiel). */
  official: boolean;
  retrievedAt: string;
  /** Empreinte du contenu lu, pour detecter une mise a jour de l'annonce. */
  contentSha256?: string;
}

export interface DeadlineFact {
  kind: DeadlineKind;
  /** ISO 8601 UTC. */
  at: string;
  sourceIds: string[];
  /** Actifs concernes (ex. ["G"], ["USDC", "USDT", "ETH"]) ; vide = tous. */
  assets?: string[];
  /**
   * true quand la source n'annonce qu'un jour approximatif (« around Dec 9 »), sans heure :
   * `at` garde la lecture la plus prudente (debut de journee UTC) pour les alertes, mais
   * l'interface ne doit jamais afficher cette heure comme si elle etait publiee.
   */
  approximate?: boolean;
  /**
   * true quand la source officielle cite d'autres routes de sortie, encore ouvertes apres cette echeance :
   * passee, elle ne veut pas dire « fonds bloques », l'echeance suivante prend le relais.
   */
  otherExits?: boolean;
  /** true : date seulement conseillee par la source. Passee, l'echeance suivante prend le relais et l'alerte reste au plus haut. */
  advisory?: boolean;
  /** UNSTAKE_LAST d'un jeton de staking liquide (LDOT) : le detenir suffit a etre concerne, sans position de staking. */
  liquidStaking?: boolean;
}

/** Identifiant de reseau : nombre pour une chaine EVM, texte pour une chaine Cosmos (« stride-1 »). */
export type SentinelChainId = number | string;

export interface ChainLifecycleRecord {
  chainKey: string;
  chainId: SentinelChainId;
  name: string;
  status: LifecycleStatus;
  /** Reseau successeur eventuel : jamais fusionne automatiquement. */
  successorChainId?: number;
  deadlines: DeadlineFact[];
  sources: Record<string, SourceRef>;
  /** PLANNED = procedure officielle annoncee mais pas encore ouverte (aucune garantie). */
  recoveryAfterShutdown: "AVAILABLE" | "PLANNED" | "NOT_AVAILABLE" | "UNKNOWN";
  /** Precision libre et sourcee (ex. « reclamation manuelle prevue en janvier 2027 »). */
  recoveryNote?: string;
  /** Meme precision en anglais (interface anglaise) ; absente = la note francaise sert. */
  recoveryNoteEn?: string;
  lastVerifiedAt: string;
}

// ---------------------------------------------------------------------------
// Registre verifie (source officielle uniquement). Toute autre chaine = absente.
// ---------------------------------------------------------------------------
export const VERIFIED_LIFECYCLE_REGISTRY: readonly ChainLifecycleRecord[] = [
  {
    chainKey: "gravity",
    chainId: 1625,
    name: "Gravity Alpha Mainnet",
    status: "RETIRED",
    successorChainId: 127001,
    deadlines: [
      { kind: "NON_NATIVE_BRIDGE_LAST", at: "2026-10-23T00:00:00Z", sourceIds: ["galxe-l1-live"], assets: ["USDT", "USDC", "ETH"] },
      { kind: "BRIDGE_WITHDRAW_LAST", at: "2026-10-26T03:00:00Z", sourceIds: ["galxe-l1-live"], assets: ["G"] },
      { kind: "UNSTAKE_LAST", at: "2026-10-26T03:00:00Z", sourceIds: ["galxe-l1-live"], assets: ["G"] },
      { kind: "NETWORK_SHUTDOWN", at: "2026-11-01T00:00:00Z", sourceIds: ["galxe-l1-live"] },
    ],
    sources: {
      "galxe-l1-live": { url: "https://help.galxe.com/en/articles/16010489-gravity-l1-mainnet-is-now-live", publisher: "Galxe Help Center", official: true, retrievedAt: "2026-12-23T05:45:00Z" },
      "galxe-claim": { url: "https://help.galxe.com/en/articles/18361711-galxe-is-integrating-into-gravity-what-you-need-to-know", publisher: "Galxe Help Center", official: true, retrievedAt: "2026-12-23T05:45:00Z" },
    },
    // AVAILABLE : portail de reclamation ouvert depuis la fermeture (aide officielle et portail relus le 23/12/2026).
    recoveryAfterShutdown: "AVAILABLE",
    recoveryNote: "Réseau arrêté le 01/11/2026. Les réclamations sont ouvertes sur app.galxe.com/sunset, seule page officielle selon l'aide de Galxe : le G et le WG restés sur Gravity Alpha, le G qui y était mis en staking et les fonds Smart Savings se réclament sur Ethereum, sans délai d'attente, une adresse à la fois ; les frais de réseau sont à payer. Aucune date limite n'est publiée à ce jour. Les autres jetons restés dans un portefeuille (USDT, USDC, ETH…) ne sont pas couverts.",
    recoveryNoteEn: "Network halted on 2026-11-01. Claims are open at app.galxe.com/sunset, the only official page according to Galxe's help center: G and WG left on Gravity Alpha, G staked there and Smart Savings funds are claimed on Ethereum, with no waiting period, one address at a time; you pay the network fees. No deadline has been published to date. Other tokens left in a wallet (USDT, USDC, ETH…) are not covered.",
    lastVerifiedAt: "2026-12-23T05:45:00Z",
  },
  {
    chainKey: "abstract",
    chainId: 2741,
    name: "Abstract",
    status: "WINDING_DOWN",
    // Mode limite depuis le 15/12/2026 17:00 UTC (relu le 20/12) : la sortie reste ouverte, l'arret final n'a pas encore de date.
    // Aucune echeance datee tant qu'elle n'est pas annoncee (les dates du 15/12 affichaient « depassee » a tort).
    deadlines: [],
    sources: {
      "abs-migrate": { url: "https://migrate.abs.xyz/", publisher: "Abstract (Migration Hub officiel)", publisherEn: "Abstract (official Migration Hub)", official: true, retrievedAt: "2026-12-20T13:45:00Z" },
      "abs-x-limited": { url: "https://x.com/AbstractChain/status/2132610390798590071", publisher: "@AbstractChain (compte officiel)", publisherEn: "@AbstractChain (official account)", official: true, retrievedAt: "2026-12-20T13:45:00Z" },
    },
    recoveryAfterShutdown: "NOT_AVAILABLE",
    recoveryNote: "Mode limité depuis le 15/12 à 17:00 UTC. Le pont natif (ETH) et Stargate (USDC, PENGU) restent ouverts jusqu'à un arrêt final dont la date n'est pas encore annoncée. Autres actifs : voir chaque projet.",
    recoveryNoteEn: "Limited operational mode since 15 Dec 17:00 UTC. The native bridge (ETH) and Stargate (USDC, PENGU) stay open until a final shutdown whose date is not yet announced. Other assets: see each project.",
    lastVerifiedAt: "2026-12-20T13:45:00Z",
  },
  {
    chainKey: "cronos_zkevm",
    chainId: 388,
    name: "Cronos zkEVM Alpha",
    status: "WINDING_DOWN",
    deadlines: [
      { kind: "WITHDRAW_LAST", at: "2027-06-03T03:00:00Z", sourceIds: ["cronos-blog"] },
      { kind: "NETWORK_SHUTDOWN", at: "2027-06-03T03:00:00Z", sourceIds: ["cronos-blog"] },
    ],
    sources: {
      "cronos-blog": { url: "https://blog.cronos.com/p/sunsetting-the-cronos-zkevm-alpha", publisher: "Cronos Labs (blog officiel)", publisherEn: "Cronos Labs (official blog)", official: true, retrievedAt: "2026-11-07T12:20:00Z" },
    },
    recoveryAfterShutdown: "NOT_AVAILABLE",
    recoveryNote: "Assets remaining after the final shutdown will not be recoverable (blog officiel). Depots desactives.",
    recoveryNoteEn: "Assets remaining after the final shutdown will not be recoverable (official blog). Deposits disabled.",
    lastVerifiedAt: "2026-11-07T12:20:00Z",
  },
  {
    chainKey: "lisk",
    chainId: 1135,
    name: "Lisk Chain (L2)",
    status: "RETIRED",
    deadlines: [{ kind: "NETWORK_SHUTDOWN", at: "2026-11-02T00:00:00Z", sourceIds: ["lisk-blog"] }],
    sources: {
      "lisk-blog": { url: "https://lisk.com/blog/posts/lisk-chain-has-closed", publisher: "Lisk (blog officiel)", publisherEn: "Lisk (official blog)", official: true, retrievedAt: "2026-12-23T07:16:00Z" },
    },
    recoveryAfterShutdown: "PLANNED",
    recoveryNote: "Portal et Bridge fermes le 02/11/2026 ; « manual claims process in January 2027 », details a venir, aucune garantie.",
    recoveryNoteEn: "Portal and Bridge closed on 2026-11-02; “manual claims process in January 2027”, details to come, no guarantee.",
    lastVerifiedAt: "2026-12-23T07:16:00Z",
  },
  {
    chainKey: "blast",
    chainId: 81457,
    name: "Blast",
    status: "RETIRED",
    deadlines: [
      { kind: "BRIDGE_WITHDRAW_LAST", at: "2026-10-26T00:00:00Z", sourceIds: ["theblock-blast"] },
      // L annonce officielle « has been shut down » date au plus tard du 04/11/2026.
      { kind: "NETWORK_SHUTDOWN", at: "2026-11-04T00:00:00Z", sourceIds: ["blast-x-recovery"] },
      { kind: "CLAIM_END", at: "2027-11-04T00:00:00Z", sourceIds: ["blast-x-recovery"], assets: ["ETH", "USD", "USDB", "WETH"] },
    ],
    sources: {
      "blast-x-recovery": { url: "https://x.com/blast/status/2117993462356197406", publisher: "Blast (compte X officiel)", publisherEn: "Blast (official X account)", official: true, retrievedAt: "2026-11-07T12:24:00Z" },
      "theblock-blast": { url: "https://x.com/TheBlockCo/status/2106037806795817420", publisher: "The Block (relais)", publisherEn: "The Block (relay)", official: false, retrievedAt: "2026-11-07T12:24:00Z" },
    },
    recoveryAfterShutdown: "AVAILABLE",
    recoveryNote: "Site de recuperation sur Ethereum, actif 12 mois, support final le 04/11/2027 (ETH/USD, retraits en attente, Blast Mobile).",
    recoveryNoteEn: "Recovery site on Ethereum, live for 12 months, final support on 2027-11-04 (ETH/USD, pending withdrawals, Blast Mobile).",
    lastVerifiedAt: "2026-11-07T12:24:00Z",
  },
  {
    chainKey: "sophon",
    chainId: 50104,
    name: "Sophon",
    status: "RETIRED",
    // 2026-12-23 : toutes les sources officielles relues (deux publications X, docs, portails, sophon.com) ; farm.sophon.xyz renvoie vers
    // sophon.com, qui ne parle pas des actifs restes sur la chaine. Conclusion inchangee.
    // 2026-12-08 : arret effectif constate apres le 30/11 : rpc.sophon.xyz et explorer.sophon.xyz n'ont plus d'enregistrement DNS ;
    // claim.sophon.com et farm.sophon.xyz repondent encore (HTTP 200 le 08/12/2026), sans preuve qu'il permette un retrait depuis la chaine (guide de retrait retire, note reecrite).
    // 2026-11-08 : dates confirmees par le compte X officiel @Sophon (fil 1/4-4/4 du 19/10/2026, rappel du 02/11/2026,
    // post epingle du 22/10/2026). Le guide docs (« no fixed shutdown date yet ») est anterieur et ne contredit pas.
    // Heure non precisee : debut de journee UTC retenu (lecture la plus prudente). Chain ID 50104 verifie (eth_chainId 0xc3b8).
    deadlines: [
      { kind: "WITHDRAW_LAST", at: "2026-11-25T00:00:00Z", sourceIds: ["sophon-x-timeline", "sophon-x-reminder"] },
      { kind: "NETWORK_SHUTDOWN", at: "2026-11-30T00:00:00Z", sourceIds: ["sophon-x-timeline", "sophon-x-reminder"] },
    ],
    sources: {
      "sophon-x-timeline": { url: "https://x.com/Sophon/status/2112253258030882831", publisher: "Sophon (compte X officiel, fil du 19/10/2026)", publisherEn: "Sophon (official X account, thread of 2026-10-19)", official: true, retrievedAt: "2026-12-23T07:41:00Z" },
      "sophon-x-reminder": { url: "https://x.com/Sophon/status/2117352374679244928", publisher: "Sophon (compte X officiel, rappel du 02/11/2026)", publisherEn: "Sophon (official X account, reminder of 2026-11-02)", official: true, retrievedAt: "2026-12-23T07:41:00Z" },
      "sophon-docs": { url: "https://docs.sophon.xyz/migration", publisher: "Sophon Documentation (officiel, guide sans date fixe, anterieur au 19/10)", publisherEn: "Sophon Documentation (official, undated guide, earlier than 2026-10-19)", official: true, retrievedAt: "2026-12-23T07:41:00Z" },
      "cointelegraph-sophon": { url: "https://cointelegraph.com/news/sophon-sets-nov-25-withdrawal-deadline-ahead-of-mainnet-shutdown", publisher: "Cointelegraph (relais)", publisherEn: "Cointelegraph (relay)", official: false, retrievedAt: "2026-11-07T12:27:00Z" },
    },
    recoveryAfterShutdown: "NOT_AVAILABLE",
    recoveryNote: "« assets left on Sophon Chain after the deadline risk becoming permanently inaccessible » (X officiel). Reseau arrete : le RPC et l'explorateur officiels ne repondent plus (relus le 23/12/2026), aucun moyen publie ne permet de retirer depuis la chaine. Le portail claim.sophon.com (recompenses staking/Guardian) repond encore, mais aucune source ne dit qu'il permet de recuperer des actifs restes sur la chaine ; farm.sophon.xyz renvoie vers sophon.com. Guardian NFT, vSOPH et SOPH stake : transition automatique vers Ethereum (docs). Depots fermes depuis le 25/06/2026.",
    recoveryNoteEn: "“assets left on Sophon Chain after the deadline risk becoming permanently inaccessible” (official X). Network shut down: the official RPC and explorer no longer respond (checked again on 2026-12-23), and no published means allows withdrawing from the chain. The claim.sophon.com portal (staking/Guardian rewards) still responds, but no source says it can recover assets left on the chain; farm.sophon.xyz now redirects to sophon.com. Guardian NFT, vSOPH and staked SOPH: automatic transition to Ethereum (docs). Deposits closed since 2026-06-25.",
    lastVerifiedAt: "2026-12-23T07:41:00Z",
  },
  {
    chainKey: "zetachain",
    chainId: 7000,
    name: "ZetaChain",
    status: "RETIRED",
    // 2026-12-11 : arret constate (dernier bloc 20 755 000 du 10/12/2026 04:57 UTC, RPC public relu le 11/12) ; les portails
    // hub.zetachain.com/migrate et /bridged-assets sont ouverts (relus le 11/12) : recuperation AVAILABLE, sans date limite publiee.
    // L'echeance garde la date annoncee par la source officielle (jour approximatif), pas l'heure observee.
    // 2026-11-12 : « The ZetaChain L1 halts around Dec 9, 2026 [...] and is not restarted » (blog officiel du 04/11/2026,
    // proposition de gouvernance 2 adoptee le 07/11/2026). L'arret est lie a une hauteur de bloc publiee, « expected around
    // Dec 9 » ; heure non precisee : debut de journee UTC retenu (lecture la plus prudente), marque approximate.
    // 2026-11-18 (signal WCORE CM, blog relu) : plus de WITHDRAW_LAST. Le blog ne demande de sortir avant
    // l'instantane qu'aux ZETA wrappes ou en pool ; les ZETA detenus, stakes ou en cours de retrait sont credites
    // a l'instantane et « Claims are checked against the published snapshot [...] so they work after the halt ».
    // L'echeance utile est donc l'arret lui-meme (instantane a la meme hauteur), detaille dans recoveryNote.
    deadlines: [
      { kind: "NETWORK_SHUTDOWN", at: "2026-12-09T00:00:00Z", sourceIds: ["zeta-blog"], approximate: true },
    ],
    sources: {
      "zeta-blog": { url: "https://www.zetachain.com/blog/zeta-moves-to-solana-dec-9", publisher: "ZetaChain (blog officiel)", publisherEn: "ZetaChain (official blog)", official: true, retrievedAt: "2026-11-18T19:50:00Z" },
      "zeta-hub-migrate": { url: "https://hub.zetachain.com/migrate", publisher: "ZetaHub (portail officiel de migration ZETA vers Solana)", publisherEn: "ZetaHub (official ZETA-to-Solana migration portal)", official: true, retrievedAt: "2026-12-11T06:25:00Z" },
      "zeta-hub-bridged": { url: "https://hub.zetachain.com/bridged-assets", publisher: "ZetaHub (portail officiel des actifs pontés)", publisherEn: "ZetaHub (official bridged-assets portal)", official: true, retrievedAt: "2026-12-11T06:25:00Z" },
    },
    // AVAILABLE : les deux portails officiels sont ouverts depuis l'arret (relus le 11/12/2026).
    recoveryAfterShutdown: "AVAILABLE",
    recoveryNote: "Reseau arrete (dernier bloc le 10/12/2026). Les reclamations sont ouvertes, sans date limite publiee a ce jour, et verifiees sur l'instantane. ZETA : sur hub.zetachain.com/migrate, connecter le portefeuille qui detenait les ZETA et signer un message nommant un portefeuille Solana que l'on controle (jamais une adresse de depot d'exchange) ; le solde complet de l'instantane est envoye, sans choix du montant, minimum 10 ZETA. Actifs restes en ZRC-20 : sur hub.zetachain.com/bridged-assets, signer une reclamation, paiement sur leur chaine d'origine (minimum de 5 $ par jeton selon le plan officiel). Les deux portails : aucun frais, pas de SOL, des signatures seulement, jamais de phrase secrete ni de transfert. Les ZETA restes dans des contrats ou des pools ne se reclament pas avec une cle.",
    recoveryNoteEn: "Network halted (last block on 2026-12-10). Claims are open, with no deadline published to date, and checked against the snapshot. ZETA: on hub.zetachain.com/migrate, connect the wallet that held the ZETA and sign a message naming a Solana wallet you control (never an exchange deposit address); the full snapshot balance is sent, the amount cannot be chosen, minimum 10 ZETA. Assets left as ZRC-20: on hub.zetachain.com/bridged-assets, sign a claim, paid out on their origin network (minimum of $5 per token, per the official plan). Both portals: no fee, no SOL, signatures only, never a seed phrase or a transfer. ZETA left inside contracts or pools cannot be claimed by a key.",
    lastVerifiedAt: "2026-12-11T06:25:00Z",
  },
  {
    chainKey: "neon",
    chainId: 245022934,
    name: "Neon EVM",
    status: "WINDING_DOWN",
    // Annonce relue le 31/12/2026 : retraits a terminer « before December 31, 2026 », sans dire que la sortie ferme ensuite
    // ni dater l'arret du reseau. Ce jour-la, blocs recents et page NeonPass en ligne : plus d'echeance datee (depassee, elle
    // affichait « fonds bloques » a tort). Dater ou retirer la fiche si le reseau s'arrete ou si le site l'annonce.
    deadlines: [],
    sources: {
      "neon-site": { url: "https://neonevm.org/", publisher: "Neon EVM (site officiel)", publisherEn: "Neon EVM (official site)", official: true, retrievedAt: "2026-12-31T09:15:00Z" },
    },
    recoveryAfterShutdown: "UNKNOWN",
    recoveryNote: "La date conseillée par Neon pour retirer ou migrer (avant le 31 décembre 2026) est passée. Relevé le 31/12 : le réseau produisait encore des blocs ; son développement et son support ont pris fin le 1er octobre 2026. Retirez sans attendre : il peut s'arrêter sans préavis, aucune date d'arrêt n'est publiée.",
    recoveryNoteEn: "The date Neon advised for withdrawing or migrating (before 31 December 2026) has passed. Checked on 31 Dec: the network was still producing blocks; its development and support ended on 1 October 2026. Withdraw without waiting: it may stop without notice, as no shutdown date is published.",
    lastVerifiedAt: "2026-12-31T09:15:00Z",
  },
  {
    chainKey: "zilliqa_evm",
    chainId: 32769,
    name: "Zilliqa",
    status: "RETIRED",
    // 2026-12-23 : page officielle relue (zilliqa.com/migration.html) : hard fork final au bloc 42 940 800 le 18/12/2026 a
    // 19:40:52 UTC, « Zilliqa 2 is frozen: no more transactions ». Reclamations « ~4 Jan 2027 » (peut bouger de quelques jours),
    // sans date limite. Une seule valeur de recuperation par fiche : PLANNED ne vaut que pour le ZIL, la note le dit. Le scan ne
    // distingue pas un portefeuille ordinaire d'un contrat (une adresse Safe montre des ZIL qui ne sont pas dans la liste).
    // Relire la page vers le 04/01 : a l'ouverture, la fiche et son guide passent a AVAILABLE.
    deadlines: [
      { kind: "WITHDRAW_LAST", at: "2026-12-18T19:40:52Z", sourceIds: ["zilliqa-migration"] },
      { kind: "NETWORK_SHUTDOWN", at: "2026-12-18T19:40:52Z", sourceIds: ["zilliqa-migration"] },
    ],
    sources: {
      "zilliqa-migration": { url: "https://www.zilliqa.com/migration.html", publisher: "Zilliqa (page officielle de migration)", publisherEn: "Zilliqa (official migration page)", official: true, retrievedAt: "2026-12-23T06:45:00Z" },
    },
    recoveryAfterShutdown: "PLANNED",
    recoveryNote: "Réseau gelé depuis le 18/12/2026. Les ZIL d'un portefeuille ordinaire, ceux en staking et les retraits en attente sont repris un pour un : à réclamer soi-même sur Ethereum à partir du 4 janvier 2027 environ, sans date limite. Les ZIL laissés dans un contrat (Safe, PlunderSwap, WZIL) ne sont pas repris : récupération au cas par cas, à demander par les canaux officiels après l'ouverture. La page ne dit rien des autres jetons, qui ne peuvent plus bouger.",
    recoveryNoteEn: "Network frozen since 18 Dec 2026. ZIL in a regular wallet, staked ZIL and pending withdrawals are recorded one to one: claim them yourself on Ethereum from around 4 January 2027, with no deadline. ZIL left in a contract (Safe, PlunderSwap, WZIL) is not recorded: it can only be recovered case by case, on request through the official channels after claims open. The page says nothing about other tokens, which can no longer move.",
    lastVerifiedAt: "2026-12-23T06:45:00Z",
  },
  {
    chainKey: "kiteai",
    chainId: 2366,
    name: "Kite AI",
    status: "WINDING_DOWN",
    // 2026-11-22 : changelog officiel (docs.gokite.ai, release du 18/11/2026, relue) : « Kite Chain is removed from Passport
    // ahead of the Dec 15 bridge shutdown ». Seule la fermeture du bridge est datee (15/12/2026, heure non precisee : debut
    // de journee UTC, marque approximate) ; aucune date d'arret du reseau publiee : pas d'echeance NETWORK_SHUTDOWN.
    // Rattachement : « Kite Chain » est le reseau du RPC officiel rpc.gokite.ai (eth_chainId 0x93e = 2366, lu le 22/11/2026).
    // Apres le 15/12, Sentinel tiendra la sortie pour fermee alors que la source ne dit rien de l'apres : relire la source
    // avant cette date et ajuster la fiche (meme regle que Neon EVM).
    deadlines: [
      { kind: "BRIDGE_WITHDRAW_LAST", at: "2026-12-15T00:00:00Z", sourceIds: ["kite-changelog"], approximate: true },
    ],
    sources: {
      "kite-changelog": { url: "https://docs.gokite.ai/changelog/2026/2026-11-18-release", publisher: "Kite AI (changelog officiel, 18/11/2026)", publisherEn: "Kite AI (official changelog, 2026-11-18)", official: true, retrievedAt: "2026-11-22T17:00:00Z" },
    },
    recoveryAfterShutdown: "UNKNOWN",
    recoveryNote: "Fermeture du bridge annoncee pour le 15/12/2026 (changelog officiel du 18/11/2026 : « ahead of the Dec 15 bridge shutdown ») ; rien n'est publie sur l'arret du reseau ni sur l'apres.",
    recoveryNoteEn: "Bridge shutdown announced for 2026-12-15 (official changelog of 2026-11-18: “ahead of the Dec 15 bridge shutdown”); nothing is published about the network shutdown or afterwards.",
    lastVerifiedAt: "2026-11-22T17:00:00Z",
  },
  {
    chainKey: "moonbeam",
    chainId: 1284,
    name: "Moonbeam",
    status: "RETIRED",
    // 2026-11-21 : annonce officielle du 03/07/2026 (page relue) : « All existing GLMR holders must bridge their tokens
    // from the Moonbeam parachain to Base before July 31, 2026 » ; la FAQ dit que Moonbeam fonctionne « till Jul 31, 2026 ».
    // La page ne donne aucune date d'arret du reseau : pas d'echeance NETWORK_SHUTDOWN, et aucune procedure de recuperation
    // n'y figure (UNKNOWN, jamais NOT_AVAILABLE sans source). Heure non precisee : debut de journee UTC, marque approximate.
    // Reseau retire du scan WCORE (isRetiredChain) : l'exposition reste NOT_COVERED, jamais un zero.
    successorChainId: 8453,
    deadlines: [
      { kind: "BRIDGE_WITHDRAW_LAST", at: "2026-07-31T00:00:00Z", sourceIds: ["moonbeam-relaunch-base"], assets: ["GLMR"], approximate: true },
    ],
    sources: {
      "moonbeam-relaunch-base": { url: "https://moonbeam.network/news/moonbeam-strategic-update-moonbeam-network-relaunches-on-base", publisher: "Moonbeam Network (annonce officielle du 03/07/2026)", publisherEn: "Moonbeam Network (official announcement of 2026-07-03)", official: true, retrievedAt: "2026-11-21T10:00:00Z" },
    },
    recoveryAfterShutdown: "UNKNOWN",
    recoveryNote: "Migration 1:1 du GLMR vers Base (ERC-20) a faire avant le 31/07/2026. « Once the chain winds down, funds left in on-chain protocols may become inaccessible. » Aucune procedure de recuperation apres cette date n'est publiee sur la page.",
    recoveryNoteEn: "1:1 migration of GLMR to Base (ERC-20) due before 2026-07-31. “Once the chain winds down, funds left in on-chain protocols may become inaccessible.” No recovery procedure after that date is published on the page.",
    lastVerifiedAt: "2026-11-21T10:00:00Z",
  },
  {
    chainKey: "moonriver",
    chainId: 1285,
    name: "Moonriver",
    status: "RETIRED",
    // 2026-11-21 : annonce officielle du 07/07/2026 (page relue) : migration 1:1 du MOVR vers Base, « Deadline: July 31, 2026 ».
    // Non confirme par la page (donc absent de la fiche) : date de fin des demandes tardives (30/09/2026 selon le proprietaire)
    // et date d'arret du reseau. Observation WCORE, hors source officielle : dernier bloc 2026-08-10T08:27:48Z (chaine figee).
    // Heure non precisee : debut de journee UTC, marque approximate. Exposition NOT_COVERED (reseau retire du scan WCORE).
    successorChainId: 8453,
    deadlines: [
      { kind: "BRIDGE_WITHDRAW_LAST", at: "2026-07-31T00:00:00Z", sourceIds: ["moonriver-movr-base"], assets: ["MOVR"], approximate: true },
    ],
    sources: {
      "moonriver-movr-base": { url: "https://moonbeam.network/news/moonriver-strategic-update-movr-is-migrating-to-base", publisher: "Moonbeam Network (annonce officielle du 07/07/2026)", publisherEn: "Moonbeam Network (official announcement of 2026-07-07)", official: true, retrievedAt: "2026-11-21T10:00:00Z" },
    },
    recoveryAfterShutdown: "UNKNOWN",
    recoveryNote: "Migration 1:1 du MOVR vers Base avant le 31/07/2026. « funds left in on-chain protocols may become permanently inaccessible » apres l'arret. Aucune procedure de recuperation apres la date limite n'est publiee sur la page ; reseau fige : dernier bloc observe par WCORE le 10/08/2026 a 08:27:48 UTC.",
    recoveryNoteEn: "1:1 migration of MOVR to Base before 2026-07-31. “funds left in on-chain protocols may become permanently inaccessible” once the chain winds down. No recovery procedure after the deadline is published on the page; the network is frozen: last block observed by WCORE on 2026-08-10 at 08:27:48 UTC.",
    lastVerifiedAt: "2026-11-21T10:00:00Z",
  },
  {
    chainKey: "swellchain",
    chainId: 1923,
    name: "Swellchain",
    status: "RETIRED",
    // 2026-11-21 : annonce officielle du 28/04/2026 « Sunsetting Swellchain: From L2 to Faro » (page relue) : depots coupes
    // le 05/05/2026, date limite de retrait le 15/06/2026, arret du reseau ANNONCE pour le 30/06/2026 d'apres la FAQ de
    // l'annonce (non constate : la chaine etait encore vivante le 17/07/2026, journal wcore-gsheet ; RPC public introuvable (DNS) le 21/11/2026).
    // Aucune recuperation officielle apres le 15/06/2026. Aucun successeur de chaine (Swell evolue vers Faro, hors registre).
    // Heure non precisee : debut de journee UTC, marque approximate. Reseau retire du scan WCORE (isRetiredChain) :
    // l'exposition reste NOT_COVERED, jamais un zero.
    deadlines: [
      { kind: "BRIDGE_WITHDRAW_LAST", at: "2026-06-15T00:00:00Z", sourceIds: ["swellchain-sunset"], approximate: true },
      { kind: "NETWORK_SHUTDOWN", at: "2026-06-30T00:00:00Z", sourceIds: ["swellchain-sunset"], approximate: true },
    ],
    sources: {
      "swellchain-sunset": { url: "https://www.swellnetwork.io/post/sunsetting-swellchain-from-l2-to-faro", publisher: "Swell Network (annonce officielle du 28/04/2026)", publisherEn: "Swell Network (official announcement of 2026-04-28)", official: true, retrievedAt: "2026-11-21T12:00:00Z" },
    },
    recoveryAfterShutdown: "NOT_AVAILABLE",
    recoveryNote: "Depots coupes le 05/05/2026 ; retraits possibles jusqu'au 15/06/2026 ; arret du reseau ANNONCE pour le 30/06/2026 (FAQ de l'annonce) ; chaine encore observee vivante le 17/07/2026 par WCORE, RPC public introuvable (DNS) constate le 21/11/2026. Aucune recuperation officielle apres le 15/06/2026.",
    recoveryNoteEn: "Deposits closed on 2026-05-05; withdrawals possible until 2026-06-15; network shutdown ANNOUNCED for 2026-06-30 (announcement FAQ); chain still observed alive on 2026-07-17 by WCORE, public RPC not resolving (DNS) on 2026-11-21. No official recovery after 2026-06-15.",
    lastVerifiedAt: "2026-11-21T12:00:00Z",
  },
  {
    chainKey: "zero",
    chainId: 543210,
    name: "ZERO Network",
    status: "RETIRED",
    // 2026-11-21 : page d'aide officielle de Zerion du 21/05/2026 « How to bridge your assets off ZERϴ Network » (page relue) :
    // « ZERϴ Network is winding down on July 31, 2026 » ; le bridge d'entree est suspendu des l'annonce. Arret ANNONCE pour le
    // 31/07/2026 et constate par zero.network (la chaine ne produit plus de blocs) ; observation WCORE, hors source officielle :
    // les deux RPC (rpc.zerion.io, thirdweb) repondent « Node is not available » le 21/11/2026.
    // 2026-12-23 : la page d'aide citee renvoie depuis le 09/12 vers un article sur les points, qui confirme l'arret (« ZERϴ
    // Network has shut down ») ; la date du 31/07 vient de sa version du 21/05, relue le 21/11. zero.network ajoute comme source.
    // Aucune regle de recuperation apres la date limite n'est publiee : seul un formulaire d'aide figure sur zero.network
    // (« submit your address and we'll help you recover them »), cas par cas : UNKNOWN, jamais NOT_AVAILABLE ni AVAILABLE.
    // Aucun successeur de chaine. Heure non precisee : debut de journee UTC, marque approximate. Reseau retire du scan WCORE
    // (isRetiredChain) : l'exposition reste NOT_COVERED, jamais un zero.
    deadlines: [
      { kind: "BRIDGE_WITHDRAW_LAST", at: "2026-07-31T00:00:00Z", sourceIds: ["zero-site", "zero-bridge-off"], approximate: true },
      { kind: "NETWORK_SHUTDOWN", at: "2026-07-31T00:00:00Z", sourceIds: ["zero-site", "zero-bridge-off"], approximate: true },
    ],
    sources: {
      "zero-site": { url: "https://zero.network/", publisher: "ZERϴ Network (site officiel)", publisherEn: "ZERϴ Network (official website)", official: true, retrievedAt: "2026-12-23T07:16:00Z" },
      "zero-bridge-off": { url: "https://help.zerion.io/en/articles/15214238-how-to-bridge-your-assets-off-zer%CE%B8-network", publisher: "Zerion (page d'aide officielle)", publisherEn: "Zerion (official help page)", official: true, retrievedAt: "2026-12-23T07:16:00Z" },
    },
    recoveryAfterShutdown: "UNKNOWN",
    recoveryNote: "Réseau arrêté : la page d'aide de Zerion (« ZERϴ Network has shut down ») et zero.network, qui dit que la chaîne ne produit plus de blocs, le confirment. Pour des fonds restés dessus, zero.network propose un formulaire officiel (« submit your address and we'll help you recover them ») ; aucune règle ni aucun délai n'est publié.",
    recoveryNoteEn: "Network shut down: Zerion's help page (“ZERϴ Network has shut down”) and zero.network, which says the blockchain has stopped producing blocks, confirm it. For funds left on it, zero.network offers an official form (“submit your address and we'll help you recover them”); no rule or timeline is published.",
    lastVerifiedAt: "2026-12-23T07:16:00Z",
  },
  {
    chainKey: "dogechain",
    chainId: 2000,
    name: "Dogechain",
    status: "RETIRED",
    // 2026-11-22 : annonce officielle du 08/06/2026 (compte X @DogechainFamily, post relu) : « we are announcing the sunset of
    // Dogechain », fenetre de deux mois pour bridger et retirer, puis bridge mis hors ligne. Date exacte non citee dans le post :
    // environ le 08/08/2026, marque approximate ; le post ne date pas l'arret du reseau lui-meme (aucune echeance
    // NETWORK_SHUTDOWN). Instantane final des soldes DC ANNONCE avant l'arret du bridge (non verifie) ; aucun engagement de
    // relance (« No commitment is being made that Dogechain will return »). Observation WCORE, hors source officielle : tous les
    // RPC connus hors service le 22/11/2026. Reseau retire du scan WCORE (isRetiredChain).
    deadlines: [
      { kind: "BRIDGE_WITHDRAW_LAST", at: "2026-08-08T00:00:00Z", sourceIds: ["dogechain-sunset"], approximate: true },
    ],
    sources: {
      "dogechain-sunset": { url: "https://x.com/DogechainFamily/status/2063978930462175735", publisher: "Dogechain (annonce officielle du 08/06/2026)", publisherEn: "Dogechain (official announcement of 2026-06-08)", official: true, retrievedAt: "2026-11-22T14:30:00Z" },
    },
    recoveryAfterShutdown: "UNKNOWN",
    recoveryNote: "Arret annonce le 08/06/2026 avec une fenetre de deux mois pour bridger (vers le 08/08/2026). Un instantane final des soldes DC est annonce (non verifie) et « may serve as the basis for any future token distribution », sans engagement de relance ; les autres actifs restes sur la chaine ne sont pas presumes recuperables. RPC hors service le 22/11/2026 (observation WCORE).",
    recoveryNoteEn: "Shutdown announced on 2026-06-08 with a two-month window to bridge out (around 2026-08-08). A final snapshot of DC balances is announced (not verified) and “may serve as the basis for any future token distribution”, with no commitment to a relaunch; other assets left on the chain are not presumed recoverable. RPCs down on 2026-11-22 (WCORE observation).",
    lastVerifiedAt: "2026-11-22T14:30:00Z",
  },
  {
    chainKey: "step_network",
    chainId: 1234,
    name: "Step Network",
    status: "RETIRED",
    // 2026-11-22 : annonce officielle du 05/08/2026 (compte X @StepApp_, post relu) : « Step App is shutting down », « All services
    // will be winding down by August 21 », desengager les jetons avant cette date. Le post ne nomme pas la chaine Step Network :
    // aucune date d'arret du reseau n'est publiee (pas d'echeance NETWORK_SHUTDOWN) ; arret constate par WCORE (domaine RPC
    // disparu le 22/11/2026).
    deadlines: [
      { kind: "UNSTAKE_LAST", at: "2026-08-21T00:00:00Z", sourceIds: ["stepapp-shutdown"], approximate: true },
    ],
    sources: {
      "stepapp-shutdown": { url: "https://x.com/StepApp_/status/2085038602828783837", publisher: "Step App (annonce officielle du 05/08/2026)", publisherEn: "Step App (official announcement of 2026-08-05)", official: true, retrievedAt: "2026-11-22T14:30:00Z" },
    },
    recoveryAfterShutdown: "UNKNOWN",
    recoveryNote: "Step App a annonce le 05/08/2026 l'arret de tous ses services au 21/08/2026 et demande de desengager les jetons avant cette date ; rien n'est publie pour apres. Domaine RPC disparu le 22/11/2026 (observation WCORE).",
    recoveryNoteEn: "Step App announced on 2026-08-05 that all its services would wind down by 2026-08-21 and asked users to unstake before that date; nothing is published for afterwards. RPC domain gone on 2026-11-22 (WCORE observation).",
    lastVerifiedAt: "2026-11-22T14:30:00Z",
  },
  {
    chainKey: "shimmer_evm",
    chainId: 148,
    name: "ShimmerEVM",
    status: "RETIRED",
    // 2026-11-22 : page officielle shimmer.network (relue) : « Shimmer & ShimmerEVM Have Officially Shut Down » ; bridge LayerZero
    // ferme le 29/08/2026, production de blocs arretee le 30/09/2026, explorateurs et services termines. Heure non precisee.
    deadlines: [
      { kind: "BRIDGE_WITHDRAW_LAST", at: "2026-08-29T00:00:00Z", sourceIds: ["shimmer-shutdown"], approximate: true },
      { kind: "NETWORK_SHUTDOWN", at: "2026-09-30T00:00:00Z", sourceIds: ["shimmer-shutdown"], approximate: true },
    ],
    sources: {
      "shimmer-shutdown": { url: "https://shimmer.network/", publisher: "Shimmer Network (page officielle)", publisherEn: "Shimmer Network (official page)", official: true, retrievedAt: "2026-11-22T14:30:00Z" },
    },
    recoveryAfterShutdown: "UNKNOWN",
    recoveryNote: "Bridge LayerZero ferme le 29/08/2026 et production de blocs arretee le 30/09/2026 (page officielle shimmer.network) ; aucune voie de recuperation n'est mentionnee.",
    recoveryNoteEn: "LayerZero bridge closed on 2026-08-29 and block production stopped on 2026-09-30 (official shimmer.network page); no recovery path is mentioned.",
    lastVerifiedAt: "2026-11-22T14:30:00Z",
  },
  {
    chainKey: "hychain",
    chainId: 2911,
    name: "HYCHAIN",
    status: "RETIRED",
    // 2026-11-22 : annonce officielle du 25/08/2025 (compte X @hy_fdn, ex-@HYCHAIN_GAMES, article relu) : « HYCHAIN itself
    // (Arbitrum-based L2) will be sunset », $TOPIA remplace par $HYBUX sur Base (airdrop 2 HYBUX pour 1 TOPIA), actions a faire
    // avant le 01/09/2025 pour l'airdrop. Aucune date d'arret de la chaine n'est donnee ; arret constate par WCORE (RPC hors
    // service le 22/11/2026).
    // La date du 01/09/2025 est une condition d'eligibilite a l'airdrop, pas une fin de reclamation : aucune echeance.
    deadlines: [],
    sources: {
      "hychain-sunset": { url: "https://x.com/hy_fdn/status/1960071791411626000", publisher: "HY Foundation (annonce officielle du 25/08/2025)", publisherEn: "HY Foundation (official announcement of 2025-08-25)", official: true, retrievedAt: "2026-11-22T14:30:00Z" },
    },
    recoveryAfterShutdown: "UNKNOWN",
    recoveryNote: "HYCHAIN annoncee en fin de vie le 25/08/2025 au profit de Base ; le $TOPIA donnait droit a 2 $HYBUX sur Base si les actions etaient faites avant le 01/09/2025. Rien n'est publie pour apres. RPC hors service le 22/11/2026 (observation WCORE).",
    recoveryNoteEn: "HYCHAIN announced as sunset on 2025-08-25 in favour of Base; $TOPIA gave 2 $HYBUX on Base if the required steps were done before 2025-09-01. Nothing is published for afterwards. RPCs down on 2026-11-22 (WCORE observation).",
    lastVerifiedAt: "2026-11-22T14:30:00Z",
  },
  {
    chainKey: "forma",
    chainId: 984122,
    name: "Forma",
    status: "RETIRED",
    // 2026-11-22 : annonce officielle du 22/10/2026 (compte X de l'equipe, renomme @modularium_art ; post relu) : arret au bloc
    // 34 567 890, « estimated around November 5 », environ deux semaines pour retirer avant l'arret, puis instantane et
    // migration du TIA restant vers Eden (meme adresse, reseau EVM). Page officielle du bridge (docs.forma.art, relue le
    // 22/11/2026) : « Forma has shut down » et « All unbridged TIA on Forma has been airdropped to Eden » : recuperation
    // AVAILABLE (le TIA est deja credite sur Eden, a bridger vers Celestia). Les NFT se reclament sur le site Modularium relance
    // (pas de largage automatique). Observation WCORE, hors source officielle : le RPC public rend un dernier bloc
    // (34 262 256) date du 29/10/2026, avant le bloc annonce. Heure non precisee : debut de journee UTC, marque approximate.
    deadlines: [
      { kind: "BRIDGE_WITHDRAW_LAST", at: "2026-11-05T00:00:00Z", sourceIds: ["forma-shutdown-block"], approximate: true },
      { kind: "NETWORK_SHUTDOWN", at: "2026-11-05T00:00:00Z", sourceIds: ["forma-shutdown-block", "forma-bridge-shutdown"], approximate: true },
    ],
    sources: {
      "forma-shutdown-block": { url: "https://x.com/modularium_art/status/2113385579555495982", publisher: "Forma / Modularium (compte X officiel, annonce du 22/10/2026)", publisherEn: "Forma / Modularium (official X account, announcement of 2026-10-22)", official: true, retrievedAt: "2026-11-22T08:30:00Z" },
      "forma-bridge-shutdown": { url: "https://docs.forma.art/", publisher: "Forma (page officielle du bridge)", publisherEn: "Forma (official bridge page)", official: true, retrievedAt: "2026-11-22T08:30:00Z" },
    },
    recoveryAfterShutdown: "AVAILABLE",
    recoveryNote: "« All unbridged TIA on Forma has been airdropped to Eden. » Le TIA reste sur Forma a l'arret est credite sur Eden, a la meme adresse (reseau EVM) : le retirer depuis eden.zone vers Celestia. Les NFT Forma se reclament sur le site Modularium relance, sur Ethereum (aucun largage automatique). Aucune date limite de reclamation publiee.",
    recoveryNoteEn: "“All unbridged TIA on Forma has been airdropped to Eden.” TIA left on Forma at the halt is credited on Eden, at the same address (EVM network): withdraw it from eden.zone to Celestia. Forma NFTs are claimed on the relaunched Modularium site, on Ethereum (no automatic airdrop). No claim deadline published.",
    lastVerifiedAt: "2026-11-22T08:30:00Z",
  },
  {
    chainKey: "zklinknova",
    chainId: 810180,
    name: "zkLink Nova",
    status: "WINDING_DOWN",
    // 2026-11-22 : fiche RETIRED, reseau suspendu et retraits coupes apres l'exploit du 28-29/10/2026.
    // 2027-01-01 : annonces officielles lues en entier. 26/11 : « network services have been restored », retraits rouverts ; ponts d'Ethereum,
    // Optimism, Mantle et Base compromis, actifs « under investigation ». 25/12 : « Official Sunset Date: January 25, 2027 », sans heure (debut de
    // journee UTC retenu), retraits a terminer « before the deadline ». Le portail, lu le 01/01, n'ouvre plus que Linea, Arbitrum, Manta et
    // zkSync Era (Scroll, cite le 26/11, est ferme). Rien sur l'apres-arret : UNKNOWN. Le reseau produit de nouveau des blocs.
    deadlines: [
      { kind: "WITHDRAW_LAST", at: "2027-01-25T00:00:00Z", sourceIds: ["zklink-sunset"], approximate: true },
      { kind: "NETWORK_SHUTDOWN", at: "2027-01-25T00:00:00Z", sourceIds: ["zklink-sunset"], approximate: true },
    ],
    sources: {
      "zklink-sunset": { url: "https://x.com/zkLink_Official/status/2136508023095095447", publisher: "zkLink (compte X officiel, annonce du 25/12/2026)", publisherEn: "zkLink (official X account, announcement of 2026-12-25)", official: true, retrievedAt: "2027-01-01T10:20:00Z" },
      "zklink-restored": { url: "https://x.com/zkLink_Official/status/2125894223182606469", publisher: "zkLink (compte X officiel, 26/11/2026)", publisherEn: "zkLink (official X account, 2026-11-26)", official: true, retrievedAt: "2027-01-01T10:20:00Z" },
      "zklink-portal": { url: "https://portal.zklink.io/withdraw", publisher: "zkLink (portail officiel de retrait)", publisherEn: "zkLink (official withdrawal portal)", official: true, retrievedAt: "2027-01-01T10:10:00Z" },
    },
    recoveryAfterShutdown: "UNKNOWN",
    recoveryNote: "Arrêt du réseau annoncé pour le 25/01/2027, sans heure. Les retraits ont rouvert, sur portal.zklink.io, vers Linea, Arbitrum, Manta et zkSync Era seulement (portail lu le 01/01/2027 ; la liste peut encore changer) : lancez-les tôt, le portail prévient qu'ils peuvent être longs et demande de ne pas relancer un retrait en cours. Gardez de quoi payer les frais sur le réseau d'arrivée pour réclamer. Retraits vers Ethereum, Optimism, Mantle et Base toujours suspendus depuis l'exploit d'octobre 2026 : l'équipe dit enquêter sur les actifs concernés. L'annonce ne dit rien de ce qui restera après l'arrêt.",
    recoveryNoteEn: "Network shutdown announced for 2027-01-25, with no time given. Withdrawals have reopened, on portal.zklink.io, to Linea, Arbitrum, Manta and zkSync Era only (portal read on 2027-01-01; the list may still change): start them early, as the portal warns they may take longer and asks you not to resubmit a pending withdrawal. Keep enough gas on the destination network to claim. Withdrawals to Ethereum, Optimism, Mantle and Base remain suspended since the October 2026 exploit: the team says the affected assets are under investigation. The announcement does not say what happens to funds left after the shutdown.",
    lastVerifiedAt: "2027-01-01T10:20:00Z",
  },
  {
    chainKey: "cyber",
    chainId: 7560,
    name: "Cyber",
    status: "WINDING_DOWN",
    // 2026-12-12 : annonce officielle « Cyber L2 Sunset: Timeline and What You Need to Do » (compte X @BuildOnCyber, 09/12/2026,
    // article relu en entier) ; signal de CM. Dates UTC publiees : retraits du bridge officiel acceptes jusqu'au 05/01/2027 12:00,
    // dernier bloc le 11/01/2027 12:00. Le CYBER (et cCYBER) de Cyber L2 a ete fige au bloc 41 678 300 : reclamation 1:1 sur
    // BNB Chain du 11/12/2026 au 11/12/2027, sans rien faire sur Cyber L2. ETH, WETH, USDT, USDC, ALT non retires :
    // reclamation sur Ethereum du 15/01/2027 au 15/01/2028 (annoncee, pas encore ouverte : PLANNED).
    deadlines: [
      { kind: "BRIDGE_WITHDRAW_LAST", at: "2027-01-05T12:00:00Z", sourceIds: ["cyber-l2-sunset"], assets: ["ETH", "WETH", "USDT", "USDC", "ALT"] },
      { kind: "NETWORK_SHUTDOWN", at: "2027-01-11T12:00:00Z", sourceIds: ["cyber-l2-sunset"] },
    ],
    sources: {
      "cyber-l2-sunset": { url: "https://x.com/BuildOnCyber/status/2130500271138910661", publisher: "Cyber (compte X officiel, article du 09/12/2026)", publisherEn: "Cyber (official X account, article of 2026-12-09)", official: true, retrievedAt: "2026-12-12T16:00:00Z" },
    },
    recoveryAfterShutdown: "PLANNED",
    recoveryNote: "CYBER de Cyber L2 (instantané du 09/12/2026, bloc 41 678 300) : réclamation 1:1 sur BNB Chain ouverte du 11/12/2026 au 11/12/2027, sans rien faire sur Cyber L2. ETH, WETH, USDT, USDC, ALT : un retrait déjà engagé et encore en attente à l'arrêt sera finalisé par Cyber, vers le 15/01/2027 ; ce qui n'a pas été retiré se réclamera sur Ethereum (cyber.co/l2-migration/recovery) du 15/01/2027 au 15/01/2028.",
    recoveryNoteEn: "CYBER on Cyber L2 (snapshot of 2026-12-09, block 41,678,300): 1:1 claim on BNB Chain open from 2026-12-11 to 2027-12-11, nothing to do on Cyber L2. ETH, WETH, USDT, USDC, ALT: a withdrawal already started and still pending at the halt will be completed by Cyber, expected around 2027-01-15; whatever was not withdrawn will be claimable on Ethereum (cyber.co/l2-migration/recovery) from 2027-01-15 to 2028-01-15.",
    lastVerifiedAt: "2026-12-12T16:00:00Z",
  },
  {
    chainKey: "iota_evm",
    chainId: 8822,
    name: "IOTA EVM",
    status: "WINDING_DOWN",
    // 2026-12-20 (signal WCORE CM, blog officiel relu) : apres deux exploits (5-6/12), reseau relance le 18/12 en mode retrait seul
    // (depots et nouveaux contrats desactives) ; arret definitif annonce le 31/01/2027, heure non precisee : debut de journee UTC
    // retenu (lecture la plus prudente). Retrait vers la couche 1 par un contrat de reclamation controle, minimum 10 IOTA.
    deadlines: [
      { kind: "WITHDRAW_LAST", at: "2027-01-31T00:00:00Z", sourceIds: ["iota-blog-sunset"], approximate: true },
      { kind: "NETWORK_SHUTDOWN", at: "2027-01-31T00:00:00Z", sourceIds: ["iota-blog-sunset"], approximate: true },
    ],
    sources: {
      "iota-blog-sunset": { url: "https://blog.iota.org/iota-evm-sunset/", publisher: "IOTA Foundation (blog officiel)", publisherEn: "IOTA Foundation (official blog)", official: true, retrievedAt: "2026-12-20T16:40:00Z" },
    },
    // Le blog ne decrit aucune recuperation apres l'arret : inconnu.
    recoveryAfterShutdown: "UNKNOWN",
    recoveryNote: "Mode retrait seul depuis le 18/12/2026 (dépôts et nouveaux contrats désactivés). Retrait vers la couche 1 par un contrat de réclamation contrôlé, minimum 10 IOTA. Le blog demande de retirer bien avant l'arrêt et annonce que les pertes des deux exploits de décembre seront couvertes.",
    recoveryNoteEn: "Withdrawal-only mode since 18 Dec 2026 (deposits and new contracts disabled). Withdrawals to Layer 1 go through a gated claim contract, minimum 10 IOTA. The blog asks users to withdraw well ahead of the shutdown and says losses from the two December exploits will be covered.",
    lastVerifiedAt: "2026-12-20T16:40:00Z",
  },
  {
    chainKey: "harmony",
    chainId: 1666600000,
    name: "Harmony",
    status: "RETIRED",
    // 2026-12-22 : arret constate (dernier bloc 93 624 315 du 10/09/2026 14:41 UTC, quatre noeuds). Le depot officiel publie le
    // jeton ERC-20 de remplacement et le releve « snapshot-20260911.csv », dont le dernier commit (30/09) dit « snapshot airdropping
    // non-vault balance, for wallets with >=1 ONE total balance ». Aucune date d'arret publiee : pas d'echeance, la date du releve
    // n'est pas celle de l'arret. Envoi verifie sur Ethereum le 22/12 par sondage du releve : credite au solde exact pour une partie
    // des adresses, rien pour les autres. UNKNOWN : ni reclamation ouverte (AVAILABLE), ni procedure a venir (PLANNED).
    deadlines: [],
    sources: {
      "harmony-erc20": { url: "https://github.com/harmony-one/erc20", publisher: "Harmony (dépôt GitHub officiel)", publisherEn: "Harmony (official GitHub repository)", official: true, retrievedAt: "2026-12-22T17:15:00Z" },
    },
    recoveryAfterShutdown: "UNKNOWN",
    recoveryNote: "Réseau arrêté : dernier bloc constaté le 10/09/2026, sans date d'arrêt publiée. Harmony remplace le ONE par un jeton ERC-20 sur Ethereum, envoyé à la même adresse d'après un relevé des soldes du 11/09/2026 : aucune réclamation à faire. Le dépôt officiel limite cet envoi aux portefeuilles d'au moins 1 ONE et au solde hors « vault ». Au 22/12/2026, une partie seulement des adresses contrôlées l'avait reçu : vérifiez la vôtre sur Ethereum. Rien ne garantit un envoi ultérieur aux autres ; rien n'est annoncé dans ce dépôt pour les autres jetons du réseau.",
    recoveryNoteEn: "Network halted: last block observed on 2026-09-10, no shutdown date published. Harmony replaces ONE with an ERC-20 token on Ethereum, sent to the same address from a balance snapshot dated 2026-09-11: nothing to claim. The official repository limits this distribution to wallets holding at least 1 ONE and to their non-“vault” balance. As of 2026-12-22 only some of the addresses checked had received it: check yours on Ethereum. Nothing guarantees a later transfer to the others; the repository says nothing about other tokens on the network.",
    lastVerifiedAt: "2026-12-22T17:15:00Z",
  },
  {
    chainKey: "stride",
    chainId: "stride-1",
    name: "Stride",
    status: "RETIRED",
    // 2026-12-23 : premiere chaine Cosmos du registre (identifiant en texte). Site officiel, rubrique « Stride is winding down »
    // (proposition 286) : arret « By Nov 20, 2026 », sans heure ; rachats sur Osmosis a taux fixe, « there is no deadline to redeem » ;
    // « Once the chain halts, tokens left on Stride will not be recoverable ». La page n'a pas ete mise a jour depuis l'arret.
    // Observations WCORE du 23/12, hors source officielle : aucun des neuf noeuds publics ne repond ; derniere heure de bloc relayee a
    // une autre chaine 2026-11-13 16:30:59 UTC (client IBC de Celestia) ; sur Osmosis, un pool a taux fixe repond pour stATOM (3634),
    // stTIA (3628), stOSMO (3647), stDYDX (3639), stINJ (3642), stLUNA (3650), stJUNO (3644), stSAGA (3653), stSOMM (3652), stISLM (3641).
    // Envoi des soldes vers Osmosis : annonce « our best », execution non verifiable (noeuds eteints). Recuperation UNKNOWN et non
    // AVAILABLE : l'echange ouvert vise les stTokens deja sur Osmosis, pas une position restee sur Stride.
    deadlines: [
      { kind: "NETWORK_SHUTDOWN", at: "2026-11-20T00:00:00Z", sourceIds: ["stride-wind-down"], approximate: true },
    ],
    sources: {
      "stride-wind-down": { url: "https://app.stride.zone/", publisher: "Stride (site officiel, rubrique « Stride is winding down »)", publisherEn: "Stride (official site, “Stride is winding down” section)", official: true, retrievedAt: "2026-12-23T03:50:00Z" },
      "stride-v35": { url: "https://github.com/Stride-Labs/stride/releases/tag/v35.0.0", publisher: "Stride Labs (notes de la version v35.0.0, 06/10/2026)", publisherEn: "Stride Labs (v35.0.0 release notes, 2026-10-06)", official: true, retrievedAt: "2026-12-23T03:50:00Z" },
    },
    recoveryAfterShutdown: "UNKNOWN",
    recoveryNote: "Réseau arrêté : dernier bloc relayé constaté le 13/11/2026. Les stTokens (stATOM, stTIA, stOSMO, stDYDX, stINJ, stLUNA…) s'échangent contre le jeton d'origine sur Osmosis, à taux fixe et sans date limite ; les pools de dix d'entre eux répondent au 23/12/2026. Stride disait faire de son mieux pour envoyer les STRD et stTokens restés sur Stride à l'adresse Osmosis correspondante avant l'arrêt : à vérifier sur Osmosis. Ce qui est resté sur Stride n'est pas récupérable.",
    recoveryNoteEn: "Network halted: last relayed block observed on 2026-11-13. stTokens (stATOM, stTIA, stOSMO, stDYDX, stINJ, stLUNA…) can be swapped for the original token on Osmosis, at a fixed rate and with no deadline; the pools for ten of them respond as of 2026-12-23. Stride said it would do its best to send STRD and stTokens left on Stride to the matching Osmosis address before the halt: check on Osmosis. Whatever stayed on Stride is not recoverable.",
    lastVerifiedAt: "2026-12-23T03:50:00Z",
  },
  {
    chainKey: "bob",
    chainId: 60808,
    name: "BOB",
    status: "WINDING_DOWN",
    // 2026-12-23 : deux articles officiels du 17/12/2026 relus (alerte de la veille du 17/12). « planned to halt on 20 March 2027 », heure
    // non precisee : debut de journee UTC retenu (lecture la plus prudente). Apres l'arret, seuls les actifs venus par le bridge natif se
    // reclament sur Ethereum, pendant 12 mois : annonce, pas encore ouvert (PLANNED). Les autres doivent sortir avant. Le jeton BOB sera
    // recree sur Ethereum a la meme adresse, a une date encore a annoncer.
    deadlines: [
      { kind: "WITHDRAW_LAST", at: "2027-03-20T00:00:00Z", sourceIds: ["bob-migration-guide"], approximate: true },
      { kind: "NETWORK_SHUTDOWN", at: "2027-03-20T00:00:00Z", sourceIds: ["bob-migration-guide", "bob-announcement"], approximate: true },
    ],
    sources: {
      "bob-migration-guide": { url: "https://www.gobob.xyz/en/blog/asset-migration-guide", publisher: "BOB (blog officiel, guide de migration du 17/12/2026)", publisherEn: "BOB (official blog, migration guide of 2026-12-17)", official: true, retrievedAt: "2026-12-23T03:50:00Z" },
      "bob-announcement": { url: "https://www.gobob.xyz/en/blog/doubling-down-on-bob-gateway", publisher: "BOB (blog officiel, annonce du 17/12/2026)", publisherEn: "BOB (official blog, announcement of 2026-12-17)", official: true, retrievedAt: "2026-12-23T03:50:00Z" },
    },
    recoveryAfterShutdown: "PLANNED",
    recoveryNote: "Actifs venus par le bridge natif (ETH, WBTC, USDT, LBTC, DAI…) : à retirer vers Ethereum avant l'arrêt ; ce qui restera se réclamera sur Ethereum pendant 12 mois, d'après l'annonce. Actifs venus autrement (CCIP dont SolvBTC, uniBTC, USDC.e et tBTC, LayerZero dont satUSD, wstETH de Lido…) : à sortir avant le 20/03/2027, aucune réclamation ensuite. Jeton BOB : recréé sur Ethereum à la même adresse, à une date encore à annoncer, s'il est dans un portefeuille classique ; à retirer avant cette date s'il est en staking, dans un pool ou dans un portefeuille-contrat.",
    recoveryNoteEn: "Assets that came through the native bridge (ETH, WBTC, USDT, LBTC, DAI…): withdraw them to Ethereum before the halt; whatever is left will be claimable on Ethereum for 12 months, according to the announcement. Assets that came another way (CCIP including SolvBTC, uniBTC, USDC.e and tBTC, LayerZero including satUSD, Lido wstETH…): move them out before 2027-03-20, no claim afterwards. BOB token: recreated on Ethereum at the same address, on a date yet to be announced, when held in a regular wallet; withdraw it before that date when staked, in a pool or in a smart contract wallet.",
    lastVerifiedAt: "2026-12-23T03:50:00Z",
  },
  {
    chainKey: "eclipse",
    chainId: "EAQLJCV2mh23BsK2P9oYpV5CHVLDNHTx",
    name: "Eclipse",
    status: "WINDING_DOWN",
    // 2026-12-23 : avis officiel de fermeture lu en entier (annonce du 22/12/2026 sur le compte X @EclipseFND). Reseau SVM, non suivi par
    // WCORE : l'identifiant est la reference CAIP-2 (debut de l'empreinte du bloc de genese, lue sur le noeud officiel). Les depots par le bridge officiel ferment le
    // 15/01/2027. BRIDGE_WITHDRAW_LAST et CLAIM_END ne visent que l'ETH sorti par ce bridge. L'avis cite d'autres routes (Relay,
    // Nexus) sans date de fin propre : otherExits, rien n'est dit bloque avant l'arret. « Assets left on Eclipse after mainnet stops processing transactions can no longer be withdrawn ».
    deadlines: [
      { kind: "BRIDGE_WITHDRAW_LAST", at: "2027-02-15T12:00:00Z", sourceIds: ["eclipse-winddown"], assets: ["ETH"], otherExits: true },
      { kind: "CLAIM_END", at: "2027-02-28T12:00:00Z", sourceIds: ["eclipse-winddown"], assets: ["ETH"] },
      { kind: "NETWORK_SHUTDOWN", at: "2027-03-31T12:00:00Z", sourceIds: ["eclipse-winddown"] },
    ],
    sources: {
      "eclipse-winddown": { url: "https://docs.eclipse.xyz/eclipse-mainnet-winddown-notice", publisher: "Eclipse (documentation officielle, avis de fermeture)", publisherEn: "Eclipse (official documentation, winddown notice)", official: true, retrievedAt: "2026-12-23T07:47:53Z" },
    },
    recoveryAfterShutdown: "NOT_AVAILABLE",
    recoveryNote: "Rien ne se récupère après l'arrêt du 31/03/2027 à 12:00 UTC, d'après l'avis officiel. L'ETH sort par le bridge officiel : retrait à lancer avant le 15/02/2027 à 12:00 UTC (minimum 0,002 ETH, attente de 24 h), puis à réclamer sur Ethereum avant le 28/02/2027 à 12:00 UTC. Les autres jetons passent par des ponts tiers, et certains pourraient n'avoir aucune sortie. Les dépôts par le bridge officiel ferment le 15/01/2027.",
    recoveryNoteEn: "Nothing can be recovered after the shutdown of 2027-03-31 at 12:00 UTC, according to the official notice. ETH leaves through the official bridge: start the withdrawal before 2027-02-15 at 12:00 UTC (0.002 ETH minimum, 24 h wait), then claim it on Ethereum before 2027-02-28 at 12:00 UTC. Other tokens go through third-party bridges, and some may have no way out. Deposits through the official bridge close on 2027-01-15.",
    lastVerifiedAt: "2026-12-23T07:47:53Z",
  },
  {
    chainKey: "constellation",
    chainId: "main2",
    name: "Constellation",
    status: "WINDING_DOWN",
    // 2026-12-23 : annonce officielle du 17/12/2026 lue en entier. Le reseau (Hypergraph) s'arrete le 17/01/2027 a 00:00 UTC ; le bridge
    // officiel reste ouvert un an comme portail de reclamation sur Base (« Claims close permanently on January 17, 2028 », sans heure).
    // PLANNED : le portail ouvre a l'arret, la fiche est a relire ce jour-la. Reseau non suivi par WCORE et sans numero EVM : « main2 »
    // est son identifiant dans le portefeuille officiel Stargazer (source/constants/index.ts), dont le chainId 1 est deja celui d'Ethereum.
    deadlines: [
      { kind: "NETWORK_SHUTDOWN", at: "2027-01-17T00:00:00Z", sourceIds: ["constellation-shutdown"] },
      { kind: "CLAIM_END", at: "2028-01-17T00:00:00Z", sourceIds: ["constellation-shutdown"], approximate: true },
    ],
    sources: {
      "constellation-shutdown": { url: "https://constellationnetwork.io/blog/hypergraph-shutdown-move-to-base/", publisher: "Constellation (blog officiel, 17/12/2026)", publisherEn: "Constellation (official blog, 2026-12-17)", official: true, retrievedAt: "2026-12-23T09:11:00Z" },
    },
    recoveryAfterShutdown: "PLANNED",
    recoveryNote: "DAG, DOR, USDC.dag et UP : à envoyer vers Base par le bridge officiel avant l'arrêt du 17/01/2027 à 00:00 UTC. Ce qui restera se réclamera sur Base par ce même bridge, avec le même portefeuille, jusqu'au 17/01/2028, d'après l'annonce. Jetons sur une plateforme : les retirer d'abord vers son propre portefeuille. L'annonce ne dit rien des autres jetons du réseau.",
    recoveryNoteEn: "DAG, DOR, USDC.dag and UP: send them to Base through the official bridge before the shutdown of 2027-01-17 at 00:00 UTC. Whatever is left will be claimable on Base through the same bridge, with the same wallet, until 2028-01-17, according to the announcement. Tokens on an exchange: withdraw them to your own wallet first. The announcement does not mention the network's other tokens.",
    lastVerifiedAt: "2026-12-23T09:11:00Z",
  },
  {
    chainKey: "acala",
    chainId: 787,
    name: "Acala",
    status: "WINDING_DOWN",
    // 2026-12-23 : referendum 195 (execute le 14/11/2026) et guide de retrait officiel lus en entier. « The exit window runs until Feb 10,
    // 2027, and Acala then stops producing blocks », « unbounding LDOT before Jan 12, 2027 », sans heure : debut de journee UTC retenu.
    // LDOT verrouille pour un validateur : avant le 16/12/2026 d'apres le referendum (le guide ecrit 2027, apres l'arret : coquille).
    // UNKNOWN : « we will do our best to return remaining external assets [...] though not every asset can be returned » n'est ni une
    // reclamation ouverte, ni une procedure a suivre. 787 = eth_chainId lu sur le noeud officiel (EVM+). Reseau non suivi par WCORE.
    deadlines: [
      { kind: "UNSTAKE_LAST", at: "2027-01-12T00:00:00Z", sourceIds: ["acala-withdrawal-guide", "acala-referendum"], assets: ["LDOT"], liquidStaking: true, approximate: true },
      { kind: "NETWORK_SHUTDOWN", at: "2027-02-10T00:00:00Z", sourceIds: ["acala-withdrawal-guide", "acala-referendum"], approximate: true },
    ],
    sources: {
      "acala-withdrawal-guide": { url: "https://wiki.acala.network/withdrawal-guide", publisher: "Acala (wiki officiel, guide de retrait)", publisherEn: "Acala (official wiki, withdrawal guide)", official: true, retrievedAt: "2026-12-23T09:11:00Z" },
      "acala-referendum": { url: "https://acala.subsquare.io/democracy/referenda/195", publisher: "Acala (référendum 195, adopté)", publisherEn: "Acala (referendum 195, passed)", official: true, retrievedAt: "2026-12-23T09:11:00Z" },
    },
    recoveryAfterShutdown: "UNKNOWN",
    recoveryNote: "DOT, USDC, USDT et autres jetons venus d'ailleurs : à sortir avant le 10/02/2027. À l'arrêt, l'équipe dit qu'elle fera de son mieux pour rendre ce qui reste sur le même compte de Polkadot Asset Hub, mais que tout ne pourra pas l'être. LDOT : demander le déblocage avant le 12/01/2027 (28 jours d'attente) ; verrouillé pour un validateur précis, il fallait le faire avant le 16/12/2026. ACA ne peut pas être retiré : il reste sur Acala.",
    recoveryNoteEn: "DOT, USDC, USDT and other tokens that came from elsewhere: move them out before 2027-02-10. At the shutdown, the team says it will do its best to return what is left to the same account on Polkadot Asset Hub, but that not every asset can be returned. LDOT: request the unbonding before 2027-01-12 (28-day wait); when locked for a specific validator, this had to be done before 2026-12-16. ACA cannot be withdrawn: it stays on Acala.",
    lastVerifiedAt: "2026-12-23T09:11:00Z",
  },
  {
    chainKey: "karura",
    chainId: 686,
    name: "Karura",
    status: "WINDING_DOWN",
    // 2026-12-23 : referendum 137 (execute) et guide de retrait officiel, commun avec Acala, lus en entier. « The exit window runs until Feb
    // 10, 2027, and Karura then stops producing blocks », « LKSM holders shall unbond before Feb 2, 2027 », sans heure : debut de
    // journee UTC retenu. UNKNOWN : meme retour « au mieux » que pour Acala. 686 = eth_chainId lu sur le noeud officiel (EVM+).
    deadlines: [
      { kind: "UNSTAKE_LAST", at: "2027-02-02T00:00:00Z", sourceIds: ["karura-withdrawal-guide", "karura-referendum"], assets: ["LKSM"], liquidStaking: true, approximate: true },
      { kind: "NETWORK_SHUTDOWN", at: "2027-02-10T00:00:00Z", sourceIds: ["karura-withdrawal-guide", "karura-referendum"], approximate: true },
    ],
    sources: {
      "karura-withdrawal-guide": { url: "https://wiki.acala.network/withdrawal-guide", publisher: "Acala (wiki officiel, guide de retrait)", publisherEn: "Acala (official wiki, withdrawal guide)", official: true, retrievedAt: "2026-12-23T09:11:00Z" },
      "karura-referendum": { url: "https://karura.subsquare.io/democracy/referenda/137", publisher: "Karura (référendum 137, adopté)", publisherEn: "Karura (referendum 137, passed)", official: true, retrievedAt: "2026-12-23T09:11:00Z" },
    },
    recoveryAfterShutdown: "UNKNOWN",
    recoveryNote: "KSM et autres jetons venus d'ailleurs : à sortir avant le 10/02/2027. À l'arrêt, l'équipe dit qu'elle fera de son mieux, en dernier recours, pour rendre ce qui reste sur le compte du détenteur de Kusama Asset Hub. LKSM : demander le déblocage avant le 02/02/2027 (7 jours d'attente). KAR ne peut pas être retiré : il reste sur Karura.",
    recoveryNoteEn: "KSM and other tokens that came from elsewhere: move them out before 2027-02-10. At the shutdown, the team says it will do its best, as a last resort, to return what is left to the holder's account on Kusama Asset Hub. LKSM: request the unbonding before 2027-02-02 (7-day wait). KAR cannot be withdrawn: it stays on Karura.",
    lastVerifiedAt: "2026-12-23T09:11:00Z",
  },
  {
    chainKey: "fantom",
    chainId: 250,
    name: "Fantom Opera",
    status: "WINDING_DOWN",
    // 2026-12-23 : Sonic Labs a annonce le 07/04/2026 l'arret d'Opera (transferts avant le 30/06/2026 17:00 GMT), puis l'a reporte le
    // 23/06/2026 : « It will stay live until at least the end of the year ». Le 20/11/2026, au sujet des ponts FTM vers S : « we are
    // working toward closing them. We will announce a final conversion deadline in advance ». Aucune date publiee (flux du blog relu le
    // 23/12) : pas d'echeance, la fin d'annee est un minimum annonce et non un arret. Observation WCORE du 23/12, hors source
    // officielle : le reseau produit des blocs.
    deadlines: [],
    sources: {
      "sonic-bridges-closing": { url: "https://www.soniclabs.com/blog/s-supply-statement/", publisher: "Sonic Labs (blog officiel, 20/11/2026)", publisherEn: "Sonic Labs (official blog, 2026-11-20)", official: true, retrievedAt: "2026-12-23T03:50:00Z" },
      "sonic-opera-stays": { url: "https://www.soniclabs.com/blog/the-first-1/", publisher: "Sonic Labs (blog officiel, 23/06/2026)", publisherEn: "Sonic Labs (official blog, 2026-06-23)", official: true, retrievedAt: "2026-12-23T03:50:00Z" },
      "sonic-opera-sunset": { url: "https://www.soniclabs.com/blog/sonics-successful-network-migration-what-this-means-for-fantom-opera/", publisher: "Sonic Labs (blog officiel, 07/04/2026)", publisherEn: "Sonic Labs (official blog, 2026-04-07)", official: true, retrievedAt: "2026-12-23T03:50:00Z" },
    },
    recoveryAfterShutdown: "UNKNOWN",
    recoveryNote: "Réseau encore en service, sans date d'arrêt : l'arrêt prévu le 30/06/2026 a été reporté à « at least the end of the year ». Sonic Labs prépare la fermeture des ponts FTM vers S et annoncera la date limite à l'avance. Convertir les FTM en S par le portail officiel (my.soniclabs.com/upgrade) et sortir les autres actifs sans attendre cette date. Aucune récupération après l'arrêt n'est décrite.",
    recoveryNoteEn: "Network still running, with no shutdown date: the halt planned for 2026-06-30 was postponed to “at least the end of the year”. Sonic Labs is preparing to close the FTM to S bridges and will announce the deadline in advance. Convert FTM to S through the official portal (my.soniclabs.com/upgrade) and move other assets out without waiting for that date. No recovery after the halt is described.",
    lastVerifiedAt: "2026-12-23T03:50:00Z",
  },
  {
    chainKey: "scroll",
    chainId: 534352,
    name: "Scroll",
    status: "WINDING_DOWN",
    // 2026-12-24 : pas une fermeture. Proposition revisee du 10/12/2026 lue en entier : reseau prive et a acces restreint pour l'IA,
    // « planned for early January 2027 », « DeFi applications on Scroll will no longer be supported after the upgrade », etapes a faire
    // « before January 1, 2027 », et « Bridge support for ETH, USDC, USDT, and other assets will continue after the upgrade ». D'ou
    // DEFI_EXIT_LAST (jamais « dernier retrait ») et AVAILABLE. positions.scroll.io : le bridge officiel ne sort que cinq jetons. Une FAQ
    // officielle plus ancienne et non datee parle encore du deuxieme trimestre 2027 : la date la plus prudente est retenue.
    deadlines: [
      { kind: "DEFI_EXIT_LAST", at: "2027-01-01T00:00:00Z", sourceIds: ["scroll-proposal"], approximate: true },
    ],
    sources: {
      "scroll-proposal": { url: "https://forum.scroll.io/t/revised-proposal-evolving-scroll-into-a-privacy-focused-application-specific-network-for-ai/1887", publisher: "Scroll (forum officiel de gouvernance, proposition révisée)", publisherEn: "Scroll (official governance forum, revised proposal)", official: true, retrievedAt: "2026-12-24T07:45:00Z" },
      "scroll-positions": { url: "https://positions.scroll.io/", publisher: "Scroll (page officielle de vérification des positions)", publisherEn: "Scroll (official positions checker)", official: true, retrievedAt: "2026-12-24T07:45:00Z" },
    },
    recoveryAfterShutdown: "AVAILABLE",
    recoveryNote: "Scroll ne ferme pas : le réseau doit devenir privé et réservé à l'IA début janvier 2027, et ses applications DeFi ne seront plus prises en charge. Scroll demande de fermer ses positions DeFi et de ramener ses actifs sur Ethereum avant le 01/01/2027. Le bridge officiel reste annoncé après la mise à niveau, mais il ne sort que ETH, USDC, USDT, SCR et USX : tout autre jeton est à échanger ou à sortir par ses propres moyens avant.",
    recoveryNoteEn: "Scroll is not shutting down: the network is due to become private and dedicated to AI in early January 2027, and its DeFi applications will no longer be supported. Scroll asks users to close their DeFi positions and move their assets to Ethereum before 2027-01-01. The official bridge is announced to stay after the upgrade, but it only withdraws ETH, USDC, USDT, SCR and USX: any other token has to be swapped or moved out by its holder before then.",
    lastVerifiedAt: "2026-12-24T07:45:00Z",
  },
  {
    chainKey: "hpp",
    chainId: 190415,
    name: "HPP Mainnet",
    status: "WINDING_DOWN",
    // 2026-12-31 : annonce officielle du 28/12/2026 lue en entier. Contrat de staking en pause le 31/01/2027 a 15:00 UTC, retraits vers Ethereum a
    // lancer « by » le 19/02 (date conseillee, sans heure : debut de journee UTC retenu ; advisory : l'arret prend le relais), arret le 28/02 a 14:59 UTC. Soldes HPP, CHIP, ETH et USDC.e restants
    // renvoyes a la meme adresse sur Base sous un mois : annonce (PLANNED). Reseau absent du scan WCORE.
    deadlines: [
      { kind: "UNSTAKE_LAST", at: "2027-01-31T15:00:00Z", sourceIds: ["hpp-sunset"], assets: ["HPP"] },
      { kind: "BRIDGE_WITHDRAW_LAST", at: "2027-02-19T00:00:00Z", sourceIds: ["hpp-sunset"], assets: ["HPP", "ETH", "USDC.e"], approximate: true, advisory: true },
      { kind: "NETWORK_SHUTDOWN", at: "2027-02-28T14:59:00Z", sourceIds: ["hpp-sunset"] },
    ],
    sources: {
      "hpp-sunset": { url: "https://blog.hpp.io/moving-hpp-stack-to-base/", publisher: "HPP (blog officiel, annonce du 28/12/2026)", publisherEn: "HPP (official blog, announcement of 2026-12-28)", official: true, retrievedAt: "2026-12-31T09:45:00Z" },
    },
    recoveryAfterShutdown: "PLANNED",
    recoveryNote: "Arrêt du réseau le 28/02/2027 à 14:59 UTC. Retirer HPP, ETH et USDC.e vers Ethereum en lançant le retrait au plus tard le 19/02 (jusqu'à 7 jours d'attente), puis le réclamer avant l'arrêt. HPP en staking : à sortir avant le 31/01 à 15:00 UTC, sinon l'équipe annonce le renvoyer sur Base mi-février. Après l'arrêt, l'équipe annonce envoyer les soldes HPP, CHIP, ETH et USDC.e restants à la même adresse sur Base sous un mois ; aucun autre actif n'est cité.",
    recoveryNoteEn: "Network shutdown on 2027-02-28 at 14:59 UTC. Withdraw HPP, ETH and USDC.e to Ethereum by starting the withdrawal no later than 02-19 (up to 7 days' wait), then claim it before the shutdown. Staked HPP: unstake before 01-31 at 15:00 UTC, otherwise the team says it will return it on Base in mid-February. After the shutdown, the team says it will send remaining HPP, CHIP, ETH and USDC.e balances to the same address on Base within one month; no other asset is mentioned.",
    lastVerifiedAt: "2026-12-31T09:45:00Z",
  },
  {
    chainKey: "boba",
    chainId: 288,
    name: "Boba Network",
    status: "WINDING_DOWN",
    // 2026-12-24 : fil officiel du 22/12/2026 lu en entier. « Now through Feb 21, 2027, unstake and withdraw assets », « On Feb 21, 2027,
    // it's planned that Boba L2 will stop producing new blocks », sans heure : debut de journee UTC retenu. Le fil ne dit rien de ce qui
    // resterait apres l'arret : UNKNOWN. BOBA sur Ethereum et BNB Chain non concerne.
    deadlines: [
      { kind: "UNSTAKE_LAST", at: "2027-02-21T00:00:00Z", sourceIds: ["boba-winddown"], assets: ["BOBA"], approximate: true },
      { kind: "WITHDRAW_LAST", at: "2027-02-21T00:00:00Z", sourceIds: ["boba-winddown"], approximate: true },
      { kind: "NETWORK_SHUTDOWN", at: "2027-02-21T00:00:00Z", sourceIds: ["boba-winddown"], approximate: true },
    ],
    sources: {
      "boba-winddown": { url: "https://x.com/bobanetwork/status/2135475377338204470", publisher: "@bobanetwork (compte officiel, 22/12/2026)", publisherEn: "@bobanetwork (official account, 2026-12-22)", official: true, retrievedAt: "2026-12-24T07:45:00Z" },
      "boba-bridge": { url: "https://hub.boba.network/bridge", publisher: "Boba Network (bridge officiel)", publisherEn: "Boba Network (official bridge)", official: true, retrievedAt: "2026-12-24T07:45:00Z" },
    },
    recoveryAfterShutdown: "UNKNOWN",
    recoveryNote: "Arrêt du réseau prévu le 21/02/2027. Les actifs et le BOBA mis en staking sont à ramener sur Ethereum avant, par le bridge officiel hub.boba.network/bridge. Un retrait dure au moins 7 jours et compte trois étapes, dont deux sur Ethereum : s'y prendre bien avant la date. Le BOBA détenu sur Ethereum ou BNB Chain n'est pas concerné. L'annonce ne dit pas ce que deviendraient les fonds restés après l'arrêt.",
    recoveryNoteEn: "Network shutdown planned for 2027-02-21. Assets and staked BOBA have to be moved back to Ethereum before then, through the official bridge hub.boba.network/bridge. A withdrawal takes at least 7 days and has three steps, two of them on Ethereum: start well ahead. BOBA held on Ethereum or BNB Chain is unaffected. The announcement does not say what would happen to funds left after the shutdown.",
    lastVerifiedAt: "2026-12-24T07:45:00Z",
  },
  {
    chainKey: "edu_chain",
    chainId: 41923,
    name: "EDU Chain",
    status: "RETIRED",
    // 2026-12-24 : article officiel du 02/10/2026 lu en entier. « bridge them to Arbitrum before 23 December 2026 », « If you don't bridge
    // before the deadline, you will lose access to those assets », sans heure : debut de journee UTC retenu, marque approximate. Fiche ajoutee apres la date :
    // aucune source d'EDU Chain n'etait suivie. Observation WCORE du 24/12 : rpc.educhain.xyz repond « RPC disabled ».
    deadlines: [
      { kind: "WITHDRAW_LAST", at: "2026-12-23T00:00:00Z", sourceIds: ["edu-sunset", "edu-x"], approximate: true },
    ],
    sources: {
      "edu-sunset": { url: "https://opencampus-xyz.medium.com/open-campus-expands-multichain-to-accelerate-on-chain-education-network-effects-while-edu-chain-9fca99dd3d9b", publisher: "Open Campus (article officiel du 02/10/2026)", publisherEn: "Open Campus (official article of 2026-10-02)", official: true, retrievedAt: "2026-12-24T08:45:00Z" },
      "edu-x": { url: "https://x.com/educhain_xyz/status/2105975593955144150", publisher: "EDU Chain (compte X officiel, 02/10/2026)", publisherEn: "EDU Chain (official X account, 2026-10-02)", official: true, retrievedAt: "2026-12-24T08:45:00Z" },
    },
    recoveryAfterShutdown: "NOT_AVAILABLE",
    recoveryNote: "Date limite passée : il fallait ramener EDU, USDC et USDT sur Arbitrum avant le 23/12/2026. D'après Open Campus, « If you don't bridge before the deadline, you will lose access to those assets ». Le nœud officiel est désactivé (relevé le 24/12/2026). L'EDU détenu sur BSC, Ethereum ou Arbitrum n'est pas concerné, et les diplômes sont migrés automatiquement. Un retrait lancé avant la date demandait encore une réclamation sur Arbitrum. Contact publié : help@opencampus.xyz.",
    recoveryNoteEn: "The deadline has passed: EDU, USDC and USDT had to be bridged to Arbitrum before 2026-12-23. According to Open Campus, “If you don't bridge before the deadline, you will lose access to those assets”. The official node is disabled (observed on 2026-12-24). EDU held on BSC, Ethereum or Arbitrum is unaffected, and credentials are migrated automatically. A withdrawal started before the deadline still needed a claim on Arbitrum. Published contact: help@opencampus.xyz.",
    lastVerifiedAt: "2026-12-24T08:45:00Z",
  },
];

// ---------------------------------------------------------------------------
// Exposition
// ---------------------------------------------------------------------------
export const EXPOSURE_STATES = ["POSITIVE", "ZERO_ATTESTED", "UNKNOWN", "NOT_COVERED"] as const;
export type ExposureState = (typeof EXPOSURE_STATES)[number];
export type PositionKind = "NATIVE" | "ERC20" | "STAKING" | "DEFI";

export interface ExposureInput {
  chainKey: string;
  kind: PositionKind;
  asset?: string;
  /** false = WCORE ne couvre pas ce type de position sur cette chaine. */
  covered: boolean;
  balance: number | null;
  /** Horodatage attesté de l'observation du solde (ms). */
  balanceObservedAt: number | null;
  /** Delai de deblocage (staking), en jours. */
  unbondingDays?: number;
}

/** Fraicheur maximale d'un solde pour en tirer une conclusion (6 h, contrat WalletCache). */
export const DEFAULT_BALANCE_MAX_AGE_MS = 6 * 3600 * 1000;

export function classifyExposure(input: ExposureInput, nowMs: number, maxAgeMs = DEFAULT_BALANCE_MAX_AGE_MS): ExposureState {
  if (!input.covered) return "NOT_COVERED";
  const b = input.balance;
  const ts = input.balanceObservedAt;
  if (b === null || !Number.isFinite(b) || ts === null || !Number.isFinite(ts) || ts <= 0 || ts > nowMs) return "UNKNOWN";
  if (b > 0) return "POSITIVE"; // un solde positif reste un fait, meme ancien
  if (b === 0 && nowMs - ts < maxAgeMs) return "ZERO_ATTESTED";
  return "UNKNOWN";
}

/** Agregat par chaine : jamais « sur » sans preuve de solde nul pour TOUTES les positions. */
export function aggregateExposure(states: readonly ExposureState[]): ExposureState {
  if (states.includes("POSITIVE")) return "POSITIVE";
  if (states.length === 0) return "NOT_COVERED";
  if (states.every((s) => s === "ZERO_ATTESTED")) return "ZERO_ATTESTED";
  if (states.every((s) => s === "NOT_COVERED")) return "NOT_COVERED";
  return "UNKNOWN";
}

// ---------------------------------------------------------------------------
// Echeance contraignante
// ---------------------------------------------------------------------------
export interface BindingDeadline {
  kind: DeadlineKind;
  /** Moment ou l'utilisateur doit avoir AGI (ms). */
  actionByMs: number;
  /** Moment ou l'echeance est passee (ms) : actionByMs, ou la fin du jour annonce (voir graceMs). */
  overAtMs: number;
  /** Deux sources officielles ou plus donnent des dates differentes pour ce type. */
  conflict: boolean;
  officialSourceUrls: string[];
  /** Au moins une source officielle soutient cette echeance. */
  verified: boolean;
  /** L'echeance retenue n'est annoncee qu'a un jour approximatif, sans heure (DeadlineFact.approximate). */
  approximate: boolean;
  /** Une date conseillee (DeadlineFact.advisory) qui concernait ces positions est passee. */
  adviceMissed?: true;
}

const DAY_MS = 86400000;

/** Sorties dont la fermeture bloque les fonds. */
const EXIT_KINDS: DeadlineKind[] = ["BRIDGE_WITHDRAW_LAST", "WITHDRAW_LAST", "NETWORK_SHUTDOWN"];

/**
 * Sortie, arret ou fin de reclamation annonces au jour, sans heure : rien n'est dit ferme avant la fin de ce jour.
 * Un deblocage ou une position a fermer « avant le » jour dit, et une date conseillee, passent des son debut.
 */
const graceMs = (f: DeadlineFact): number => (f.approximate && !f.advisory && (f.kind === "CLAIM_END" || EXIT_KINDS.includes(f.kind)) ? DAY_MS : 0);

/** Une date sans heure s'efface quand une autre source donne l'heure du meme evenement, le meme jour et pour les memes actifs. */
function preferPublishedHours(facts: readonly DeadlineFact[]): DeadlineFact[] {
  return facts.filter((f) => !f.approximate || !facts.some((o) => {
    const later = Date.parse(o.at) - Date.parse(f.at);
    return o.kind === f.kind && !o.approximate && !o.advisory === !f.advisory && later >= 0 && later < DAY_MS
      && (!o.assets?.length || o.assets.join() === f.assets?.join());
  }));
}

function factOfficialUrls(rec: ChainLifecycleRecord, f: DeadlineFact): string[] {
  return f.sourceIds.map((id) => rec.sources[id]).filter((s): s is SourceRef => !!s && s.official).map((s) => s.url);
}

/**
 * Premiere echeance financiere reellement contraignante, compte tenu des
 * positions : un staking avec deblocage de N jours doit etre engage N jours
 * avant la derniere date de retrait/bridge si aucune date d'unstake n'est publiee.
 * Retourne null si aucune echeance n'existe ; les echeances passees sont incluses
 * (actionByMs <= now) pour qualifier une immobilisation.
 */
export function bindingDeadline(rec: ChainLifecycleRecord, exposures: readonly ExposureInput[], nowMs: number): BindingDeadline | null {
  if (!rec.deadlines.length) return null;
  const byKind = new Map<DeadlineKind, DeadlineFact[]>();
  const held = exposures.filter((e) => e.covered === false || e.balance === null || (e.balance ?? 0) > 0);
  for (const f of preferPublishedHours(rec.deadlines)) {
    const t = Date.parse(f.at);
    if (!Number.isFinite(t)) continue;
    // Une echeance limitee a certains actifs ne contraint que si une position les concerne
    // (une position d'actif inconnu ou non couverte est consideree comme concernee).
    if (f.assets && f.assets.length && exposures.length && !held.some((e) => !e.asset || f.assets!.includes(e.asset))) continue;
    byKind.set(f.kind, [...(byKind.get(f.kind) || []), f]);
  }
  const candidates: BindingDeadline[] = [];
  const staking = exposures.filter((e) => e.kind === "STAKING" && e.covered && (e.balance === null || e.balance > 0));
  const maxUnbondDays = staking.reduce((m, e) => Math.max(m, e.unbondingDays || 0), 0);
  for (const [kind, facts] of byKind) {
    const times = facts.map((f) => Date.parse(f.at));
    const earliest = Math.min(...times);
    const officialFacts = facts.filter((f) => factOfficialUrls(rec, f).length > 0);
    const officialTimes = new Set(officialFacts.map((f) => Date.parse(f.at)));
    let actionBy = earliest;
    if (kind === "UNSTAKE_LAST" && staking.length === 0 && !facts.some((f) => f.liquidStaking)) continue; // sans staking, non contraignant
    if ((kind === "WITHDRAW_LAST" || kind === "BRIDGE_WITHDRAW_LAST") && maxUnbondDays > 0 && !byKind.has("UNSTAKE_LAST")) {
      actionBy = earliest - maxUnbondDays * DAY_MS;
    }
    candidates.push({
      kind,
      actionByMs: actionBy,
      // Date calculee (deblocage a lancer N jours avant) : aucune journee de plus.
      overAtMs: actionBy === earliest ? earliest + Math.min(...facts.filter((f) => Date.parse(f.at) === earliest).map(graceMs)) : actionBy,
      conflict: officialTimes.size > 1,
      officialSourceUrls: Array.from(new Set(facts.flatMap((f) => factOfficialUrls(rec, f)))),
      verified: officialFacts.length > 0,
      approximate: facts.some((f) => f.approximate === true && Date.parse(f.at) === earliest),
    });
  }
  if (!candidates.length) return null;
  // Une sortie deja fermee (retrait, bridge ou arret passe) prime sur toute echeance future :
  // les fonds sont alors deja bloques, meme si le reseau tourne encore.
  const closedExits = candidates.filter((c) => c.overAtMs <= nowMs && EXIT_KINDS.includes(c.kind) && !byKind.get(c.kind)!.every((f) => f.otherExits || f.advisory)).sort((a, b) => b.actionByMs - a.actionByMs);
  if (closedExits.length) return closedExits[0] ?? null;
  const future = candidates.filter((c) => c.overAtMs > nowMs).sort((a, b) => a.actionByMs - b.actionByMs);
  const adviceMissed = candidates.some((c) => c.overAtMs <= nowMs && byKind.get(c.kind)!.some((f) => f.advisory));
  if (future[0]) return adviceMissed ? { ...future[0], adviceMissed } : future[0];
  return candidates.sort((a, b) => b.actionByMs - a.actionByMs)[0] ?? null;
}

// ---------------------------------------------------------------------------
// Alertes
// ---------------------------------------------------------------------------
export type AlertSeverity = "P0" | "P1" | "P2";
export type AlertCode =
  | "ACTION_REQUIRED_BEFORE_DEADLINE"
  | "FUNDS_STRANDED_AFTER_SHUTDOWN"
  | "EXPOSURE_UNKNOWN_AFTER_SHUTDOWN"
  | "RECOVERY_WINDOW_OPEN"
  | "RECOVERY_PLANNED"
  | "RETIRED_NO_EXPOSURE"
  | "UNVERIFIED_ANNOUNCEMENT"
  | "SENTINEL_STALE";

export interface SentinelAlert {
  id: string;
  chainKey: string;
  chainId: SentinelChainId;
  code: AlertCode;
  severity: AlertSeverity;
  actionByMs: number | null;
  countdownMs: number | null;
  deadlineKind: DeadlineKind | null;
  /** true : actionByMs vient d'une echeance annoncee sans heure ; l'interface n'affiche que le jour. */
  deadlineApproximate?: boolean;
  conflict: boolean;
  officialSourceUrls: string[];
  exposure: ExposureState;
  /** Detail prive (jamais publie) : etat par position, sans montant. */
  privateDetail?: { positions: { kind: PositionKind; asset?: string; state: ExposureState }[] };
}

function alertId(chainKey: string, code: AlertCode, actionByMs: number | null): string {
  return `${chainKey}|${code}|${actionByMs === null ? "-" : new Date(actionByMs).toISOString()}`;
}

export function evaluateChain(rec: ChainLifecycleRecord, exposures: readonly ExposureInput[], nowMs: number): SentinelAlert | null {
  // Une panne RPC ou un statut inconnu ne declenchent rien : seules les sources officielles comptent.
  if (rec.status === "ACTIVE" || rec.status === "UNKNOWN") return null;
  const states = exposures.map((e) => classifyExposure(e, nowMs));
  const exposure = aggregateExposure(states);
  const bd = bindingDeadline(rec, exposures, nowMs);
  const base = {
    chainKey: rec.chainKey,
    chainId: rec.chainId,
    deadlineKind: bd ? bd.kind : null,
    deadlineApproximate: bd ? bd.approximate : false,
    conflict: bd ? bd.conflict : false,
    // Sans echeance (reseau suspendu, par exemple), les sources officielles de la fiche restent citees.
    officialSourceUrls: bd ? bd.officialSourceUrls : Object.values(rec.sources).filter((s) => s.official).map((s) => s.url),
    exposure,
    privateDetail: { positions: exposures.map((e, i) => ({ kind: e.kind, asset: e.asset, state: states[i] ?? ("UNKNOWN" as ExposureState) })) },
  };
  const mk = (code: AlertCode, severity: AlertSeverity): SentinelAlert => {
    const actionByMs = bd ? bd.actionByMs : null;
    return { ...base, id: alertId(rec.chainKey, code, actionByMs), code, severity, actionByMs, countdownMs: actionByMs === null ? null : actionByMs - nowMs };
  };
  if (bd && !bd.verified) return mk("UNVERIFIED_ANNOUNCEMENT", exposure === "ZERO_ATTESTED" ? "P2" : "P1");
  // Fermeture annoncee sans date (mode limite, par exemple) : la sortie reste ouverte, ce n'est pas une echeance passee.
  if (!bd && rec.status === "WINDING_DOWN" && rec.deadlines.length === 0) {
    return exposure === "ZERO_ATTESTED" ? mk("RETIRED_NO_EXPOSURE", "P2") : mk("ACTION_REQUIRED_BEFORE_DEADLINE", "P1");
  }
  const passed = !bd || bd.overAtMs <= nowMs;
  if (passed) {
    // Reclamations closes a la date publiee : une fiche pas encore relue ne les dit plus ouvertes ni annoncees.
    const claims = preferPublishedHours(rec.deadlines).filter((f) => f.kind === "CLAIM_END");
    const claimEnds = claims.map((f) => Date.parse(f.at) + graceMs(f)).filter(Number.isFinite);
    const claimOver = claimEnds.length > 0 && claimEnds.every((t) => t <= nowMs);
    if (rec.recoveryAfterShutdown === "AVAILABLE" && !claimOver && exposure !== "ZERO_ATTESTED") {
      // L echeance utile devient la fin de la fenetre de reclamation, si elle est publiee.
      const claim = claims.map((f) => ({ f, t: Date.parse(f.at) }))
        .filter((x) => Number.isFinite(x.t) && x.t + graceMs(x.f) > nowMs).sort((a, b) => a.t - b.t)[0];
      const a = mk("RECOVERY_WINDOW_OPEN", "P0");
      if (claim) {
        const urls = factOfficialUrls(rec, claim.f);
        return { ...a, id: alertId(rec.chainKey, "RECOVERY_WINDOW_OPEN", claim.t), actionByMs: claim.t, countdownMs: claim.t - nowMs, deadlineKind: "CLAIM_END", deadlineApproximate: claim.f.approximate === true, officialSourceUrls: urls.length ? urls : a.officialSourceUrls };
      }
      return a;
    }
    if (rec.recoveryAfterShutdown === "PLANNED" && !claimOver && exposure !== "ZERO_ATTESTED") return mk("RECOVERY_PLANNED", exposure === "POSITIVE" ? "P0" : "P1");
    if (exposure === "POSITIVE") return mk("FUNDS_STRANDED_AFTER_SHUTDOWN", "P0");
    if (exposure === "UNKNOWN" || exposure === "NOT_COVERED") return mk("EXPOSURE_UNKNOWN_AFTER_SHUTDOWN", "P1");
    return mk("RETIRED_NO_EXPOSURE", "P2");
  }
  if (exposure === "ZERO_ATTESTED") return mk("RETIRED_NO_EXPOSURE", "P2");
  const left = bd!.actionByMs - nowMs;
  return mk("ACTION_REQUIRED_BEFORE_DEADLINE", bd!.adviceMissed || left <= 7 * DAY_MS ? "P0" : left <= 30 * DAY_MS ? "P1" : "P2");
}

// ---------------------------------------------------------------------------
// Deduplication, notifications, sante de la surveillance
// ---------------------------------------------------------------------------
export interface AlertDiff { added: SentinelAlert[]; unchanged: SentinelAlert[]; resolved: string[]; deadlineChanged: SentinelAlert[] }

export function diffAlerts(previous: readonly SentinelAlert[], current: readonly SentinelAlert[]): AlertDiff {
  const prevById = new Map(previous.map((a) => [a.id, a]));
  const prevByChainCode = new Map(previous.map((a) => [`${a.chainKey}|${a.code}`, a]));
  const added: SentinelAlert[] = [], unchanged: SentinelAlert[] = [], deadlineChanged: SentinelAlert[] = [];
  for (const a of current) {
    if (prevById.has(a.id)) { unchanged.push(a); continue; }
    if (prevByChainCode.has(`${a.chainKey}|${a.code}`)) deadlineChanged.push(a);
    else added.push(a);
  }
  const currentIds = new Set(current.map((a) => a.id));
  const changedKeys = new Set(deadlineChanged.map((a) => `${a.chainKey}|${a.code}`));
  const resolved = previous.filter((a) => !currentIds.has(a.id) && !changedKeys.has(`${a.chainKey}|${a.code}`)).map((a) => a.id);
  return { added, unchanged, resolved, deadlineChanged };
}

/** Alertes a pousser : P0/P1 non acquittees, y compris deja vues mais jamais acquittees. */
export function pendingNotifications(alerts: readonly SentinelAlert[], acknowledgedIds: ReadonlySet<string>): SentinelAlert[] {
  return alerts.filter((a) => (a.severity === "P0" || a.severity === "P1") && !acknowledgedIds.has(a.id))
    .sort((a, b) => (a.severity === b.severity ? (a.actionByMs ?? 0) - (b.actionByMs ?? 0) : a.severity === "P0" ? -1 : 1));
}

export function monitorHealthAlert(lastSuccessAtMs: number | null, nowMs: number, intervalMs: number): SentinelAlert | null {
  const stale = lastSuccessAtMs === null || nowMs - lastSuccessAtMs > 2 * intervalMs;
  if (!stale) return null;
  return {
    id: alertId("sentinel", "SENTINEL_STALE", null), chainKey: "sentinel", chainId: 0, code: "SENTINEL_STALE",
    severity: lastSuccessAtMs === null ? "P0" : "P1", actionByMs: null, countdownMs: null, deadlineKind: null,
    conflict: false, officialSourceUrls: [], exposure: "UNKNOWN",
  };
}

/** Projection publique : aucune donnee de portefeuille. */
export type PublicSentinelAlert = Omit<SentinelAlert, "exposure" | "privateDetail" | "id"> & { exposure: "AUTH_REQUIRED" };
export function toPublicAlert(a: SentinelAlert): PublicSentinelAlert {
  const { privateDetail: _p, exposure: _e, id: _i, ...rest } = a;
  return { ...rest, exposure: "AUTH_REQUIRED" };
}

/** Couverture des sources officielles sur un ensemble de chaines actives. */
export function officialSourceCoverage(activeChainKeys: readonly string[], registry: readonly ChainLifecycleRecord[] = VERIFIED_LIFECYCLE_REGISTRY): { monitored: number; withOfficialSource: number; ratio: number } {
  const keys = new Set(activeChainKeys.map((k) => k.toLowerCase()));
  // Une chaine n est couverte que si au moins une ECHEANCE est soutenue par une source officielle.
  const withSrc = registry.filter((r) => keys.has(r.chainKey) && r.deadlines.some((f) => factOfficialUrls(r, f).length > 0)).length;
  return { monitored: keys.size, withOfficialSource: withSrc, ratio: keys.size ? withSrc / keys.size : 0 };
}

// ---------------------------------------------------------------------------
// Adaptateur scans WCORE -> expositions (croisement financier)
// ---------------------------------------------------------------------------


export function normalizeChainKey(k: string): string {
  return String(k || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
}

/**
 * Construit les expositions d un utilisateur a partir de ses scans. Un scan
 * degrade ou en erreur ne peut jamais attester un solde nul ; les positions de
 * staking et DeFi ne sont pas couvertes par les scans actuels (NOT_COVERED).
 */
export function exposuresFromScans(scans: readonly _ScanResultForAdapter[], chainKeys: readonly string[]): ExposureInput[] {
  const wanted = new Set(chainKeys.map(normalizeChainKey));
  const out: ExposureInput[] = [];
  for (const scan of scans) {
    for (const chain of scan.chains || []) {
      const key = normalizeChainKey(chain.chainKey);
      if (!wanted.has(key)) continue;
      const observed = Date.parse(chain.cachedAt || scan.generatedAt);
      const ts = Number.isFinite(observed) ? observed : null;
      const unreliable = chain.degraded || (chain.errors && chain.errors.length > 0);
      const bal = (b: number) => (unreliable && b === 0 ? null : b);
      if (chain.native) out.push({ chainKey: key, kind: "NATIVE", asset: chain.native.symbol, covered: true, balance: bal(chain.native.balance), balanceObservedAt: ts });
      else out.push({ chainKey: key, kind: "NATIVE", covered: true, balance: null, balanceObservedAt: ts });
      for (const t of chain.tokens || []) out.push({ chainKey: key, kind: "ERC20", asset: t.symbol, covered: true, balance: bal(t.balance), balanceObservedAt: ts });
      out.push({ chainKey: key, kind: "STAKING", covered: false, balance: null, balanceObservedAt: null });
    }
  }
  return out;
}
