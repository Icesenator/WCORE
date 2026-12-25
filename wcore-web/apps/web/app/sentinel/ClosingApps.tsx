"use client";
import { useSyncExternalStore } from "react";
import { safeHttpsUrl } from "@/lib/admin-sentinel";
import { CLOSING_APPS_TEXT, closingDateLabel, visibleClosingApps } from "@/lib/closing-apps";
import { formatDeadlineCountdown } from "@/lib/sentinel-view";

const subscribeNothing = () => () => {};

export function ClosingApps({ lang, now }: { lang: "fr" | "en"; now: number }) {
  const tx = CLOSING_APPS_TEXT[lang];
  // /sentinel is prerendered and cached: a countdown written at build time would be wrong for every visitor.
  const hydrated = useSyncExternalStore(subscribeNothing, () => true, () => false);
  const apps = hydrated ? visibleClosingApps(now) : [];
  if (!apps.length) return null;
  return (
    <section id="applications" aria-label={tx.title} className="mb-6 scroll-mt-4" data-testid="sentinel-closing-apps">
      <h2 className="mb-1 text-lg font-semibold">{tx.title}</h2>
      <p className="mb-2 text-xs text-muted">{tx.intro}</p>
      <ul className="space-y-2">
        {apps.map((app) => (
          <li key={app.id} className={`rounded-lg border p-3 text-sm ${app.closed ? "border-border bg-card" : "border-amber-400/60 bg-amber-950/20"}`}>
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-medium">{app.name}</span>
              <span className="text-xs text-muted">{app.formerName ? `${tx.formerly(app.formerName)} · ` : ""}{app.network}</span>
              <span className="font-mono text-xs text-muted">{closingDateLabel(app, lang)}</span>
              <span className="text-xs">{formatDeadlineCountdown(app.closesAtMs - now, app.approximate, lang, "APP_CLOSING")}</span>
            </div>
            <p className="mt-1">{app.text[lang]}</p>
            <p className="mt-1 text-xs text-muted">{tx.source}{" "}
              {safeHttpsUrl(app.source.url) ? <a href={app.source.url} target="_blank" rel="noopener noreferrer nofollow" className="underline decoration-dotted hover:text-fg">{app.source.publisher}</a> : app.source.publisher}
              {" "}({tx.readOn(app.verifiedAt.slice(0, 10))})
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}
