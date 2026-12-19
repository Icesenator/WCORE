"use client";

import { useEffect } from "react";
import { TRANSLATIONS } from "@/lib/i18n";
import { useStoredLanguage } from "@/lib/use-stored-language";

export default function RouteError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  // Not usePreferences(): this boundary also covers the bare Bubbles routes, which have no provider.
  const lang = useStoredLanguage();
  const t = (key: string) => TRANSLATIONS[key]?.[lang] ?? TRANSLATIONS[key]?.en ?? key;
  useEffect(() => {
    console.error("Route error boundary caught:", error);
  }, [error]);

  return (
    <main className="flex min-h-[60vh] w-full items-center justify-center p-4">
      <div className="max-w-md space-y-4 text-center">
        <h2 className="text-xl font-semibold text-gray-100">{t("errorTitle")}</h2>
        <p className="text-sm text-gray-400">
          {t("errorPageBody")}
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
  );
}
