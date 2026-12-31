"use client";

import { createContext, useContext, useState, useCallback, useEffect, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { TRANSLATIONS, defaultLanguage, type Language as Lang } from "@/lib/i18n";
import { apiFetch } from "@/lib/api";

export type Currency = "EUR" | "USD" | "GBP" | "CHF" | "JPY";
export type Language = Lang;

interface Preferences {
  currency: Currency;
  language: Language;
  setCurrency: (c: Currency) => void;
  setLanguage: (l: Language) => void;
  formatValue: (valueEur: number) => string;
  /** EUR → USD rate (1 EUR = eurUsd USD), to convert USD prices to EUR. */
  eurUsd: number;
  /** EUR → selected currency rate (1 EUR = fxRate units). */
  fxRate: number;
  t: (key: string) => string;
}

const _SYMBOLS: Record<Currency, string> = { EUR: "€", USD: "$", GBP: "£", CHF: "CHF", JPY: "¥" };
const EUR_TO_CROSS: Record<string, number> = { GBP: 0.85, CHF: 0.97, JPY: 164 };

const LOCALES: Record<Currency, string> = { EUR: "fr-FR", USD: "en-US", GBP: "en-GB", CHF: "de-CH", JPY: "ja-JP" };

/** current : preferences du lecteur ; initial : celles du rendu serveur (EUR, anglais, taux par defaut). */
const Ctx = createContext<{ current: Preferences; initial: Preferences } | null>(null);

const subscribeNothing = () => () => {};

/**
 * Pendant l'hydratation, y compris celle d'une zone Suspense hydratee apres le montage du fournisseur, un composant
 * doit rendre exactement le HTML du serveur : il recoit les preferences initiales, puis React le re-rend avec celles
 * du lecteur. Un composant monte plus tard (navigation) recoit directement celles du lecteur.
 */
function useHydrationSafe(ctx: { current: Preferences; initial: Preferences } | null): Preferences | null {
  const hydrated = useSyncExternalStore(subscribeNothing, () => true, () => false);
  if (!ctx) return null;
  return hydrated ? ctx.current : ctx.initial;
}

export function usePreferences(): Preferences {
  const prefs = useHydrationSafe(useContext(Ctx));
  if (!prefs) throw new Error("usePreferences must be inside PreferencesProvider");
  return prefs;
}

/** Same as usePreferences, but null on the bare Bubbles pages (embed, popup), which have no provider. */
export function useOptionalPreferences(): Preferences | null {
  return useHydrationSafe(useContext(Ctx));
}

const VALID_CURRENCIES: Currency[] = ["EUR", "USD", "GBP", "CHF", "JPY"];
const VALID_LANGUAGES: Language[] = ["fr", "en"];

function readStored<T>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (raw && (allowed as readonly unknown[]).includes(raw)) return raw as T;
  } catch { /* localStorage unavailable */ }
  return fallback;
}

export function PreferencesProvider({ children }: { children: ReactNode }) {
  const [currency, setCurrencyState] = useState<Currency>("EUR");
  // Rendu serveur en anglais, comme <html lang="en"> et defaultLanguage(undefined) : un visiteur non francophone
  // ne voit jamais un premier affichage en francais ; le choix enregistre s applique au montage.
  const [language, setLanguageState] = useState<Language>("en");
  const [eurUsdRate, setEurUsdRate] = useState<number>(1.08);

  // Fetch real EUR/USD rate on mount. Use apiFetch so the call works in
  // dev/staging (API is on a different port) AND in prod (cookies/credentials).
  useEffect(() => {
    const ctrl = new AbortController();
    apiFetch("/api/price/fx", { signal: ctrl.signal })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: { eurUsd?: number }) => { if (d.eurUsd && d.eurUsd > 0) setEurUsdRate(d.eurUsd); })
      .catch((_e) => { /* keep default 1.08 */ });
    return () => ctrl.abort();
  }, []);

  useEffect(() => {
    setCurrencyState(readStored("wcore_currency", VALID_CURRENCIES, "EUR"));
    // Sans choix enregistre, la langue du navigateur (l'interface est en anglais : seul un navigateur francais donne fr).
    setLanguageState(readStored("wcore_language", VALID_LANGUAGES, defaultLanguage(typeof navigator === "undefined" ? undefined : navigator.languages ?? [navigator.language])));
  }, []);

  // Lecteurs d'ecran et traduction du navigateur : la page annonce la langue affichee, pas celle du rendu serveur.
  useEffect(() => { document.documentElement.lang = language; }, [language]);

  // Dynamic FX rates: EUR is always 1, USD from API, others as cross-rates
  const fxRates = useMemo((): Record<string, number> => ({
    EUR: 1,
    USD: eurUsdRate,
    ...Object.fromEntries(Object.entries(EUR_TO_CROSS).map(([k, v]) => [k, v * eurUsdRate / 1.08])),
  }), [eurUsdRate]);

  const setCurrency = useCallback((c: Currency) => {
    setCurrencyState(c);
    try { localStorage.setItem("wcore_currency", c); } catch { /* unavailable */ }
  }, []);

  const setLanguage = useCallback((l: Language) => {
    setLanguageState(l);
    try { localStorage.setItem("wcore_language", l); } catch { /* unavailable */ }
  }, []);

  const formatValue = useCallback((valueEur: number) => {
    const converted = valueEur * (fxRates[currency] || 1);
    return new Intl.NumberFormat(LOCALES[currency] || "fr-FR", {
      style: "currency",
      currency,
      maximumFractionDigits: 2,
    }).format(converted);
  }, [currency, fxRates]);

  const t = useCallback((key: string) => {
    return TRANSLATIONS[key]?.[language] ?? key;
  }, [language]);

  const initial = useMemo((): Preferences => {
    const format = new Intl.NumberFormat(LOCALES.EUR, { style: "currency", currency: "EUR", maximumFractionDigits: 2 });
    return {
      currency: "EUR", language: "en", setCurrency, setLanguage,
      formatValue: (valueEur: number) => format.format(valueEur),
      eurUsd: 1.08, fxRate: 1,
      t: (key: string) => TRANSLATIONS[key]?.en ?? key,
    };
  }, [setCurrency, setLanguage]);
  const current: Preferences = { currency, language, setCurrency, setLanguage, formatValue, eurUsd: eurUsdRate, fxRate: fxRates[currency] || 1, t };

  return (
    <Ctx.Provider value={{ current, initial }}>
      {children}
    </Ctx.Provider>
  );
}
