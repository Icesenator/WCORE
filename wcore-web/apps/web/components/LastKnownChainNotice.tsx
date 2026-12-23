import React from "react";
import { fill } from "@/lib/i18n";
import type { LastKnownEntry } from "@/lib/refresh-outcome";

function formatObservedAt(observedAt: string | null): string | null {
  if (!observedAt) return null;
  const date = new Date(observedAt);
  if (Number.isNaN(date.getTime())) return null;
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** Display-only view of a value kept after a failed refresh. Never part of totals, share or export. */
export function LastKnownChainNotice({ entry, formatValue, t }: { entry: LastKnownEntry; formatValue: (n: number) => string; t: (key: string) => string }) {
  return (
    <div data-testid="last-known-chain" className="mt-3 rounded-md border border-dashed border-yellow-500/40 bg-yellow-950/10 px-3 py-2 text-xs text-yellow-200">
      <p className="font-semibold">{fill(t("lastKnownValue"), { v: formatValue(entry.chain.totals.valueEur) })}</p>
      <p className="text-yellow-200">{t("lastKnownNote")}</p>
      <p className="text-yellow-200">{fill(t("lastKnownObserved"), { at: formatObservedAt(entry.observedAt) ?? t("unknownValue") })}</p>
    </div>
  );
}
