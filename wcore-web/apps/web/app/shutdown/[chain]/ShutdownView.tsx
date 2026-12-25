"use client";

import Link from "next/link";
import { useEffect, useRef } from "react";
import { usePreferences } from "@/components/PreferencesProvider";
import { RecoveryGuideBlock } from "@/app/sentinel/SentinelClient";
import { trackPageLanding } from "@/lib/funnel-analytics";
import { deadlineLabel, formatDeadlineAt, recoveryGuideView, recoveryNoteFor, sentinelText, sourcePublisherFor, type SentinelChainView } from "@/lib/sentinel-view";
import { shutdownTitle, walletLine, type ReadChain } from "@/lib/shutdown-pages";

export function ShutdownView({ chain, read, now }: { chain: SentinelChainView; read: ReadChain[] | null; now: number }) {
  const lang = usePreferences().language === "fr" ? "fr" : "en";
  const fr = lang === "fr";
  const tracked = useRef(false);
  useEffect(() => {
    if (tracked.current) return;
    tracked.current = true;
    trackPageLanding("sentinel", window.location.search);
  }, []);
  const deadlines = [...chain.deadlines].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const sources = Array.from(new Map([...deadlines.flatMap((d) => d.sources), ...(chain.sources ?? [])].map((s) => [s.url, s])).values());
  const note = recoveryNoteFor(chain, lang);
  return (
    <article className="mx-auto max-w-3xl space-y-5 p-4">
      <h1 className="text-2xl font-bold">{shutdownTitle(chain, lang, now)}</h1>
      <section>
        <h2 className="text-lg font-semibold">Dates (UTC)</h2>
        <ul className="mt-2 space-y-2">
          {deadlines.map((d) => (
            <li key={`${d.kind}-${d.at}`}>
              <span className="font-mono">{formatDeadlineAt(d.at, d.approximate, lang)}</span>{" — "}{deadlineLabel(d.kind, lang)}
              {d.assets?.length ? ` (${d.assets.join(", ")})` : ""}
            </li>
          ))}
        </ul>
      </section>
      {(note || recoveryGuideView(chain)) && (
        <section>
          <h2 className="text-lg font-semibold">{fr ? "Que faire de ses fonds" : "What happens to your funds"}</h2>
          {note && <p className="mt-2">{note}</p>}
          <RecoveryGuideBlock chain={chain} lang={lang} tx={sentinelText(lang)} />
        </section>
      )}
      <section>
        <h2 className="text-lg font-semibold">{fr ? "Sources officielles" : "Official sources"}</h2>
        <ul className="ml-4 mt-2 list-disc space-y-1">
          {sources.map((s) => (
            <li key={s.url}><a href={s.url} target="_blank" rel="noopener noreferrer nofollow" className="underline">{sourcePublisherFor(s, lang)}</a></li>
          ))}
        </ul>
        <p className="mt-2 text-sm text-muted">{fr ? "Dernière vérification :" : "Last checked:"} {chain.lastVerifiedAt.slice(0, 10)}</p>
      </section>
      <section>
        <p>{walletLine(chain, read, lang, now)}</p>
        <p className="mt-2 space-x-4">
          <Link href="/sentinel" className="underline">{fr ? "Toutes les fermetures (Chain Sentinel)" : "All shutdowns (Chain Sentinel)"}</Link>
          <Link href="/" className="underline">{fr ? "Lire les soldes d'un portefeuille" : "Check a wallet's balances"}</Link>
        </p>
      </section>
    </article>
  );
}
