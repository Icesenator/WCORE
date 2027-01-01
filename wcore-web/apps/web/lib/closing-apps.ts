// DeFi apps whose team announced the closure. WCORE does not read positions held in them: this is a reminder with the
// official notice, not an alert about a wallet. Every date comes from the team's own page or account.

type Text = { fr: string; en: string };

export interface ClosingApp {
  id: string;
  name: string;
  formerName?: string;
  network: string;
  /** First moment the deadline is over. */
  closesAt: string;
  /** The team gave a day, not an hour. */
  approximate?: boolean;
  /** That day is the closure itself (« on »), not a day to be done before. */
  closesOnDay?: boolean;
  before: Text;
  /** Replaces `before` from this moment on, when a step announced before the closure has passed. */
  midway?: { from: string; text: Text };
  after: Text;
  /** Replaces `after` from this moment on. */
  later?: { from: string; text: Text };
  source: { url: string; publisher: string };
  verifiedAt: string;
}

const KEEP_AFTER_CLOSING_MS = 30 * 86_400_000;

export const CLOSING_APPS: readonly ClosingApp[] = [
  {
    id: "moola", name: "Moola Market", network: "Celo", closesAt: "2026-12-27T00:00:00Z", approximate: true,
    before: {
      fr: "Remboursez vos emprunts, retirez vos dépôts et échangez vos jetons mCELO, mcUSD, mcEUR, mcREAL ou mMOO avant le 27 décembre, sans attendre le dernier jour : les retraits dépendent de la liquidité disponible. Ensuite, tout emprunt encore ouvert pourra être liquidé, avec une pénalité de 7 % (garantie en CELO ou cUSD) ou 12 % (cEUR, cREAL ou MOO), et l'application sera retirée.",
      en: "Repay your loans, withdraw your deposits and redeem your mCELO, mcUSD, mcEUR, mcREAL or mMOO tokens before December 27, without waiting for the last day: withdrawals depend on available liquidity. After that, any loan still open can be liquidated, with a penalty of 7% (CELO or cUSD collateral) or 12% (cEUR, cREAL or MOO), and the app will be retired.",
    },
    after: {
      fr: "Moola a cessé son activité et son application est fermée. D'après l'équipe, vos dépôts se retirent encore directement depuis le contrat, sur Celoscan : la marche à suivre et les adresses sont dans sa page officielle, en lien ci-dessous. Un emprunt encore ouvert peut maintenant être liquidé, et peut bloquer le retrait : remboursez-le d'abord.",
      en: "Moola has ceased operations and its app is closed. According to the team, you can still withdraw your deposits directly from the contract, on Celoscan: the steps and addresses are on its official page, linked below. A loan still open can now be liquidated, and can block the withdrawal: repay it first.",
    },
    // moola.market redirige vers cette page depuis la fermeture ; l'avis d'origine (wind-down.html) n'existe plus.
    source: { url: "https://github.com/moolamarket/moola-v2#readme", publisher: "Moola Market (GitHub)" }, verifiedAt: "2027-01-01T10:15:00Z",
  },
  {
    id: "velocity", name: "Velocity", formerName: "Drift", network: "Solana", closesAt: "2026-12-31T00:00:00Z",
    before: {
      fr: "Fermez vos positions, remboursez vos emprunts et retirez vos fonds. L'équipe annonce que le reste sera renvoyé automatiquement entre le 1er et le 7 janvier 2027, mais les positions encore ouvertes seront fermées d'office, souvent à un moins bon prix. La réclamation des DFX, pour l'incident de Drift d'avril 2026, est distincte et continue auprès de Drift Foundation.",
      en: "Close your positions, repay your loans and withdraw your funds. The team says the rest will be returned automatically between January 1 and 7, 2027, but positions still open will be force closed, often at a worse price. Claiming DFX, for the April 2026 Drift incident, is separate and continues with Drift Foundation.",
    },
    after: {
      fr: "L'application est fermée. Selon l'équipe, les soldes restants doivent être renvoyés automatiquement à leur wallet entre le 1er et le 7 janvier 2027, sans démarche de votre part. La réclamation des DFX, pour l'incident de Drift d'avril 2026, est distincte : elle reste ouverte auprès de Drift Foundation jusqu'au 1er janvier 2028.",
      en: "The app is closed. According to the team, remaining balances are to be returned automatically to their wallet between January 1 and 7, 2027, with nothing to do on your side. Claiming DFX, for the April 2026 Drift incident, is separate: it stays open with Drift Foundation until January 1, 2028.",
    },
    later: {
      from: "2027-01-08T00:00:00Z",
      text: {
        fr: "Selon l'équipe, les soldes restants auraient dû être renvoyés à leur wallet le 7 janvier au plus tard. S'il en manque, écrivez à l'équipe sur son Discord officiel. La réclamation des DFX, pour l'incident de Drift d'avril 2026, est distincte : elle reste ouverte auprès de Drift Foundation jusqu'au 1er janvier 2028.",
        en: "According to the team, remaining balances should have been returned to their wallet by January 7. If something is missing, write to the team on its official Discord. Claiming DFX, for the April 2026 Drift incident, is separate: it stays open with Drift Foundation until January 1, 2028.",
      },
    },
    source: { url: "https://velocity.exchange/blog/velocity-perpetuals-exchange-orderly-wind-down/", publisher: "Velocity" }, verifiedAt: "2026-12-25T09:09:00Z",
  },
  {
    id: "ensofi", name: "EnsoFi", network: "Solana, Eclipse, Sui", closesAt: "2026-12-31T00:00:00Z",
    before: {
      fr: "Remboursez vos emprunts et retirez vos fonds. L'application sera ensuite hors ligne.",
      en: "Repay your loans and withdraw your funds. The app will then go offline.",
    },
    after: {
      fr: "La date annoncée est arrivée. Si l'application répond encore, retirez vos fonds sans attendre. L'annonce ne disait pas comment les récupérer ensuite : voyez si l'équipe a publié une consigne depuis.",
      en: "The announced date has been reached. If the app still answers, withdraw without waiting. The notice did not say how to recover funds afterwards: check whether the team has published instructions since.",
    },
    source: { url: "https://x.com/Ensofi_xyz/status/2136021020138181089", publisher: "EnsoFi (X)" }, verifiedAt: "2026-12-24T19:06:00Z",
  },
  {
    id: "drake", name: "Drake Exchange", network: "Monad", closesAt: "2026-12-31T00:00:00Z", approximate: true,
    before: {
      fr: "Retirez vos fonds avant le 31 décembre. Si vous avez fourni des liquidités, échangez d'abord vos parts dAUSD contre des AUSD dans la page Earn. Les positions ont été fermées d'office le 4 décembre.",
      en: "Withdraw your funds before December 31. If you provided liquidity, first redeem your dAUSD shares for AUSD on the Earn page. Positions were force closed on December 4.",
    },
    after: {
      fr: "La date annoncée est arrivée. Si l'application répond encore, retirez vos fonds sans attendre. L'annonce ne disait pas comment les récupérer ensuite : voyez si l'équipe a publié une consigne depuis.",
      en: "The announced date has been reached. If the app still answers, withdraw without waiting. The notice did not say how to recover funds afterwards: check whether the team has published instructions since.",
    },
    source: { url: "https://x.com/DrakeExchange/status/2126528750980379031", publisher: "Drake Exchange (X)" }, verifiedAt: "2026-12-24T19:06:00Z",
  },
  {
    id: "defituna", name: "DefiTuna", network: "Solana", closesAt: "2026-12-31T15:00:00Z",
    before: {
      fr: "Fermez vos positions, annulez vos ordres en attente et retirez tous vos fonds.",
      en: "Close your positions, cancel your open limit orders and withdraw all your funds.",
    },
    after: {
      fr: "La date annoncée est arrivée. Si l'application répond encore, retirez vos fonds sans attendre. L'annonce ne disait pas comment les récupérer ensuite : voyez si l'équipe a publié une consigne depuis.",
      en: "The announced date has been reached. If the app still answers, withdraw without waiting. The notice did not say how to recover funds afterwards: check whether the team has published instructions since.",
    },
    source: { url: "https://x.com/DeFiTuna/status/2128573541272424675", publisher: "DefiTuna (X)" }, verifiedAt: "2026-12-24T19:06:00Z",
  },
  {
    id: "perpl", name: "Perpl", network: "Monad", closesAt: "2027-01-31T00:00:00Z", approximate: true, closesOnDay: true,
    before: {
      fr: "Les échanges sont arrêtés depuis le 17 décembre 2026 et les positions ont été soldées. Retirez votre solde avec le même wallet : sur app.perpl.xyz tant que l'application répond (elle doit s'éteindre le 3 janvier 2027 ; téléchargez-y aussi votre historique), puis, dès qu'elle ne répond plus, sur recovery.perpl.xyz jusqu'à sa fermeture le 31 janvier.",
      en: "Trading stopped on December 17, 2026 and positions were settled. Withdraw your balance with the same wallet: on app.perpl.xyz while the app still answers (it is due to go offline on January 3, 2027; download your trading history there too), then, once it no longer does, on recovery.perpl.xyz until it closes on January 31.",
    },
    midway: {
      from: "2027-01-04T00:00:00Z",
      text: {
        fr: "Les échanges sont arrêtés, les positions ont été soldées et l'application devait s'éteindre le 3 janvier 2027. Retirez votre solde, avec le même wallet, sur recovery.perpl.xyz tant que la page répond ; sa fermeture est annoncée pour le 31 janvier, sans heure.",
        en: "Trading has stopped, positions were settled and the app was due to go offline on January 3, 2027. Withdraw your balance, with the same wallet, on recovery.perpl.xyz while the page still answers; it is due to shut down on January 31, with no time given.",
      },
    },
    after: {
      fr: "La date annoncée pour la fermeture de la page de récupération est arrivée. Si recovery.perpl.xyz répond encore, retirez-y votre solde, avec le même wallet, sans attendre. L'annonce ne disait pas comment le récupérer ensuite : voyez si l'équipe a publié une consigne depuis.",
      en: "The announced closing date of the recovery page has been reached. If recovery.perpl.xyz still answers, withdraw your balance there, with the same wallet, without waiting. The notice did not say how to recover it afterwards: check whether the team has published instructions since.",
    },
    source: { url: "https://x.com/perpltrade/status/2131060345720520971", publisher: "Perpl (X)" }, verifiedAt: "2027-01-01T10:25:00Z",
  },
  {
    id: "turbos", name: "Turbos Finance", network: "Sui", closesAt: "2027-02-26T00:00:00Z", approximate: true, closesOnDay: true,
    before: {
      fr: "Retirez vos fonds des pools et des coffres sur app.turbos.finance, en ligne jusqu'au 26 février 2027. Les dépôts et les échanges sont arrêtés, et l'équipe n'assure plus d'assistance.",
      en: "Withdraw your funds from pools and vaults on app.turbos.finance, online until February 26, 2027. Deposits and swaps are disabled, and the team no longer provides support.",
    },
    after: {
      fr: "La date annoncée est arrivée. Si app.turbos.finance répond encore, retirez vos fonds sans attendre. L'annonce ne disait pas comment les récupérer ensuite : voyez si l'équipe a publié une consigne depuis.",
      en: "The announced date has been reached. If app.turbos.finance still answers, withdraw without waiting. The notice did not say how to recover funds afterwards: check whether the team has published instructions since.",
    },
    source: { url: "https://x.com/Turbos_finance/status/2137356601376072034", publisher: "Turbos Finance (X)" }, verifiedAt: "2027-01-01T10:20:00Z",
  },
  {
    // closesAt : fermeture du site. L'échéance des emprunts (12 janvier) est une étape (midway).
    id: "save", name: "Save", formerName: "Solend", network: "Solana", closesAt: "2027-03-01T00:00:00Z", approximate: true, closesOnDay: true,
    before: {
      fr: "Emprunts : remboursez-les avant le 12 janvier 2027, ceux encore ouverts à cette date seront fermés. Dépôts : retirez-les sur save.finance tant que le site répond ; sa fermeture est annoncée pour le 1er mars 2027, sans heure. Ensuite, le retrait restera possible directement sur la blockchain, d'après l'équipe.",
      en: "Loans: repay them before January 12, 2027; those still open on that date will be closed. Deposits: withdraw them on save.finance while the site still answers; it is due to go offline on March 1, 2027, with no time given. After that, withdrawing directly onchain will remain possible, according to the team.",
    },
    midway: {
      from: "2027-01-12T00:00:00Z",
      text: {
        fr: "Dépôts : retirez-les sur save.finance tant que le site répond ; sa fermeture est annoncée pour le 1er mars 2027, sans heure. Ensuite, le retrait restera possible directement sur la blockchain, d'après l'équipe. Emprunts : la date limite du 12 janvier est arrivée et ceux encore ouverts doivent être fermés, d'après l'annonce ; si le vôtre l'est toujours, remboursez-le sans attendre.",
        en: "Deposits: withdraw them on save.finance while the site still answers; it is due to go offline on March 1, 2027, with no time given. After that, withdrawing directly onchain will remain possible, according to the team. Loans: the January 12 deadline has been reached and those still open are due to be closed, according to the notice; if yours is still open, repay it without waiting.",
      },
    },
    after: {
      fr: "La date annoncée pour la fermeture du site est arrivée. Si save.finance répond encore, retirez-y vos dépôts sans attendre. Sinon, d'après l'équipe, ils se retirent directement sur la blockchain : voyez si elle a publié la marche à suivre.",
      en: "The announced closing date of the site has been reached. If save.finance still answers, withdraw your deposits there without waiting. Otherwise, according to the team, you can withdraw them directly onchain: check whether it has published the steps.",
    },
    source: { url: "https://x.com/save_finance/status/2137932517638594709", publisher: "Save (X)" }, verifiedAt: "2027-01-01T10:20:00Z",
  },
];

