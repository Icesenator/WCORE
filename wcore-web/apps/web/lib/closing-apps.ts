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
  source: { url: string; publisher: string };
  verifiedAt: string;
}

const KEEP_AFTER_CLOSING_MS = 30 * 86_400_000;

export const CLOSING_APPS: readonly ClosingApp[] = [
  {
    id: "moola", name: "Moola Market", network: "Celo", closesAt: "2026-12-27T00:00:00Z", approximate: true,
    before: {
      fr: "Remboursez vos emprunts et retirez vos dépôts avant le 27 décembre. Ensuite, tout emprunt encore ouvert pourra être liquidé, avec une pénalité de 7 à 12 %, et l'application sera retirée.",
      en: "Repay your loans and withdraw your deposits before December 27. After that, any loan still open can be liquidated, with a 7 to 12% penalty, and the app will be retired.",
    },
    after: {
      fr: "La date limite est passée : tout emprunt encore ouvert peut maintenant être liquidé, et l'équipe ne garantit plus l'accès à l'application. Si elle répond encore, remboursez et retirez sans attendre.",
      en: "The deadline has passed: any loan still open can now be liquidated, and the team no longer guarantees access to the app. If it still answers, repay and withdraw without waiting.",
    },
    source: { url: "https://moola.market/wind-down.html", publisher: "Moola Market" }, verifiedAt: "2026-12-25T09:20:00Z",
  },
  {
    id: "velocity", name: "Velocity", formerName: "Drift", network: "Solana", closesAt: "2026-12-31T00:00:00Z",
    before: {
      fr: "Fermez vos positions, remboursez vos emprunts et retirez vos fonds. L'équipe annonce que les soldes restants seront renvoyés automatiquement à leur wallet entre le 1er et le 7 janvier 2027.",
      en: "Close your positions, repay your loans and withdraw your funds. The team says remaining balances will be returned automatically to their wallet between January 1 and 7, 2027.",
    },
    after: {
      fr: "L'application est fermée. L'équipe annonce que les soldes restants sont renvoyés automatiquement à leur wallet entre le 1er et le 7 janvier 2027 : aucune démarche n'est demandée, méfiez-vous des messages qui en réclament une.",
      en: "The app is closed. The team says remaining balances are returned automatically to their wallet between January 1 and 7, 2027: no action is required, so beware of messages asking for one.",
    },
    source: { url: "https://velocity.exchange/blog/velocity-perpetuals-exchange-orderly-wind-down/", publisher: "Velocity" }, verifiedAt: "2026-12-25T09:20:00Z",
  },
  {
    id: "ensofi", name: "EnsoFi", network: "Solana, Eclipse, Sui", closesAt: "2026-12-31T00:00:00Z",
    before: {
      fr: "Remboursez vos emprunts et retirez vos fonds. L'application sera ensuite hors ligne.",
      en: "Repay your loans and withdraw your funds. The app will then go offline.",
    },
    after: {
      fr: "La date de fermeture annoncée est passée. L'équipe n'a pas dit comment récupérer des fonds restés dans l'application : voyez son compte officiel.",
      en: "The announced closing date has passed. The team has not said how to recover funds left in the app: check its official account.",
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
      fr: "La date de fermeture annoncée est passée. L'équipe n'a pas dit comment récupérer des fonds restés dans l'application : voyez son compte officiel.",
      en: "The announced closing date has passed. The team has not said how to recover funds left in the app: check its official account.",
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
      fr: "La date de fermeture annoncée est passée. L'équipe n'a pas dit comment récupérer des fonds restés dans l'application : voyez son compte officiel.",
      en: "The announced closing date has passed. The team has not said how to recover funds left in the app: check its official account.",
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
  },
  en: {
    title: "Apps closing down",
    intro: "DeFi apps whose team announced the closure. WCORE does not read positions held in them: check for yourself, starting from the official source.",
    formerly: (n: string) => `formerly ${n}`,
    source: "Official notice:",
  },
};

export type ClosingAppView = ClosingApp & { closesAtMs: number; closed: boolean; text: Text };

/** Apps still to close first, soonest first; closed ones after, for 30 days. */
export function visibleClosingApps(nowMs: number): ClosingAppView[] {
  return CLOSING_APPS
    .map((app) => {
      const closesAtMs = Date.parse(app.closesAt);
      const closed = nowMs >= closesAtMs;
      return { ...app, closesAtMs, closed, text: closed ? app.after : app.before };
    })
    .filter((app) => nowMs < app.closesAtMs + KEEP_AFTER_CLOSING_MS)
    .sort((a, b) => Number(a.closed) - Number(b.closed) || a.closesAtMs - b.closesAtMs);
}
