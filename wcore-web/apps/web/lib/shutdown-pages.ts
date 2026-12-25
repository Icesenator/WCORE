// Pages publiques « fermeture d'un reseau » (/shutdown/<reseau>) : tout vient du registre Chain Sentinel.
import { deadlineLabel, formatDeadlineAt, type SentinelChainView, type SentinelDeadlineView, type SentinelLang } from "./sentinel-view";

/** Chaine lue par WCORE, telle que publiee par /api/chains. */
export interface ReadChain { chainId?: number | string; disabled?: boolean }

export const shutdownSlug = (chainKey: string): string => chainKey.replace(/_/g, "-");

const deadline = (chain: SentinelChainView, ...kinds: string[]): SentinelDeadlineView | undefined =>
  chain.deadlines.filter((d) => kinds.includes(d.kind)).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))[0];

// Fermeture annoncee sans date : liste explicite, car « WINDING_DOWN » couvre aussi des reseaux qui ne
// ferment pas (Scroll change de modele).
const UNDATED_SHUTDOWNS: ReadonlySet<string> = new Set(["abstract"]);

export const closingChains = (chains: readonly SentinelChainView[]): SentinelChainView[] =>
  chains.filter((c) => (c.status === "WINDING_DOWN" || c.status === "RETIRED") && (deadline(c, "NETWORK_SHUTDOWN") || UNDATED_SHUTDOWNS.has(c.chainKey)));

export const closingChain = (chains: readonly SentinelChainView[], slug: string): SentinelChainView | null =>
  closingChains(chains).find((c) => shutdownSlug(c.chainKey) === slug) ?? null;

const longDate = (at: string, lang: SentinelLang): string =>
  new Intl.DateTimeFormat(lang === "en" ? "en-US" : "fr-FR", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" }).format(new Date(at));

/** Une echeance approximative reste valable toute sa journee : on ne la dit passee qu'au lendemain. */
const passed = (d: SentinelDeadlineView, now: number): boolean => Date.parse(d.at) + (d.approximate ? 86_400_000 : 0) <= now;

const de = (name: string): string => (/^[aeiouyéè]/i.test(name) ? `d'${name}` : `de ${name}`);

export function shutdownTitle(chain: SentinelChainView, lang: SentinelLang, now: number): string {
  const en = lang === "en";
  const stop = deadline(chain, "NETWORK_SHUTDOWN");
  const exit = deadline(chain, "BRIDGE_WITHDRAW_LAST", "WITHDRAW_LAST");
  if (chain.status === "RETIRED" || (stop && passed(stop, now))) {
    const state = chain.recoveryAfterShutdown;
    const tail = state === "AVAILABLE" ? (en ? "how to recover funds" : "comment récupérer ses fonds")
      : state === "PLANNED" ? (en ? "what is announced for recovering funds" : "ce qui est annoncé pour récupérer ses fonds")
      : (en ? "what to know" : "ce qu'il faut savoir");
    return en ? `${chain.name} has shut down: ${tail}` : `${chain.name} a fermé : ${tail}`;
  }
  if (!stop) {
    return en ? `${chain.name} is shutting down: final date not yet announced` : `Fermeture ${de(chain.name)} : date finale pas encore annoncée`;
  }
  const stopDate = longDate(stop.at, lang);
  // Sans date de retrait publiee, le titre annonce l'arret : rien ne prouve qu'on peut retirer jusque-la.
  if (!exit) {
    const head = en ? `${chain.name} shuts down on ${stopDate}` : `Fermeture ${de(chain.name)} le ${stopDate}`;
    const unstake = deadline(chain, "UNSTAKE_LAST");
    if (unstake && !passed(unstake, now)) {
      return en ? `${head}: unstake by ${longDate(unstake.at, lang)}` : `${head} : sortir du staking avant le ${longDate(unstake.at, lang)}`;
    }
    return en ? `${head}: what to do before then` : `${head} : que faire avant`;
  }
  if (passed(exit, now)) {
    return en ? `${chain.name} shutdown on ${stopDate}: the withdrawal deadline has passed`
      : `Fermeture ${de(chain.name)} le ${stopDate} : la date limite de retrait est passée`;
  }
  // Retrait possible jusqu'a l'arret seulement : un retrait peut prendre des jours (7 au moins sur Boba).
  const early = exit.at === stop.at;
  return en ? `${chain.name} shutdown: how to withdraw ${early ? "well before" : "before"} ${longDate(exit.at, lang)}`
    : `Fermeture ${de(chain.name)} : comment retirer ${early ? "bien avant" : "avant"} le ${longDate(exit.at, lang)}`;
}

export function shutdownDescription(chain: SentinelChainView, lang: SentinelLang): string {
  const dates = [...chain.deadlines].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    .map((d) => `${deadlineLabel(d.kind, lang)}${lang === "fr" ? " :" : ":"} ${formatDeadlineAt(d.at, d.approximate, lang)}`);
  const none = lang === "en" ? "Final shutdown date not yet announced" : "Date d'arrêt final pas encore annoncée";
  const tail = lang === "en" ? "Sources and what to check." : "Sources et points à vérifier.";
  return `${chain.name}. ${dates.join(" · ") || none}. ${tail}`;
}

export function walletLine(chain: SentinelChainView, read: readonly ReadChain[] | null, lang: SentinelLang, now: number): string {
  const en = lang === "en";
  if (chain.status === "RETIRED" || (deadline(chain, "NETWORK_SHUTDOWN") && passed(deadline(chain, "NETWORK_SHUTDOWN")!, now))) {
    return en ? `${chain.name} has shut down: a wallet balance read does not show what can still be recovered.`
      : `${chain.name} a fermé : la lecture des soldes d'un portefeuille ne montre pas ce qui reste récupérable.`;
  }
  if (!read) {
    return en ? "WCORE does not read every network or every position: check this one directly in your wallet."
      : "WCORE ne lit pas tous les réseaux ni toutes les positions : vérifiez celui-ci directement dans votre portefeuille.";
  }
  if (read.some((c) => !c.disabled && c.chainId === chain.chainId)) {
    return en ? `WCORE reads token balances on ${chain.name}. Staked, deposited or pending withdrawal positions may not appear.`
      : `WCORE lit les soldes de jetons sur ${chain.name}. Les positions en staking, déposées ou en cours de retrait peuvent ne pas apparaître.`;
  }
  return en ? `WCORE does not read ${chain.name}: check it directly in your wallet.`
    : `WCORE ne lit pas ${chain.name} : vérifiez-le directement dans votre portefeuille.`;
}
