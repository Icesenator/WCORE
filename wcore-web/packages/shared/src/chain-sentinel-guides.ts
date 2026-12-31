// Chain Sentinel — guides « Comment recuperer mes fonds », par chaine.
//
// Contenu d'affichage seulement : aucun fait d'alerte (echeance, statut, exposition) n'en depend.
// Chaque guide porte ses propres sources officielles, relues a la main (retrievedAt) : le collecteur
// ne les surveille pas, et le registre sauvegarde en production n'a pas a etre modifie.
// Un guide n'est joint a une fiche que si la fiche annonce toujours le meme etat de recuperation
// que celui sous lequel le guide a ete ecrit (appliesWhen) : une fiche corrigee depuis par
// l'administration ne recoit jamais un guide perime.
// Regles de redaction : chaque affirmation cite au moins une source du guide ; conditionnel tant
// que la procedure n'est pas ouverte ou n'est connue que par annonce ; jamais de garantie.

import type { ChainLifecycleRecord, SourceRef } from "./chain-sentinel";

/** Une affirmation du guide, en francais et en anglais, rattachee a des sources du guide. */
export interface RecoveryGuideItem { fr: string; en: string; sourceIds: string[] }

/** Lien officiel a utiliser (portail, bridge, page d'aide), rattache a une source du guide. */
export interface RecoveryGuideLink { sourceId: string; labelFr: string; labelEn: string }

export interface RecoveryGuide {
  /** Etat de recuperation de la fiche sous lequel ce guide a ete ecrit. */
  appliesWhen: ChainLifecycleRecord["recoveryAfterShutdown"];
  links: RecoveryGuideLink[];
  /** Etapes ordonnees. */
  steps: RecoveryGuideItem[];
  /** Actifs concernes, seuils, cas particuliers. */
  eligibility?: RecoveryGuideItem[];
  /** Date d'ouverture annoncee de la procedure (ISO 8601 UTC) ; absente = deja ouverte ou rien d'annonce. */
  opensAt?: { at: string; approximate?: boolean; /** Libelle publie quand seul le mois est annonce. */ labelFr?: string; labelEn?: string; sourceIds: string[] };
  feesAndRisks?: RecoveryGuideItem[];
  sources: Record<string, SourceRef>;
  verifiedAt: string;
}

const READ_20261125 = "2026-11-25T05:50:00Z";
const READ_20261220 = "2026-12-20T13:45:00Z"; // Abstract : hub relu en mode limite
const READ_20261223 = "2026-12-23T03:50:00Z"; // BOB et Stride
const READ_GRAVITY = "2026-12-23T05:45:00Z"; // portail de reclamation ouvert
const READ_ECLIPSE = "2026-12-23T07:47:53Z"; // avis de fermeture
const READ_2027 = "2026-12-23T09:11:00Z"; // Constellation, Acala et Karura : fermetures de janvier et fevrier 2027
const READ_20261224 = "2026-12-24T07:45:00Z"; // Scroll et Boba
const READ_20261231 = "2026-12-31T09:45:00Z"; // HPP
const READ_ZILLIQA = "2026-12-23T06:45:00Z"; // reseau gele, reclamation pas encore ouverte

