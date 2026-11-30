import { BubblesClient } from "../../../BubblesClient";
import { parseEmbedOptions } from "@/lib/embed-options";

export const metadata = { title: "Crypto Bubbles | WCORE" };

// Variante integrable (iframe) de la fenetre Crypto Bubbles : meme affichage que la popup, servie avec
// un frame-ancestors limite (voir lib/security-headers.mjs). Page publique, aucune donnee personnelle.
// Options d'URL (valeurs initiales, liste blanche) : ?top=50|100|200|500 et ?period=h1|d1|w1|m1, ?stables=hide|show (No stables / Stables, prioritaire sur le choix memorise).
export default async function CmcCryptoBubblesEmbedPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const opts = parseEmbedOptions("crypto", await searchParams);
  return <BubblesClient endpoint="/api/cmc/crypto" title="Crypto Bubbles" kind="crypto" tablePath="/cmc/crypto" popup startCollapsed initialCount={opts.count} initialPeriod={opts.period} initialStables={opts.stables} />;
}
