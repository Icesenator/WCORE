import { BubblesClient } from "../../../BubblesClient";
import { parseEmbedOptions } from "@/lib/embed-options";

export const metadata = { title: "Stock Bubbles | WCORE" };

// Variante integrable (iframe) de la fenetre Stock Bubbles : meme affichage que la popup, servie avec
// un frame-ancestors limite (voir lib/security-headers.mjs). Page publique, aucune donnee personnelle.
// Options d'URL (valeurs initiales, liste blanche) : ?top=50|100|200|500 et ?period=d1|w1|m1.
export default async function CmcStocksBubblesEmbedPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const opts = parseEmbedOptions("stock", await searchParams);
  return <BubblesClient endpoint="/api/cmc/stocks" title="Stock Bubbles" kind="stock" tablePath="/cmc/stocks" popup startCollapsed initialCount={opts.count} initialPeriod={opts.period} />;
}
