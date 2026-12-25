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
  before: Text;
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
      fr: "La date limite est passée : tout emprunt encore ouvert peut maintenant être liquidé, et l'équipe ne garantit plus l'accès à l'application. Si elle répond encore, remboursez et retirez sans attendre.",
      en: "The deadline has passed: any loan still open can now be liquidated, and the team no longer guarantees access to the app. If it still answers, repay and withdraw without waiting.",
    },
    source: { url: "https://moola.market/wind-down.html", publisher: "Moola Market" }, verifiedAt: "2026-12-25T09:09:00Z",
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
      fr: "La date annoncée est passée. Si l'application répond encore, retirez vos fonds sans attendre. L'annonce ne disait pas comment les récupérer ensuite : voyez si l'équipe a publié une consigne depuis.",
      en: "The announced date has passed. If the app still answers, withdraw without waiting. The notice did not say how to recover funds afterwards: check whether the team has published instructions since.",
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
      fr: "La date annoncée est passée. Si l'application répond encore, retirez vos fonds sans attendre. L'annonce ne disait pas comment les récupérer ensuite : voyez si l'équipe a publié une consigne depuis.",
      en: "The announced date has passed. If the app still answers, withdraw without waiting. The notice did not say how to recover funds afterwards: check whether the team has published instructions since.",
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
      fr: "La date annoncée est passée. Si l'application répond encore, retirez vos fonds sans attendre. L'annonce ne disait pas comment les récupérer ensuite : voyez si l'équipe a publié une consigne depuis.",
      en: "The announced date has passed. If the app still answers, withdraw without waiting. The notice did not say how to recover funds afterwards: check whether the team has published instructions since.",
    },
    source: { url: "https://x.com/DeFiTuna/status/2128573541272424675", publisher: "DefiTuna (X)" }, verifiedAt: "2026-12-24T19:06:00Z",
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
  return lang === "fr" ? `avant le ${day} (heure non annoncée)` : `before ${day} (time not announced)`;
}

/** Apps still to close first, soonest first; closed ones after, for 30 days. */
export function visibleClosingApps(nowMs: number): ClosingAppView[] {
  return CLOSING_APPS
    .map((app) => {
      const closesAtMs = Date.parse(app.closesAt);
      const closed = nowMs >= closesAtMs;
      return { ...app, closesAtMs, closed, text: !closed ? app.before : app.later && nowMs >= Date.parse(app.later.from) ? app.later.text : app.after };
    })
    .filter((app) => nowMs < app.closesAtMs + KEEP_AFTER_CLOSING_MS)
    .sort((a, b) => Number(a.closed) - Number(b.closed) || a.closesAtMs - b.closesAtMs);
}
