"use client";

import { Logo } from "./Logo";
import { useOptionalPreferences } from "./PreferencesProvider";
import { TRANSLATIONS } from "@/lib/i18n";

export function LogoSpinner({ className = "h-12 w-12" }: { className?: string }) {
  const language = useOptionalPreferences()?.language ?? "en";
  return (
    <div className="flex flex-col items-center justify-center gap-3">
      <div className="relative">
        <div className="animate-spin-slow">
          <Logo className={`${className} text-accent/80`} />
        </div>
        <div className="absolute inset-0 animate-ping opacity-20">
          <Logo className={`${className} text-accent`} />
        </div>
      </div>
      <span lang={language} className="text-xs text-muted animate-pulse">{TRANSLATIONS.loadingWcore?.[language]}</span>
    </div>
  );
}
