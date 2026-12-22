// What a degraded scan reports, safe to write to the service log. Error texts can relay upstream
// messages (keys, amounts, addresses), so nothing of them is copied: each one is mapped to a fixed
// label from this closed list, and only the 8-character public mint prefix is kept.
const LABELS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^\[PRICE_REPAIR_FAILED\]/, "price repair failed"],
  [/^\[DEGRADED\] native balance/, "degraded native balance"],
  [/^\[DEGRADED\] token accounts/, "degraded token accounts"],
  [/^native balance/, "native balance failed"],
  [/^native price/, "native price"],
  [/^token accounts: TOKEN-2022 skipped/, "TOKEN-2022 accounts skipped"],
  [/^token accounts: no data .*\b429\b/, "token accounts unavailable (429)"],
  [/^token accounts: no data .*\btimeout\b/, "token accounts unavailable (timeout)"],
  [/^token accounts/, "token accounts unavailable"],
  [/ price: NO_PRICE$/, "token price: NO_PRICE"],
  [/ price: ABSURD_PRICE$/, "token price: ABSURD_PRICE"],
];

export function summarizeScanErrors(errors: ReadonlyArray<unknown>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const e of errors) {
    const s = String(e ?? "");
    const mint = /^([1-9A-HJ-NP-Za-km-z]{8}): decimals unavailable$/.exec(s);
    const label = mint ? `${mint[1]}: decimals unavailable` : LABELS.find(([re]) => re.test(s))?.[1] ?? "other";
    counts[label] = (counts[label] ?? 0) + 1;
  }
  return counts;
}