export const RECOVERY_GUIDES: Readonly<Record<string, RecoveryGuide>> = {
  // Sophon : guide de retrait retire le 08/12/2026, l'arret du reseau est effectif (fiche RETIRED, RPC et explorateur sans DNS) :
  // ses etapes (Jumper, route canonique) ne sont plus executables. La note de recuperation de la fiche reste affichee.

  abstract: {
    appliesWhen: "NOT_AVAILABLE",
    links: [
      { sourceId: "hub", labelFr: "Migration Hub (migrate.abs.xyz)", labelEn: "Migration Hub (migrate.abs.xyz)" },
      { sourceId: "bridge", labelFr: "Bridge natif Abstract", labelEn: "Abstract native bridge" },
    ],
    steps: [
      { fr: "Connecter au Migration Hub le portefeuille qui détient les fonds sur Abstract.", en: "Connect the wallet holding the funds on Abstract to the Migration Hub.", sourceIds: ["hub"] },
      { fr: "Sortir l'ETH par le bridge natif (native-bridge.abs.xyz), l'USDC et le PENGU par Stargate (stargate.finance), comme l'indique le hub en mode limité ; pour les autres actifs, suivre les instructions de chaque projet listées sur le hub.", en: "Move ETH out through the native bridge (native-bridge.abs.xyz), and USDC and PENGU through Stargate (stargate.finance), as the hub states in limited mode; for other assets, follow each project's instructions listed on the hub.", sourceIds: ["hub"] },
      { fr: "Le faire sans attendre : la chaîne est en mode limité et ne restera opérationnelle que pour une durée limitée.", en: "Do it without waiting: the chain is in limited operational mode and will only stay operational for a limited time.", sourceIds: ["hub"] },
    ],
    feesAndRisks: [
      { fr: "Depuis le 15 décembre 2026, le hub indique un mode limité : l'ETH passe par le bridge natif, l'USDC et le PENGU par Stargate. La date de l'arrêt final n'est pas encore annoncée.", en: "Since 15 December 2026 the hub shows limited operational mode: ETH goes through the native bridge, USDC and PENGU through Stargate. The final shutdown date is not yet announced.", sourceIds: ["hub"] },
      { fr: "Le hub n'indique ni frais ni montant minimum. Pour un actif autre que l'ETH, l'USDC ou le PENGU, ouvrir sa rubrique « All Project Specific Instructions » (un seul projet listé le 20/12 : MYRIAD) ; un actif sans instruction relève de son projet.", en: "The hub states no fees or minimum amount. For an asset other than ETH, USDC or PENGU, open its “All Project Specific Instructions” section (one project listed on 20 Dec: MYRIAD); an asset without instructions is up to its own project.", sourceIds: ["hub"] },
    ],
    sources: {
      hub: { url: "https://migrate.abs.xyz/", publisher: "Abstract (Migration Hub officiel)", publisherEn: "Abstract (official Migration Hub)", official: true, retrievedAt: READ_20261220 },
      bridge: { url: "https://native-bridge.abs.xyz/", publisher: "Abstract (bridge natif, lié depuis le hub)", publisherEn: "Abstract (native bridge, linked from the hub)", official: true, retrievedAt: READ_20261220 },
    },
    verifiedAt: READ_20261220,
  },

  neon: {
    appliesWhen: "UNKNOWN",
    links: [
      { sourceId: "neonpass", labelFr: "NeonPass (retrait vers Solana)", labelEn: "NeonPass (withdrawal to Solana)" },
      { sourceId: "withdraw-doc", labelFr: "Instructions officielles de retrait", labelEn: "Official withdrawal instructions" },
      { sourceId: "site", labelFr: "Annonce de fin de Neon EVM", labelEn: "Neon EVM wind-down notice" },
    ],
    steps: [
      { fr: "Préparer dans le même navigateur un portefeuille compatible Neon EVM (MetaMask, Rabby…) et un portefeuille Solana (Phantom, Solflare…).", en: "Set up a Neon EVM-compatible wallet (MetaMask, Rabby…) and a Solana wallet (Phantom, Solflare…) in the same browser.", sourceIds: ["withdraw-doc"] },
      { fr: "Sur NeonPass, connecter les deux portefeuilles et choisir le sens Neon → Solana, seul sens prévu par la documentation (dépôts fermés). WCORE n'a pas vérifié qu'un retrait aboutit encore après le 31 décembre 2026.", en: "On NeonPass, connect both wallets and choose Neon → Solana, the only direction the docs provide for (deposits are closed). WCORE has not verified that a withdrawal still goes through after 31 December 2026.", sourceIds: ["withdraw-doc"] },
      { fr: "Choisir le jeton et le montant, vérifier les frais affichés, puis signer dans les deux portefeuilles.", en: "Choose the token and amount, check the displayed fees, then sign in both wallets.", sourceIds: ["withdraw-doc"] },
    ],
    eligibility: [
      { fr: "Le jeton NEON (SPL sur Solana) n'est pas supprimé par l'arrêt, mais Neon ne garantit ni son utilité ni sa liquidité.", en: "The NEON token (SPL on Solana) is not removed by the wind-down, but Neon gives no assurance about its utility or liquidity.", sourceIds: ["site"] },
    ],
    feesAndRisks: [
      { fr: "Gaz payé en NEON ou dans le jeton retiré ; il faut du SOL sur le portefeuille Solana pour le premier retrait, plus cher car il crée le compte lié.", en: "Gas is paid in NEON or in the withdrawn token; the Solana wallet needs SOL for the first withdrawal, which costs more because it creates the linked account.", sourceIds: ["withdraw-doc"] },
      { fr: "Neon conseillait de terminer les retraits avant le 31 décembre 2026. Aucune date d'arrêt du réseau n'est publiée : il peut s'arrêter sans préavis.", en: "Neon advised completing withdrawals before 31 December 2026. No network shutdown date is published: it may stop without notice.", sourceIds: ["site"] },
      { fr: "Neon ne demande jamais la clé privée ni la phrase secrète : vérifier que l'on est bien sur neonevm.org.", en: "Neon never asks for a private key or seed phrase: check that you are on neonevm.org.", sourceIds: ["site"] },
    ],
    sources: {
      site: { url: "https://neonevm.org/", publisher: "Neon EVM (site officiel)", publisherEn: "Neon EVM (official site)", official: true, retrievedAt: READ_20261125 },
      "withdraw-doc": { url: "https://docs.neonevm.org/docs/token_transferring/neonpass_withdrawal/", publisher: "Neon Docs (officiel)", publisherEn: "Neon Docs (official)", official: true, retrievedAt: READ_20261125 },
      neonpass: { url: "https://neonpass.live/", publisher: "NeonPass (lié depuis la documentation officielle)", publisherEn: "NeonPass (linked from the official docs)", official: true, retrievedAt: READ_20261125 },
    },
    verifiedAt: READ_20261125,
  },

  cronos_zkevm: {
    appliesWhen: "NOT_AVAILABLE",
    links: [
      { sourceId: "bridge", labelFr: "Bridge officiel Cronos zkEVM", labelEn: "Official Cronos zkEVM bridge" },
      { sourceId: "blog", labelFr: "Annonce officielle de l'arrêt", labelEn: "Official shutdown announcement" },
    ],
    steps: [
      { fr: "Garder assez de zkCRO dans le portefeuille pour payer le gaz du retrait.", en: "Keep enough zkCRO in the wallet to pay the withdrawal gas.", sourceIds: ["blog"] },
      { fr: "Retirer les actifs pontés par le bridge officiel (zkevm.cronos.org/bridge), le plus tôt possible.", en: "Withdraw bridged assets through the official bridge (zkevm.cronos.org/bridge) as early as possible.", sourceIds: ["blog"] },
      { fr: "Pour une position dans une application (prêt, pool…), suivre l'annonce de cette application : chacune doit publier sa propre marche à suivre.", en: "For a position inside an app (lending, pool…), follow that app's announcement: each one is expected to publish its own instructions.", sourceIds: ["blog"] },
    ],
    feesAndRisks: [
      { fr: "Le bridge resterait ouvert environ 12 mois, « subject to change ».", en: "The bridge would remain open for about 12 months, “subject to change”.", sourceIds: ["blog"] },
      { fr: "Après l'arrêt du 3 juin 2027 à 03:00 UTC, les actifs restés sur la chaîne « will not be recoverable ».", en: "After the shutdown on 3 June 2027 at 03:00 UTC, assets left on the chain “will not be recoverable”.", sourceIds: ["blog"] },
    ],
    sources: {
      blog: { url: "https://blog.cronos.com/p/sunsetting-the-cronos-zkevm-alpha", publisher: "Cronos Labs (blog officiel)", publisherEn: "Cronos Labs (official blog)", official: true, retrievedAt: READ_20261125 },
      bridge: { url: "https://zkevm.cronos.org/bridge/", publisher: "Cronos zkEVM (bridge officiel, lié depuis le blog)", publisherEn: "Cronos zkEVM (official bridge, linked from the blog)", official: true, retrievedAt: READ_20261125 },
    },
    verifiedAt: READ_20261125,
  },

  lisk: {
    appliesWhen: "PLANNED",
    links: [
      { sourceId: "blog", labelFr: "Annonce officielle de la fermeture (FAQ)", labelEn: "Official closure announcement (FAQ)" },
    ],
    opensAt: { at: "2027-01-01T00:00:00Z", approximate: true, labelFr: "janvier 2027", labelEn: "January 2027", sourceIds: ["blog"] },
    steps: [
      { fr: "Le portail et le bridge Lisk sont fermés depuis le 2 novembre 2026 : aucun retrait n'est possible par eux.", en: "The Lisk Portal and Bridge have been closed since 2 November 2026: no withdrawal is possible through them.", sourceIds: ["blog"] },
      { fr: "Lisk prévoit un processus de réclamation manuel en janvier 2027 ; les détails seraient publiés à ce moment-là.", en: "Lisk plans a manual claims process in January 2027; details would be shared then.", sourceIds: ["blog"] },
      { fr: "D'ici là, surveiller le blog officiel : aucun formulaire n'est ouvert à ce jour.", en: "Until then, watch the official blog: no form is open yet.", sourceIds: ["blog"] },
    ],
    feesAndRisks: [
      { fr: "Aucune garantie : ni les actifs concernés ni les conditions de la réclamation ne sont publiés.", en: "No guarantee: neither the eligible assets nor the claim conditions are published.", sourceIds: ["blog"] },
      { fr: "Les quelque 5,2 millions de LSK restés dans le contrat de récompenses de staking seraient brûlés après l'arrêt, y compris les récompenses gagnées mais jamais réclamées.", en: "The ~5.2 million LSK left in the staking rewards contract would be burned after the shutdown, including rewards earned but never claimed.", sourceIds: ["blog"] },
    ],
    sources: {
      blog: { url: "https://lisk.com/blog/posts/lisk-chain-has-closed", publisher: "Lisk (blog officiel)", publisherEn: "Lisk (official blog)", official: true, retrievedAt: READ_20261125 },
    },
    verifiedAt: READ_20261125,
  },

  zilliqa_evm: {
    appliesWhen: "PLANNED",
    links: [
      { sourceId: "migration", labelFr: "Page officielle de la migration (zilliqa.com)", labelEn: "Official migration page (zilliqa.com)" },
    ],
    opensAt: { at: "2027-01-04T00:00:00Z", approximate: true, sourceIds: ["migration"] },
    steps: [
      { fr: "D'ici là, rien à faire : le portail de réclamation n'est pas ouvert, et la page demande d'ignorer tout lien ou message qui propose déjà de réclamer.", en: "Until then, nothing to do: the claim portal is not open, and the page asks to ignore any link or message already offering a claim.", sourceIds: ["migration"] },
      { fr: "À l'ouverture, avec un portefeuille EVM (MetaMask, Rabby, Ledger) : se connecter au portail indiqué par la page officielle et signer la réclamation. Les ZIL n'arriveraient pas d'eux-mêmes.", en: "Once open, with an EVM wallet (MetaMask, Rabby, Ledger): connect to the portal given on the official page and sign the claim. The ZIL would not arrive by themselves.", sourceIds: ["migration"] },
      { fr: "Avec un ancien portefeuille Zilliqa (Zillet, Bearby, Ledger) : prouver la propriété avec la nouvelle version de l'application ZKP officielle, sur son propre appareil ; elle doit paraître à l'ouverture.", en: "With a legacy Zilliqa wallet (Zillet, Bearby, Ledger): prove ownership with the new version of the official ZKP app, on your own device; it is due when claims open.", sourceIds: ["migration"] },
    ],
    eligibility: [
      { fr: "Repris un pour un : ZIL d'un portefeuille ordinaire, ZIL en staking et retraits en attente. Pour des ZIL sur une plateforme d'échange, c'est elle qui réclame.", en: "Recorded one to one: ZIL in a regular wallet, staked ZIL and pending withdrawals. For ZIL on an exchange, the exchange claims.", sourceIds: ["migration"] },
      { fr: "Non repris : les ZIL laissés dans un contrat (Safe, PlunderSwap, WZIL). La récupération se ferait au cas par cas, à demander par les canaux officiels après l'ouverture.", en: "Not recorded: ZIL left in a contract (Safe, PlunderSwap, WZIL). It could only be recovered case by case, on request through the official channels after claims open.", sourceIds: ["migration"] },
    ],
    feesAndRisks: [
      { fr: "À partir de 1 000 ZIL, le portail paierait les frais Ethereum pendant une première période ; en dessous, ou après, il faudrait un peu d'ETH.", en: "From 1,000 ZIL, the portal would pay the Ethereum fees for an initial period; below that, or later, a little ETH would be needed.", sourceIds: ["migration"] },
      { fr: "Aucune date limite n'est annoncée ; l'ouverture peut bouger de quelques jours.", en: "No deadline is announced; the opening may move by a few days.", sourceIds: ["migration"] },
      { fr: "Ne rien envoyer au contrat de réclamation, et ne saisir sa phrase secrète que dans l'application ZKP officielle, jamais sur un site (consignes de la page).", en: "Send nothing to the claim contract, and only type the seed phrase into the official ZKP app, never on a website (the page's own instructions).", sourceIds: ["migration"] },
    ],
    sources: {
      migration: { url: "https://www.zilliqa.com/migration.html", publisher: "Zilliqa (page officielle de migration)", publisherEn: "Zilliqa (official migration page)", official: true, retrievedAt: READ_ZILLIQA },
    },
    verifiedAt: READ_ZILLIQA,
  },

  blast: {
    appliesWhen: "AVAILABLE",
    links: [
      { sourceId: "recovery", labelFr: "Site de récupération Blast (blast.io)", labelEn: "Blast recovery site (blast.io)" },
      { sourceId: "x-recovery", labelFr: "Annonce officielle (X, 04/11/2026)", labelEn: "Official announcement (X, 2026-11-04)" },
    ],
    steps: [
      { fr: "Sur blast.io (réseau Ethereum), vérifier l'adresse qui détenait des fonds sur Blast, ou un portefeuille autorisé à réclamer pour elle (par exemple le propriétaire d'un Safe).", en: "On blast.io (Ethereum network), check the address that held funds on Blast, or a wallet approved to claim for it (for example a Safe owner).", sourceIds: ["recovery"] },
      { fr: "Connecter le portefeuille et réclamer : les fonds seraient retirés directement des contrats de récupération sur Ethereum.", en: "Connect the wallet and claim: funds would be withdrawn directly from the recovery contracts on Ethereum.", sourceIds: ["recovery"] },
      { fr: "Blast Mobile : importer sa phrase secrète dans un portefeuille comme MetaMask ou Rabby, puis connecter ce portefeuille ; son adresse diffère de celle de Blast Mobile, ce que le site dit normal.", en: "Blast Mobile: import its seed phrase into a wallet such as MetaMask or Rabby, then connect that wallet; its address differs from the Blast Mobile one, which the site says is normal.", sourceIds: ["recovery"] },
    ],
    eligibility: [
      { fr: "ETH, WETH ou USDB détenus sur Blast, y compris dans Blast Mobile ; un retrait vers Ethereum jamais finalisé serait inclus automatiquement.", en: "ETH, WETH or USDB held on Blast, including in Blast Mobile; a withdrawal to Ethereum that never finished would be included automatically.", sourceIds: ["recovery", "x-recovery"] },
    ],
    feesAndRisks: [
      { fr: "Ne saisir la phrase secrète que dans l'application du portefeuille, jamais sur un site web (consigne du site).", en: "Only type the seed phrase into the wallet app, never into a website (the site's own instruction).", sourceIds: ["recovery"] },
      { fr: "Le site serait actif 12 mois, avec un support final le 4 novembre 2027.", en: "The site would stay live for 12 months, with final support on 4 November 2027.", sourceIds: ["x-recovery"] },
    ],
    sources: {
      recovery: { url: "https://blast.io/", publisher: "Blast (site officiel de récupération)", publisherEn: "Blast (official recovery site)", official: true, retrievedAt: READ_20261125 },
      "x-recovery": { url: "https://x.com/blast/status/2117993462356197406", publisher: "Blast (compte X officiel)", publisherEn: "Blast (official X account)", official: true, retrievedAt: READ_20261125 },
    },
    verifiedAt: READ_20261125,
  },

  gravity: {
    appliesWhen: "AVAILABLE",
    links: [
      { sourceId: "portal", labelFr: "Portail officiel de réclamation (app.galxe.com/sunset)", labelEn: "Official claim portal (app.galxe.com/sunset)" },
      { sourceId: "claim", labelFr: "Aide officielle Galxe : réclamer ses actifs", labelEn: "Official Galxe help: claiming your assets" },
    ],
    steps: [
      { fr: "Ouvrir app.galxe.com/sunset, choisir dans son portefeuille l'adresse qui détenait les fonds sur Gravity Alpha, puis se connecter à Galxe avec elle.", en: "Open app.galxe.com/sunset, select in your wallet the address that held the funds on Gravity Alpha, then log in to Galxe with it.", sourceIds: ["portal", "claim"] },
      { fr: "Réclamer le G et le WG restés sur Gravity Alpha, le G qui y était mis en staking et les fonds Smart Savings : tout se réclame sur Ethereum, sans délai d'attente.", en: "Claim the G and WG left on Gravity Alpha, the G staked there and Smart Savings funds: everything is claimed on Ethereum, with no waiting period.", sourceIds: ["claim"] },
      { fr: "Recommencer pour chaque adresse concernée : chacune se réclame séparément.", en: "Repeat for each address concerned: each one is claimed separately.", sourceIds: ["portal"] },
    ],
    eligibility: [
      { fr: "Le G mis en staking sur Ethereum ou BNB Chain se retire sur la chaîne où il a été mis, après 7 jours d'attente.", en: "G staked on Ethereum or BNB Chain is withdrawn on the network where it was staked, after a 7-day waiting period.", sourceIds: ["claim"] },
      { fr: "Les autres jetons restés dans un portefeuille sur Gravity Alpha (USDT, USDC, ETH…) ne sont pas couverts : Galxe dit ne pas pouvoir assurer qu'ils seront récupérables.", en: "Other tokens left in a wallet on Gravity Alpha (USDT, USDC, ETH…) are not covered: Galxe says it cannot promise they will be recoverable.", sourceIds: ["claim", "galxe"] },
    ],
    feesAndRisks: [
      { fr: "Les frais de réseau sont à payer : prévoir de l'ETH sur Ethereum, ou du BNB pour du G mis en staking sur BNB Chain.", en: "You pay the network fees: have some ETH on Ethereum, or BNB for G staked on BNB Chain.", sourceIds: ["claim"] },
      { fr: "Aucune date limite n'est publiée à ce jour ; Galxe l'annoncera dans son aide et sur son compte X officiel, @Galxe.", en: "No deadline has been published to date; Galxe will announce it in its help center and on its official X account, @Galxe.", sourceIds: ["galxe"] },
      { fr: "C'est la seule page officielle de réclamation : ignorer les messages privés et les liens qui proposent d'aider à récupérer des fonds, et ne jamais donner sa phrase secrète.", en: "It is the only official claim page: ignore direct messages and links that offer to help you recover funds, and never give your seed phrase.", sourceIds: ["claim"] },
    ],
    sources: {
      portal: { url: "https://app.galxe.com/sunset", publisher: "Galxe (portail officiel de réclamation)", publisherEn: "Galxe (official claim portal)", official: true, retrievedAt: READ_GRAVITY },
      claim: { url: "https://help.galxe.com/en/articles/18361711-galxe-is-integrating-into-gravity-what-you-need-to-know", publisher: "Galxe Help Center", official: true, retrievedAt: READ_GRAVITY },
      galxe: { url: "https://help.galxe.com/en/articles/16010489-gravity-l1-mainnet-is-now-live", publisher: "Galxe Help Center", official: true, retrievedAt: READ_GRAVITY },
    },
    verifiedAt: READ_GRAVITY,
  },

  forma: {
    appliesWhen: "AVAILABLE",
    links: [
      { sourceId: "x-shutdown", labelFr: "Annonce officielle (X, 22/10/2026)", labelEn: "Official announcement (X, 2026-10-22)" },
    ],
    steps: [
      { fr: "Selon l'annonce, le TIA resté sur Forma après l'arrêt serait migré vers Eden, à la même adresse (les deux réseaux sont EVM) : le retirer depuis Eden une fois la migration terminée.", en: "According to the announcement, TIA left on Forma after the halt would be migrated to Eden, at the same address (both are EVM networks): withdraw it from Eden once the migration is complete.", sourceIds: ["x-shutdown"] },
      { fr: "Les NFT seraient à réclamer sur le site Modularium relancé, sur Ethereum : aucun largage automatique n'est prévu.", en: "NFTs would have to be claimed on the relaunched Modularium site, on Ethereum: no automatic airdrop is planned.", sourceIds: ["x-shutdown"] },
    ],
    feesAndRisks: [
      { fr: "L'annonce renvoyait les instructions détaillées « in the coming weeks » ; aucune date limite de réclamation n'y figure.", en: "The announcement deferred detailed instructions to “the coming weeks”; it gives no claim deadline.", sourceIds: ["x-shutdown"] },
    ],
    sources: {
      "x-shutdown": { url: "https://x.com/modularium_art/status/2113385579555495982", publisher: "Forma / Modularium (compte X officiel)", publisherEn: "Forma / Modularium (official X account)", official: true, retrievedAt: READ_20261125 },
    },
    verifiedAt: READ_20261125,
  },

  eclipse: {
    appliesWhen: "NOT_AVAILABLE",
    links: [
      { sourceId: "notice", labelFr: "Avis officiel de fermeture (dates et routes)", labelEn: "Official winddown notice (dates and routes)" },
    ],
    steps: [
      { fr: "Fermer d'abord les positions ouvertes dans des applications (prêt, coffre, pool), en suivant leur propre procédure de sortie.", en: "First close positions open in apps (lending, vault, pool), following each app's own exit process.", sourceIds: ["notice"] },
      { fr: "ETH : lancer le retrait sur app.eclipse.xyz/bridge avant le 15 février 2027 à 12:00 UTC, attendre 24 h, puis revenir sur le bridge pour réclamer l'ETH sur Ethereum avant le 28 février à 12:00 UTC.", en: "ETH: start the withdrawal at app.eclipse.xyz/bridge before 15 February 2027 at 12:00 UTC, wait 24 h, then return to the bridge to claim the ETH on Ethereum before 28 February at 12:00 UTC.", sourceIds: ["notice"] },
      { fr: "Petit solde d'ETH (le bridge demande au moins 0,002 ETH) : l'option « Instant » du même bridge, fournie par Relay ; vérifier le montant reçu avant de valider.", en: "Small ETH balance (the bridge requires at least 0.002 ETH): the “Instant” option of the same bridge, powered by Relay; check the amount you will receive before confirming.", sourceIds: ["notice"] },
      { fr: "Autres jetons : chercher une route sur usenexus.org ; sans route, demander à l'application ou au projet s'il existe un rachat ou une migration.", en: "Other tokens: look for a route on usenexus.org; if there is none, ask the app or project whether a redemption or migration exists.", sourceIds: ["notice"] },
      { fr: "Comptes de jetons vides : app.eclipse.xyz/reclaim rend l'ETH qui y est immobilisé, à retirer ensuite.", en: "Empty token accounts: app.eclipse.xyz/reclaim returns the ETH locked in them, to be withdrawn afterwards.", sourceIds: ["notice"] },
    ],
    feesAndRisks: [
      { fr: "Garder assez d'ETH sur Eclipse pour les frais jusqu'au dernier transfert, et un peu d'ETH sur Ethereum pour la réclamation.", en: "Keep enough ETH on Eclipse for fees until the last transfer, and some ETH on Ethereum for the claim.", sourceIds: ["notice"] },
      { fr: "Des applications et d'autres ponts peuvent fermer plus tôt ; certains jetons pourraient n'avoir aucune route de sortie.", en: "Apps and other bridges may close earlier; some tokens may have no route off Eclipse.", sourceIds: ["notice"] },
      { fr: "Ne plus rien envoyer sur Eclipse par le bridge officiel : ses dépôts ferment le 15 janvier 2027.", en: "Stop sending anything to Eclipse through the official bridge: its deposits close on 15 January 2027.", sourceIds: ["notice"] },
      { fr: "Utiliser les liens des canaux officiels, se méfier des messages non sollicités, et ne jamais donner sa phrase secrète.", en: "Use the links from the official channels, be careful of unsolicited messages, and never share your seed phrase.", sourceIds: ["notice"] },
    ],
    sources: {
      notice: { url: "https://docs.eclipse.xyz/eclipse-mainnet-winddown-notice", publisher: "Eclipse (documentation officielle, avis de fermeture)", publisherEn: "Eclipse (official documentation, winddown notice)", official: true, retrievedAt: READ_ECLIPSE },
    },
    verifiedAt: READ_ECLIPSE,
  },
  constellation: {
    appliesWhen: "PLANNED",
    links: [
      { sourceId: "bridge", labelFr: "Bridge officiel vers Base, futur portail de réclamation", labelEn: "Official bridge to Base, future claim portal" },
      { sourceId: "announcement", labelFr: "Annonce officielle (dates et contrats sur Base)", labelEn: "Official announcement (dates and Base contracts)" },
    ],
    steps: [
      { fr: "DAG, DOR, USDC.dag et UP dans son propre portefeuille : les envoyer vers Base sur bridge.constellationnetwork.io avant le 17 janvier 2027 à 00:00 UTC.", en: "DAG, DOR, USDC.dag and UP in your own wallet: send them to Base at bridge.constellationnetwork.io before 17 January 2027 at 00:00 UTC.", sourceIds: ["announcement", "bridge"] },
      { fr: "Staking délégué : retirer d'abord ses positions. L'attente de 21 jours est supprimée, le déblocage est immédiat.", en: "Delegated staking: withdraw your positions first. The 21-day wait has been removed, unlocking is immediate.", sourceIds: ["announcement"] },
      { fr: "Jetons sur une plateforme : les retirer vers son propre portefeuille, puis les envoyer vers Base.", en: "Tokens on an exchange: withdraw them to your own wallet, then send them to Base.", sourceIds: ["announcement"] },
      { fr: "Après l'arrêt : le solde restant se réclamerait sur Base par le même bridge, en signant un message avec le même portefeuille, jusqu'au 17 janvier 2028.", en: "After the shutdown: the remaining balance would be claimable on Base through the same bridge, by signing a message with the same wallet, until 17 January 2028.", sourceIds: ["announcement"] },
    ],
    eligibility: [
      { fr: "L'annonce cite DAG, DOR, USDC.dag et UP ; elle ne dit rien des autres jetons du réseau.", en: "The announcement covers DAG, DOR, USDC.dag and UP; it does not mention the network's other tokens.", sourceIds: ["announcement"] },
      { fr: "DAG sur Ink : convertible vers Base par le même bridge, du 17 janvier 2027 au 17 janvier 2028.", en: "DAG on Ink: convertible to Base through the same bridge, from 17 January 2027 to 17 January 2028.", sourceIds: ["announcement"] },
    ],
    opensAt: { at: "2027-01-17T00:00:00Z", sourceIds: ["announcement"] },
    feesAndRisks: [
      { fr: "Il n'existe ni nouveau jeton ni échange de jetons : comparer le contrat reçu sur Base à celui de l'annonce.", en: "There is no new token and no token swap: compare the contract received on Base with the one in the announcement.", sourceIds: ["announcement"] },
      { fr: "L'équipe n'écrit pas en privé et ne demande jamais la phrase secrète, qui ne se saisit sur aucun bridge.", en: "The team does not send private messages and never asks for your seed phrase, which must not be entered on any bridge.", sourceIds: ["announcement"] },
    ],
    sources: {
      announcement: { url: "https://constellationnetwork.io/blog/hypergraph-shutdown-move-to-base/", publisher: "Constellation (blog officiel, 17/12/2026)", publisherEn: "Constellation (official blog, 2026-12-17)", official: true, retrievedAt: READ_2027 },
      bridge: { url: "https://bridge.constellationnetwork.io/", publisher: "Constellation (bridge officiel, lié depuis l'annonce)", publisherEn: "Constellation (official bridge, linked from the announcement)", official: true, retrievedAt: READ_2027 },
    },
    verifiedAt: READ_2027,
  },
  acala: {
    appliesWhen: "UNKNOWN",
    links: [
      { sourceId: "guide", labelFr: "Guide officiel de retrait, jeton par jeton", labelEn: "Official withdrawal guide, asset by asset" },
      { sourceId: "app", labelFr: "Application officielle Acala", labelEn: "Official Acala app" },
    ],
    steps: [
      { fr: "LDOT : demander le déblocage en DOT avant le 12 janvier 2027, car il prend 28 jours. Verrouillé pour un validateur précis, il en fallait 28 de plus : la date officielle, le 16 décembre 2026, est passée.", en: "LDOT: request the unbonding to DOT before 12 January 2027, as it takes 28 days. When locked for a specific validator, 28 more days were needed: the official date, 16 December 2026, has passed.", sourceIds: ["guide", "referendum"] },
      { fr: "Positions sur Euphrates (farm.acala.network) et liquidités (tDOT et autres pools) : en sortir d'abord.", en: "Positions on Euphrates (farm.acala.network) and liquidity (tDOT and other pools): exit them first.", sourceIds: ["guide"] },
      { fr: "lcDOT : le retirer en DOT sur farm.acala.network/withdraw, ou l'échanger sur Acala Swap.", en: "lcDOT: withdraw it to DOT at farm.acala.network/withdraw, or swap it on Acala Swap.", sourceIds: ["guide"] },
      { fr: "DOT, USDC, USDT et autres jetons transférables : les envoyer vers Polkadot ou Polkadot Asset Hub avant le 10 février 2027.", en: "DOT, USDC, USDT and other bridgeable tokens: send them to Polkadot or Polkadot Asset Hub before 10 February 2027.", sourceIds: ["guide", "referendum"] },
    ],
    eligibility: [
      { fr: "ACA ne peut pas être retiré : il reste sur Acala après l'arrêt.", en: "ACA cannot be withdrawn: it stays on Acala after the shutdown.", sourceIds: ["referendum"] },
      { fr: "Ce qui restera à l'arrêt : l'équipe dit qu'elle fera de son mieux pour le rendre sur le même compte de Polkadot Asset Hub, mais que tout ne pourra pas l'être. Ne pas compter dessus.", en: "Whatever is left at the shutdown: the team says it will do its best to return it to the same account on Polkadot Asset Hub, but that not every asset can be returned. Do not rely on it.", sourceIds: ["referendum"] },
    ],
    feesAndRisks: [
      { fr: "Les frais se paient en ACA : en garder un peu jusqu'au dernier transfert.", en: "Fees are paid in ACA: keep a little until the last transfer.", sourceIds: ["guide"] },
      { fr: "N'utiliser que les liens des sites et comptes officiels : l'équipe n'écrit jamais la première et ne demande jamais la phrase secrète.", en: "Use only links from the official sites and accounts: the team never messages first and never asks for your seed phrase.", sourceIds: ["guide"] },
    ],
    sources: {
      guide: { url: "https://wiki.acala.network/withdrawal-guide", publisher: "Acala (wiki officiel, guide de retrait)", publisherEn: "Acala (official wiki, withdrawal guide)", official: true, retrievedAt: READ_2027 },
      app: { url: "https://apps.acala.network/", publisher: "Acala (application officielle, liée depuis le guide)", publisherEn: "Acala (official app, linked from the guide)", official: true, retrievedAt: READ_2027 },
      referendum: { url: "https://acala.subsquare.io/democracy/referenda/195", publisher: "Acala (référendum 195, adopté)", publisherEn: "Acala (referendum 195, passed)", official: true, retrievedAt: READ_2027 },
    },
    verifiedAt: READ_2027,
  },
  karura: {
    appliesWhen: "UNKNOWN",
    links: [
      { sourceId: "guide", labelFr: "Guide officiel de retrait, jeton par jeton", labelEn: "Official withdrawal guide, asset by asset" },
      { sourceId: "app", labelFr: "Application officielle Karura", labelEn: "Official Karura app" },
    ],
    steps: [
      { fr: "LKSM : demander le déblocage en KSM avant le 2 février 2027, car il prend 7 jours.", en: "LKSM: request the unbonding to KSM before 2 February 2027, as it takes 7 days.", sourceIds: ["guide", "referendum"] },
      { fr: "Liquidités (tKSM et autres pools) : les retirer d'abord.", en: "Liquidity (tKSM and other pools): withdraw it first.", sourceIds: ["guide"] },
      { fr: "KSM et autres jetons transférables : les envoyer vers Kusama ou Kusama Asset Hub avant le 10 février 2027.", en: "KSM and other bridgeable tokens: send them to Kusama or Kusama Asset Hub before 10 February 2027.", sourceIds: ["guide", "referendum"] },
    ],
    eligibility: [
      { fr: "KAR ne peut pas être retiré : il reste sur Karura après l'arrêt.", en: "KAR cannot be withdrawn: it stays on Karura after the shutdown.", sourceIds: ["referendum"] },
      { fr: "Ce qui restera à l'arrêt : l'équipe dit qu'elle fera de son mieux, en dernier recours, pour le rendre sur le compte du détenteur de Kusama Asset Hub. Ne pas compter dessus.", en: "Whatever is left at the shutdown: the team says it will do its best, as a last resort, to return it to the holder's account on Kusama Asset Hub. Do not rely on it.", sourceIds: ["referendum"] },
    ],
    feesAndRisks: [
      { fr: "Les frais se paient en KAR : en garder un peu jusqu'au dernier transfert.", en: "Fees are paid in KAR: keep a little until the last transfer.", sourceIds: ["guide"] },
      { fr: "N'utiliser que les liens des sites et comptes officiels : l'équipe n'écrit jamais la première et ne demande jamais la phrase secrète.", en: "Use only links from the official sites and accounts: the team never messages first and never asks for your seed phrase.", sourceIds: ["guide"] },
    ],
    sources: {
      guide: { url: "https://wiki.acala.network/withdrawal-guide", publisher: "Acala (wiki officiel, guide de retrait)", publisherEn: "Acala (official wiki, withdrawal guide)", official: true, retrievedAt: READ_2027 },
      app: { url: "https://apps.karura.network/", publisher: "Karura (application officielle, liée depuis le guide)", publisherEn: "Karura (official app, linked from the guide)", official: true, retrievedAt: READ_2027 },
      referendum: { url: "https://karura.subsquare.io/democracy/referenda/137", publisher: "Karura (référendum 137, adopté)", publisherEn: "Karura (referendum 137, passed)", official: true, retrievedAt: READ_2027 },
    },
    verifiedAt: READ_2027,
  },
  hpp: {
    appliesWhen: "PLANNED",
    links: [
      { sourceId: "bridge", labelFr: "Bridge officiel Arbitrum (retrait vers Ethereum)", labelEn: "Official Arbitrum bridge (withdrawal to Ethereum)" },
      { sourceId: "staking", labelFr: "Portail HPP (sortie du staking)", labelEn: "HPP Portal (unstaking)" },
      { sourceId: "notice", labelFr: "Annonce officielle de l'arrêt", labelEn: "Official sunset notice" },
    ],
    steps: [
      { fr: "HPP en staking : choisir Unstake puis Claim sur le portail HPP avant le 31 janvier 2027 à 15:00 UTC ; il n'y a plus de délai d'attente.", en: "Staked HPP: choose Unstake then Claim on the HPP Portal before 31 January 2027 at 15:00 UTC; there is no waiting period any more.", sourceIds: ["notice", "staking"] },
      { fr: "Sur le bridge Arbitrum, lancer le retrait de HPP Mainnet vers Ethereum au plus tard le 19 février 2027. Garder l'ETH qui paie les frais pour la fin.", en: "On the Arbitrum bridge, start the withdrawal from HPP Mainnet to Ethereum by 19 February 2027. Leave the ETH that pays for gas until last.", sourceIds: ["notice", "bridge"] },
      { fr: "Attendre la confirmation (1 à 2 jours en général, jusqu'à 7), puis réclamer dans l'onglet « Txn History » avant le 28 février 2027 à 14:59 UTC.", en: "Wait for confirmation (usually 1 to 2 days, up to 7), then claim in the “Txn History” tab before 28 February 2027 at 14:59 UTC.", sourceIds: ["notice", "bridge"] },
    ],
    eligibility: [
      { fr: "Soldes HPP, CHIP, ETH et USDC.e laissés sur le réseau : l'équipe annonce les envoyer à la même adresse sur Base dans le mois suivant l'arrêt, sans demande à faire. Aucun autre actif n'est cité.", en: "HPP, CHIP, ETH and USDC.e balances left on the network: the team says it will send them to the same address on Base within one month of the shutdown, with no request needed. No other asset is mentioned.", sourceIds: ["notice"] },
      { fr: "Le CHIP ne passe par aucun de ces ponts : l'équipe annonce seulement l'envoyer sur Base après l'arrêt. Le HPP déjà détenu sur Ethereum ou Base n'est pas concerné.", en: "CHIP cannot go through these bridges: the team only says it will send it to Base after the shutdown. HPP already held on Ethereum or Base is unaffected.", sourceIds: ["notice"] },
    ],
    feesAndRisks: [
      { fr: "Il faut de l'ETH sur HPP Mainnet pour lancer le retrait et sur Ethereum pour le réclamer. Dès le 1er février 2027, on ne peut plus envoyer d'ETH vers HPP Mainnet.", en: "You need ETH on HPP Mainnet to start the withdrawal and on Ethereum to claim it. From 1 February 2027, ETH can no longer be sent to HPP Mainnet.", sourceIds: ["notice"] },
      { fr: "Récompenses des saisons 1 et 2 : perdues si elles ne sont pas réclamées avant le 29 janvier 2027 à 14:59 UTC.", en: "Season 1 and 2 rewards: lost if not claimed before 29 January 2027 at 14:59 UTC.", sourceIds: ["notice"] },
      { fr: "Aucun nouveau jeton ni échange n'est prévu : un site qui en propose un n'a aucun lien avec HPP.", en: "No new token or swap is planned: any site offering one is unrelated to HPP.", sourceIds: ["notice"] },
    ],
    sources: {
      notice: { url: "https://blog.hpp.io/moving-hpp-stack-to-base/", publisher: "HPP (blog officiel)", publisherEn: "HPP (official blog)", official: true, retrievedAt: READ_20261231 },
      bridge: { url: "https://portal.arbitrum.io/bridge?sourceChain=hpp-mainnet&destinationChain=ethereum", publisher: "Arbitrum (bridge officiel, lié depuis l'annonce)", publisherEn: "Arbitrum (official bridge, linked from the notice)", official: true, retrievedAt: READ_20261231 },
      staking: { url: "https://portal.hpp.io/staking/", publisher: "HPP (portail officiel, lié depuis l'annonce)", publisherEn: "HPP (official portal, linked from the notice)", official: true, retrievedAt: READ_20261231 },
    },
    verifiedAt: READ_20261231,
  },

  bob: {
    appliesWhen: "PLANNED",
    links: [
      { sourceId: "bridge", labelFr: "Bridge officiel BOB (retrait vers Ethereum)", labelEn: "Official BOB Bridge (withdrawal to Ethereum)" },
      { sourceId: "guide", labelFr: "Guide officiel de migration", labelEn: "Official migration guide" },
    ],
    steps: [
      { fr: "Fermer d'abord les positions ouvertes dans des applications (prêt, pool, BOB Earn), puis sortir les actifs.", en: "First close positions open in apps (lending, pool, BOB Earn), then move the assets out.", sourceIds: ["guide"] },
      { fr: "Actifs venus par le bridge natif (ETH, WBTC, USDT, LBTC, DAI…) : les retirer vers Ethereum sur app.gobob.xyz/deposit avant l'arrêt du 20 mars 2027.", en: "Assets that came through the native bridge (ETH, WBTC, USDT, LBTC, DAI…): withdraw them to Ethereum at app.gobob.xyz/deposit before the halt of 20 March 2027.", sourceIds: ["guide", "bridge"] },
      { fr: "Actifs venus autrement (CCIP dont SolvBTC, uniBTC, USDC.e et tBTC, LayerZero dont satUSD, wstETH de Lido…) : les sortir par un pont avant le 20 mars.", en: "Assets that came another way (CCIP including SolvBTC, uniBTC, USDC.e and tBTC, LayerZero including satUSD, Lido wstETH…): bridge them out before 20 March.", sourceIds: ["guide"] },
      { fr: "Jeton BOB : rien à faire dans un portefeuille classique, le solde serait recréé sur Ethereum à la même adresse. En staking, dans un pool ou dans un portefeuille-contrat (Safe) : le retirer avant la date de migration, encore à annoncer.", en: "BOB token: nothing to do in a regular wallet, the balance would be recreated on Ethereum at the same address. When staked, in a pool or in a smart contract wallet (Safe): withdraw it before the migration date, yet to be announced.", sourceIds: ["guide"] },
    ],
    eligibility: [
      { fr: "Après l'arrêt, seuls les actifs venus par le bridge natif se réclameraient sur Ethereum, pendant 12 mois ; cette réclamation n'est pas encore ouverte.", en: "After the halt, only assets that came through the native bridge would be claimable on Ethereum, for 12 months; this claim is not open yet.", sourceIds: ["guide"] },
      { fr: "Jetons et NFT qui n'existent que sur BOB : s'adresser à leur émetteur.", en: "Tokens and NFTs that exist only on BOB: contact their issuer.", sourceIds: ["guide"] },
    ],
    feesAndRisks: [
      { fr: "Le gaz se paie en ETH sur BOB : sans ETH, en apporter un peu par le bridge officiel avant de retirer.", en: "Gas is paid in ETH on BOB: without ETH, bridge a small amount in through the official bridge before withdrawing.", sourceIds: ["guide"] },
      { fr: "Ne pas attendre la dernière semaine : des applications et des ponts tiers pourraient cesser de prendre en charge BOB avant l'arrêt.", en: "Do not wait until the last week: apps and third-party bridges may stop supporting BOB before the halt.", sourceIds: ["guide"] },
      { fr: "Il n'existe aucun « migration service » : ignorer quiconque propose de déplacer les jetons.", en: "There is no “migration service”: ignore anyone offering to move your tokens.", sourceIds: ["guide"] },
    ],
    sources: {
      guide: { url: "https://www.gobob.xyz/en/blog/asset-migration-guide", publisher: "BOB (blog officiel, guide de migration)", publisherEn: "BOB (official blog, migration guide)", official: true, retrievedAt: READ_20261223 },
      bridge: { url: "https://app.gobob.xyz/deposit", publisher: "BOB (bridge officiel, lié depuis le guide)", publisherEn: "BOB (official bridge, linked from the guide)", official: true, retrievedAt: READ_20261223 },
    },
    verifiedAt: READ_20261223,
  },

  stride: {
    appliesWhen: "UNKNOWN",
    links: [
      { sourceId: "site", labelFr: "Page officielle de l'arrêt (app.stride.zone)", labelEn: "Official wind-down page (app.stride.zone)" },
    ],
    steps: [
      { fr: "Chercher ses STRD et stTokens sur Osmosis, à l'adresse correspondante : Stride disait faire de son mieux pour y envoyer les soldes restés sur Stride avant l'arrêt.", en: "Look for your STRD and stTokens on Osmosis, at the matching address: Stride said it would do its best to send balances left on Stride there before the halt.", sourceIds: ["site"] },
      { fr: "Échanger chaque stToken contre le jeton d'origine sur Osmosis, à taux fixe et sans date limite.", en: "Swap each stToken for the original token on Osmosis, at a fixed rate and with no deadline.", sourceIds: ["site"] },
      { fr: "stTokens déjà sur une autre chaîne (Osmosis, Neutron…) : les y laisser, des pools Osmosis sont prévus pour eux aussi.", en: "stTokens already on another chain (Osmosis, Neutron…): leave them there, Osmosis pools are planned for them too.", sourceIds: ["site"] },
      { fr: "Rachat engagé avant l'arrêt : il se termine normalement et arrive dans le portefeuille de la chaîne d'origine.", en: "Redemption started before the halt: it completes as normal and lands in your wallet on the native chain.", sourceIds: ["site"] },
    ],
    feesAndRisks: [
      { fr: "Les jetons restés sur Stride après l'arrêt « will not be recoverable ».", en: "Tokens left on Stride after the halt “will not be recoverable”.", sourceIds: ["site"] },
      { fr: "Stride n'écrit jamais en privé et ne demande jamais la phrase secrète.", en: "Stride never sends direct messages and never asks for a seed phrase.", sourceIds: ["site"] },
    ],
    sources: {
      site: { url: "https://app.stride.zone/", publisher: "Stride (site officiel)", publisherEn: "Stride (official site)", official: true, retrievedAt: READ_20261223 },
    },
    verifiedAt: READ_20261223,
  },

  // Scroll ne ferme pas : le guide porte sur la sortie avant la fin des applications DeFi. Le bridge officiel reste ouvert ensuite.
  scroll: {
    appliesWhen: "AVAILABLE",
    links: [
      { sourceId: "positions", labelFr: "Vérifier ses positions sur Scroll", labelEn: "Check your positions on Scroll" },
      { sourceId: "bridge", labelFr: "Bridge officiel Scroll (vers Ethereum)", labelEn: "Official Scroll bridge (to Ethereum)" },
    ],
    steps: [
      { fr: "Entrer son adresse sur positions.scroll.io pour voir ses jetons et ses positions DeFi : la vérification est en lecture seule.", en: "Enter your address at positions.scroll.io to see your tokens and DeFi positions: checking is read-only.", sourceIds: ["positions"] },
      { fr: "Fermer ses positions DeFi (prêt, pool, coffre) avant le 1er janvier 2027 : les applications DeFi ne seront plus prises en charge après la mise à niveau prévue début janvier.", en: "Close your DeFi positions (lending, pool, vault) before January 1, 2027: DeFi applications will no longer be supported after the upgrade planned for early January.", sourceIds: ["proposal"] },
      { fr: "Ramener ses actifs sur Ethereum par le bridge officiel.", en: "Move your assets to Ethereum through the official bridge.", sourceIds: ["proposal", "bridge"] },
    ],
    eligibility: [
      { fr: "Le bridge officiel ne sort que ETH, USDC, USDT, SCR et USX. Tout autre jeton est à échanger contre l'un d'eux, ou à gérer soi-même, avant la transition.", en: "The official bridge only withdraws ETH, USDC, USDT, SCR and USX. Any other token has to be swapped for one of them, or handled by its holder, before the transition.", sourceIds: ["positions"] },
      { fr: "Le bridge est annoncé comme maintenu après la mise à niveau pour ETH, USDC, USDT « et d'autres actifs » ; les instructions détaillées restent à publier.", en: "The bridge is announced to continue after the upgrade for ETH, USDC, USDT “and other assets”; detailed instructions are still to be published.", sourceIds: ["proposal"] },
    ],
    sources: {
      positions: { url: "https://positions.scroll.io/", publisher: "Scroll (page officielle de vérification des positions)", publisherEn: "Scroll (official positions checker)", official: true, retrievedAt: READ_20261224 },
      bridge: { url: "https://portal.scroll.io/bridge", publisher: "Scroll (bridge officiel, lié depuis positions.scroll.io)", publisherEn: "Scroll (official bridge, linked from positions.scroll.io)", official: true, retrievedAt: READ_20261224 },
      proposal: { url: "https://forum.scroll.io/t/revised-proposal-evolving-scroll-into-a-privacy-focused-application-specific-network-for-ai/1887", publisher: "Scroll (forum officiel de gouvernance, proposition révisée)", publisherEn: "Scroll (official governance forum, revised proposal)", official: true, retrievedAt: READ_20261224 },
    },
    verifiedAt: READ_20261224,
  },

  boba: {
    appliesWhen: "UNKNOWN",
    links: [
      { sourceId: "bridge", labelFr: "Bridge officiel Boba (vers Ethereum)", labelEn: "Official Boba bridge (to Ethereum)" },
      { sourceId: "thread", labelFr: "Annonce officielle de l'arrêt", labelEn: "Official wind-down announcement" },
    ],
    steps: [
      { fr: "BOBA en staking : le retirer du staking et réclamer ses récompenses avant le 21 février 2027. Le contrat de staking doit être mis en pause, les récompenses déjà acquises restant dues.", en: "Staked BOBA: unstake it and claim your rewards before 21 February 2027. The staking contract is due to be paused, with rewards already earned still payable.", sourceIds: ["thread"] },
      { fr: "Lancer le retrait vers Ethereum depuis hub.boba.network/bridge.", en: "Start the withdrawal to Ethereum from hub.boba.network/bridge.", sourceIds: ["thread", "bridge"] },
      { fr: "Prouver le retrait sur Ethereum, attendre la fin de la période de contestation, puis le finaliser sur Ethereum.", en: "Prove the withdrawal on Ethereum, wait for the challenge period to end, then finalize it on Ethereum.", sourceIds: ["thread"] },
    ],
    eligibility: [
      { fr: "Le BOBA détenu sur Ethereum ou BNB Chain n'est pas concerné : ni échange, ni migration.", en: "BOBA held on Ethereum or BNB Chain is unaffected: no swap, no migration.", sourceIds: ["thread"] },
    ],
    feesAndRisks: [
      { fr: "Le bridge officiel impose 7 jours d'attente : ne pas s'y prendre la dernière semaine.", en: "The official bridge has a 7-day challenge period: do not wait until the last week.", sourceIds: ["thread"] },
      { fr: "Prévoir un peu d'ETH sur Ethereum pour payer les deux dernières étapes.", en: "Keep a little ETH on Ethereum to pay for the last two steps.", sourceIds: ["thread"] },
    ],
    sources: {
      thread: { url: "https://x.com/bobanetwork/status/2135475377338204470", publisher: "@bobanetwork (compte officiel, 22/12/2026)", publisherEn: "@bobanetwork (official account, 2026-12-22)", official: true, retrievedAt: READ_20261224 },
      bridge: { url: "https://hub.boba.network/bridge", publisher: "Boba Network (bridge officiel, lié depuis l'annonce)", publisherEn: "Boba Network (official bridge, linked from the announcement)", official: true, retrievedAt: READ_20261224 },
    },
    verifiedAt: READ_20261224,
  },
};

