"use client";

import Link from "next/link";
import { useMemo } from "react";
import { usePreferences } from "@/components/PreferencesProvider";
import { useSentinelChains } from "@/lib/use-sentinel";
import { formatDeadlineCountdown, nextDeadline, recoveryLabel, statusClass, chainStatusLabel, walletSentinelExposure } from "@/lib/sentinel-view";
import type { WalletChainHolding } from "@/lib/sentinel-view";

/**
 * Alerte affichee apres un scan quand le portefeuille detient un montant sur une chaine surveillee par
 * Chain Sentinel (fermeture annoncee ou chaine retiree). Calcul local : aucune adresse n'est envoyee.
 */
export function SentinelWalletAlert({ holdings, formatValue }: { holdings: readonly WalletChainHolding[]; formatValue: (eur: number) => string }) {
  const data = useSentinelChains();
  const { language } = usePreferences();
  const fr = language === "fr";
  const exposed = useMemo(() => walletSentinelExposure(holdings, data?.chains), [holdings, data]);
  if (exposed.length === 0) return null;
  return (
    <section role="alert" aria-label="Chain Sentinel" className="mb-4 rounded-lg border border-amber-500/50 bg-amber-500/10 px-4 py-3">
      <p className="text-sm font-medium text-amber-200">
        <span aria-hidden>⚠ </span>
        {fr
          ? `Chain Sentinel : ${exposed.length > 1 ? "des fonds sont sur des chaînes" : "des fonds sont sur une chaîne"} dont la fermeture est annoncée ou qui est retirée.`
          : `Chain Sentinel: funds are on ${exposed.length > 1 ? "chains" : "a chain"} that ${exposed.length > 1 ? "are shutting down or retired" : "is shutting down or retired"}.`}
      </p>
      <ul className="mt-2 space-y-1.5 text-xs text-fg">
        {exposed.map(({ chain, chainName, valueEur }) => {
          const d = nextDeadline(chain);
          return (
            <li key={chain.chainKey} className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <Link href={`/sentinel#chain-${chain.chainKey}`} className="font-medium underline-offset-2 hover:underline">{chainName}</Link>
              <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${statusClass(chain.status)}`}>{chainStatusLabel(chain, language)}</span>
              {valueEur > 0 ? <span className="text-muted">{formatValue(valueEur)}</span> : null}
              {d ? <span className="text-muted">{formatDeadlineCountdown(d.countdownMs, d.approximate, language, d.kind)}</span> : null}
              <span className="text-muted">{fr ? "Récupération après l'arrêt : " : "Recovery after shutdown: "}{recoveryLabel(chain.recoveryAfterShutdown, language)}</span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
