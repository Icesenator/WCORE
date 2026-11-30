import type { BubblePeriod } from "./market-bubbles";

// Options d'URL des pages Bubbles integrables (?top=100&period=w1) : valeurs initiales seulement, liste blanche stricte.
// Toute valeur absente, repetee (tableau) ou hors liste est ignoree : la page garde son defaut.

export const EMBED_COUNTS = [50, 100, 200, 500] as const;
const PERIODS: Record<"crypto" | "stock", readonly BubblePeriod[]> = { crypto: ["h1", "d1", "w1", "m1"], stock: ["d1", "w1", "m1"] };

// stables : « hide » = No stables, « show » = Stables ; crypto seulement, prioritaire sur le choix memorise dans le navigateur.
export interface EmbedOptions { count?: number; period?: BubblePeriod; stables?: "hide" | "show" }

type Raw = Record<string, string | string[] | undefined>;

export function parseEmbedOptions(kind: "crypto" | "stock", raw: Raw): EmbedOptions {
  const out: EmbedOptions = {};
  const top = raw.top;
  const count = EMBED_COUNTS.find((c) => String(c) === top); // forme canonique exacte : pas de « 050 »
  if (count !== undefined) out.count = count;
  const period = raw.period;
  if (typeof period === "string" && (PERIODS[kind] as readonly string[]).includes(period)) out.period = period as BubblePeriod;
  const stables = raw.stables;
  if (kind === "crypto" && (stables === "hide" || stables === "show")) out.stables = stables;
  return out;
}
