"use client";

import { useEffect, useState } from "react";
import { defaultLanguage, TRANSLATIONS, type Language } from "@/lib/i18n";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  // Rendered instead of the root layout, so without PreferencesProvider: read the language here.
  const [lang, setLang] = useState<Language>("en");
  useEffect(() => {
    try {
      const stored = localStorage.getItem("wcore_language");
      setLang(stored === "fr" || stored === "en" ? stored : defaultLanguage(navigator.languages ?? [navigator.language]));
    } catch { /* storage unavailable: keep English */ }
  }, []);
  const t = (key: string) => TRANSLATIONS[key]?.[lang] ?? TRANSLATIONS[key]?.en ?? key;

  useEffect(() => {
    console.error("Global error boundary caught:", error);
  }, [error]);

  return (
    <html lang={lang}>
      <body className="min-h-screen antialiased">
        <main className="flex min-h-screen w-full items-center justify-center bg-gray-950 p-4 text-gray-100">
          <div className="max-w-md space-y-4 text-center">
            <h2 className="text-xl font-semibold">{t("errorTitle")}</h2>
            <p className="text-sm text-gray-400">
              {t("globalErrorBody")}
            </p>
            {error.message && (
              <p className="break-all font-mono text-xs text-gray-500">{error.message}</p>
            )}
            <div className="flex justify-center gap-2">
              <button
                onClick={reset}
                className="rounded-lg bg-green-600 px-4 py-2 text-sm transition-colors hover:bg-green-500"
              >
                {t("tryAgain")}
              </button>
              <button
                onClick={() => window.location.reload()}
                className="rounded-lg bg-gray-700 px-4 py-2 text-sm transition-colors hover:bg-gray-600"
              >
                {t("reloadPage")}
              </button>
            </div>
          </div>
        </main>
      </body>
    </html>
  );
}