/** Guide d'une fiche, seulement si la fiche annonce toujours l'etat de recuperation du guide. */
export function recoveryGuideFor(rec: Pick<ChainLifecycleRecord, "chainKey" | "recoveryAfterShutdown">, guides: Readonly<Record<string, RecoveryGuide>> = RECOVERY_GUIDES): RecoveryGuide | null {
  const g = Object.prototype.hasOwnProperty.call(guides, rec.chainKey) ? guides[rec.chainKey] : undefined;
  return g && g.appliesWhen === rec.recoveryAfterShutdown ? g : null;
}

/** Problemes de forme d'un guide (sources manquantes, texte vide, lien non officiel) ; vide = valide. */
export function recoveryGuideProblems(g: RecoveryGuide): string[] {
  const out: string[] = [];
  const has = (id: string) => Object.prototype.hasOwnProperty.call(g.sources, id);
  const items = [...g.steps, ...(g.eligibility ?? []), ...(g.feesAndRisks ?? [])];
  if (!g.steps.length) out.push("no steps");
  if (!g.links.length) out.push("no links");
  for (const it of items) {
    if (!it.fr.trim() || !it.en.trim()) out.push(`empty text: ${it.fr || it.en}`);
    if (!it.sourceIds.length) out.push(`unsourced: ${it.fr}`);
    for (const id of it.sourceIds) if (!has(id)) out.push(`unknown source ${id}`);
  }
  for (const l of g.links) {
    if (!has(l.sourceId)) out.push(`unknown link source ${l.sourceId}`);
    else if (!g.sources[l.sourceId]!.official) out.push(`unofficial link ${l.sourceId}`);
    if (!l.labelFr.trim() || !l.labelEn.trim()) out.push(`empty label ${l.sourceId}`);
  }
  if (g.opensAt) {
    if (!Number.isFinite(Date.parse(g.opensAt.at))) out.push("bad opensAt");
    if (!g.opensAt.sourceIds.length || !g.opensAt.sourceIds.every(has)) out.push("unsourced opensAt");
  }
  for (const [id, s] of Object.entries(g.sources)) {
    if (!/^https:\/\//.test(s.url)) out.push(`non-https source ${id}`);
    if (!Number.isFinite(Date.parse(s.retrievedAt))) out.push(`bad retrievedAt ${id}`);
  }
  return out;
}
