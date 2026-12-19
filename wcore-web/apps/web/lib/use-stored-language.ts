"use client";

import { useEffect, useState } from "react";
import { defaultLanguage, type Language } from "@/lib/i18n";

/** Saved choice first, else the browser's language. A blocked storage still follows the browser. */
export function pickLanguage(readStored: () => string | null, browserLanguages: readonly string[]): Language {
  let stored: string | null = null;
  try { stored = readStored(); } catch { /* storage unavailable */ }
  return stored === "fr" || stored === "en" ? stored : defaultLanguage(browserLanguages);
}

/** For error boundaries, which may render outside PreferencesProvider (bare Bubbles routes, root layout). */
export function useStoredLanguage(): Language {
  const [lang, setLang] = useState<Language>("en");
  useEffect(() => {
    setLang(pickLanguage(() => localStorage.getItem("wcore_language"), navigator.languages ?? [navigator.language]));
  }, []);
  return lang;
}
