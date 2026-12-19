"use client";

import { useEffect } from "react";
import { usePreferences } from "@/components/PreferencesProvider";

export default function ProfileError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const { t } = usePreferences();
  useEffect(() => {
    console.error("Profile error boundary:", error);
  }, [error]);

  return (
    <main className="flex min-h-[40vh] w-full items-center justify-center p-4">
      <div className="max-w-md space-y-4 text-center">
        <h2 className="text-xl font-semibold">{t("profileUnavailable")}</h2>
        <p className="text-sm text-muted">
          {t("profileUnavailableBody")}
        </p>
        <button
          onClick={reset}
          className="rounded-lg bg-accent/20 px-4 py-2 text-sm font-medium text-accent transition hover:bg-accent/30"
        >
          {t("tryAgain")}
        </button>
      </div>
    </main>
  );
}
