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
  [/^\[DEGRADED\] .* balance/, "degraded token balance"],
  [/^explorer cooldown active /, "explorer on cooldown"],
  [/^explorer tokenlist too large /, "explorer list too large"],
  [/^explorer API /, "explorer API error"],
  [/^explorer error /, "explorer unreachable"],
  [/^\[logs\] PARTIAL coverage /, "log scan incomplete"],
  [/^\[compound-v3\]/, "compound-v3"],
  [/ price: NO_PRICE$/, "token price: NO_PRICE"],
  [/ price: ABSURD_PRICE$/, "token price: ABSURD_PRICE"],
  [/ price: REALT_PRICE_UNAVAILABLE$/, "token price: REALT_PRICE_UNAVAILABLE"],
  // Only the log scan (core, tokens/log-discovery.ts) reports errors that start with a node URL.
  [/^https?:\/\/\S+: RPC error /, "node refused the log scan"],
  [/^https?:\/\/\S+: /, "node unreachable for the log scan"],
];

export function summarizeScanErrors(errors: ReadonlyArray<unknown>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const e of errors) {
    const s = String(e ?? "");
    const mint = /^([1-9A-HJ-NP-Za-km-z]{8}): decimals unavailable$/.exec(s);
    // Only the three digits of the status are copied.
    const explorer = /^explorer HTTP (\d{3}) for /.exec(s);
    const node = /^https?:\/\/\S+: HTTP (\d{3})$/.exec(s);
    const label = mint ? `${mint[1]}: decimals unavailable`
      : explorer ? `explorer HTTP ${explorer[1]}`
      : node ? `node HTTP ${node[1]} on the log scan`
      : LABELS.find(([re]) => re.test(s))?.[1] ?? "other";
    counts[label] = (counts[label] ?? 0) + 1;
  }
  return counts;
}
