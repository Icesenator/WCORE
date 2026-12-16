"use client";

import { Logo } from "@/components/Logo";
import { usePreferences } from "@/components/PreferencesProvider";
import type { CoverageStats } from "@/lib/coverage";

/** En-tete de l'accueil, dans la langue choisie (la page reste un composant serveur). */
export function HomeHero({ coverage }: { coverage: CoverageStats }) {
  const { t } = usePreferences();
  return (
    <section className="mb-6 flex items-start gap-4 sm:gap-5" aria-labelledby="home-title">
      <Logo className="h-10 w-10 shrink-0 text-accent sm:h-12 sm:w-12" />
      <div className="min-w-0">
        <h1 id="home-title" className="text-2xl font-semibold tracking-tight text-fg sm:text-3xl">{t("homeTitle")}</h1>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-muted">{t("homeSubtitle")}</p>
        <ul className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted" aria-label={t("homeCoverageLabel")}>
          <li>{coverage.chainConfigCount} {t("homeChainsVms")}</li>
          <li>{coverage.cexProviderCount} {t("homeExchanges")}</li>
          <li>{t("homeDefi")}</li>
          <li>{t("homeReadOnly")}</li>
        </ul>
      </div>
    </section>
  );
}