export const CLOSING_APPS_TEXT = {
  fr: {
    title: "Applications qui ferment",
    intro: "Applications DeFi dont l'équipe a annoncé la fermeture. WCORE ne lit pas les positions qui s'y trouvent : vérifiez vous-même, en passant par la source officielle.",
    formerly: (n: string) => `ex-${n}`,
    source: "Annonce officielle :",
    readOn: (day: string) => `lue le ${day}`,
  },
  en: {
    title: "Apps closing down",
    intro: "DeFi apps whose team announced the closure. WCORE does not read positions held in them: check for yourself, starting from the official source.",
    formerly: (n: string) => `formerly ${n}`,
    source: "Official notice:",
    readOn: (day: string) => `read on ${day}`,
  },
};

export type ClosingAppView = ClosingApp & { closesAtMs: number; closed: boolean; text: Text };

/** A day without an hour is a limit, hence « before », unlike a network shutdown expected « around » a day. */
export function closingDateLabel(app: ClosingApp, lang: keyof Text): string {
  const day = app.closesAt.slice(0, 10);
  if (!app.approximate) return `${day} ${app.closesAt.slice(11, 16)} UTC`;
  if (app.closesOnDay) return lang === "fr" ? `le ${day} (heure non annoncée)` : `on ${day} (time not announced)`;
  return lang === "fr" ? `avant le ${day} (heure non annoncée)` : `before ${day} (time not announced)`;
}

/** Apps still to close first, soonest first; closed ones after, for 30 days. */
export function visibleClosingApps(nowMs: number): ClosingAppView[] {
  return CLOSING_APPS
    .map((app) => {
      const closesAtMs = Date.parse(app.closesAt);
      const closed = nowMs >= closesAtMs;
      const step = closed ? app.later : app.midway;
      const text = step && nowMs >= Date.parse(step.from) ? step.text : closed ? app.after : app.before;
      return { ...app, closesAtMs, closed, text };
    })
    .filter((app) => nowMs < app.closesAtMs + KEEP_AFTER_CLOSING_MS)
    .sort((a, b) => Number(a.closed) - Number(b.closed) || a.closesAtMs - b.closesAtMs);
}
