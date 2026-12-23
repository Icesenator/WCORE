"use client";
import { activeShareUrl } from "@/lib/share-link";
import { apiFetch } from "@/lib/api";

import { useEffect, useState, useMemo } from "react";
import Link from "next/link";
import dynamic from "next/dynamic";
import type { TokenAsset } from "@wcore/shared";
import { projectHistoricalPortfolioHealth, historicalSummaryValue, historicalChainValue, type HistoricalHealthInput } from "@/lib/historical-portfolio-health";
import { PortfolioHealthPanel } from "@/components/PortfolioHealthPanel";
import { ConnectButton } from "@/components/ConnectButton";
import { VmBadge } from "@/components/ChainCard";
import { usePreferences } from "@/components/PreferencesProvider";
import { LogoSpinner } from "@/components/LogoSpinner";
import { httpsLogoUrl } from "@/components/TokenIcon";
import { buildPortfolioCsv, withoutFailedChains } from "@/lib/csv-export";
import { isFailedChain, portfolioCsvFilename } from "@/lib/share-card";

const SHARE_SCAN_ADDRESS_WARNING = "This creates a public link. Anyone with the link will see the full wallet address, its balances and tokens until you revoke it. Continue?";

const ValueDistribution = dynamic(() => import("@/components/ValueDistribution").then(m => ({ default: m.ValueDistribution })), { ssr: false });

interface ScanDetail extends HistoricalHealthInput {
  id: string;
  address: string;
  chains: string[];
  totalEur: number;
  tokenCount: number;
  createdAt: string;
}

export function ScanDetailClient({ id }: { id: string }) {
  const { formatValue } = usePreferences();
  const [scan, setScan] = useState<ScanDetail | null>(null);
  const [observedAt, setObservedAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [shareUrl, setShareUrl] = useState("");
  const [revokeFailed, setRevokeFailed] = useState(false);
  const [copyLabel, setCopyLabel] = useState("Copy link");

  useEffect(() => {
    apiFetch(`/api/scans/${id}`)
      .then((r) => r.json())
      .then((d: ScanDetail & { error?: string; shareToken?: string | null; expiresAt?: string | null }) => {
        if (d.error) { setError(d.error); setLoading(false); return; }
        setObservedAt(new Date().toISOString());
        setScan(d);
        setShareUrl(activeShareUrl(d, window.location.origin));
        setLoading(false);
      })
      .catch(() => { setError("Failed to load scan"); setLoading(false); });
  }, [id]);

  const health = useMemo(() => scan && observedAt ? projectHistoricalPortfolioHealth(scan, observedAt) : null, [scan, observedAt]);
  const chains = useMemo(() => scan?.result?.chains ?? [], [scan?.result?.chains]);

  const chainCards = useMemo(() => {
    return chains.map((chain) => {
      const allAssets = chain.native ? [chain.native, ...chain.tokens] : chain.tokens;
      const sorted = [...allAssets].filter(a => a && a.balance > 0 && (a.valueEur ?? 0) >= 0).sort((a, b) => (b.valueEur ?? 0) - (a.valueEur ?? 0));
      return { chain, assets: sorted as TokenAsset[] };
    });
  }, [chains]);

  if (loading) return <LogoSpinner className="h-16 w-16" />;

  if (error || !scan) {
    return (
      <div className="text-center">
        <Link href="/history" className="text-sm text-muted hover:text-fg">&larr; History</Link>
        <p className="mt-8 text-red-400">{error || "Scan not found"}</p>
      </div>
    );
  }

  const totalEur = scan.totalEur;
  const summary = health ? historicalSummaryValue(health, totalEur) : { value: null, qualifier: "UNKNOWN" as const };

  return (
    <>
      <header className="mb-6 flex items-center justify-between gap-3 flex-wrap no-print">
        <div className="flex items-center gap-3">
          <Link href="/history" className="text-sm text-muted hover:text-fg">&larr; History</Link>
          <Link href="/leaderboard" className="text-xs text-muted hover:text-fg">Leaderboard</Link>
          <Link href="/profile" className="text-sm text-muted hover:text-fg">Profile</Link>
        </div>
        <ConnectButton />
      </header>

      <div className="rounded-lg border border-border bg-card p-5 mb-6 no-print">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-muted">Scan Result</p>
            <p className="mt-2 text-2xl font-bold sm:text-3xl">{summary.value === null ? "Unknown" : formatValue(summary.value)}</p>
            {summary.qualifier === "PARTIAL" ? <p className="text-xs text-muted">Partial known value</p> : null}
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => {
                if (!scan.result) return;
                const csv = buildPortfolioCsv(withoutFailedChains([{ address: scan.address, label: "", chains, totalEur }]));
                const blob = new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8" });
                const a = document.createElement("a");
                a.href = URL.createObjectURL(blob); a.download = portfolioCsvFilename(new Date(scan.createdAt), chains.some(isFailedChain)); a.click();
                URL.revokeObjectURL(a.href);
              }}
              className="flex items-center gap-1 rounded-lg border border-accent/30 px-3 py-1.5 text-xs font-medium text-accent hover:bg-accent/10 transition no-print"
            >⬇ Export CSV</button>
            {shareUrl ? (
                <div className="flex min-w-0 gap-1">
                  <input value={shareUrl} readOnly className="text-xs rounded border border-border bg-bg px-2 py-1 text-muted min-w-0 w-40 max-w-full" onClick={(e) => (e.target as HTMLInputElement).select()} />
                  <button onClick={() => { navigator.clipboard.writeText(shareUrl); setCopyLabel("Copied!"); setTimeout(() => setCopyLabel("Copy link"), 2000); }} className="rounded-lg border border-accent/30 px-2 py-1 text-xs text-accent hover:bg-accent/10 transition">{copyLabel}</button>
                  <button title={revokeFailed ? "The link is still public. Try again." : "Remove the public link"} onClick={async () => { const res = await apiFetch(`/api/scans/${id}/share`, { method: "DELETE" }).catch(() => null); setRevokeFailed(!res?.ok); if (res?.ok) setShareUrl(""); }} className="rounded-lg border border-red-400/30 px-2 py-1 text-xs text-red-400 hover:bg-red-400/10 transition">{revokeFailed ? "✕ Still public, retry" : "✕"}</button>
                </div>
              ) : (
                <button title="Create a public link (shows the full wallet address)" onClick={async () => { if (!window.confirm(SHARE_SCAN_ADDRESS_WARNING)) return; try { const res = await apiFetch(`/api/scans/${id}/share`, { method: "POST" }); const d = await res.json() as { url?: string }; if (d.url) setShareUrl(d.url); } catch (_e) { console.error("Failed to share scan:", _e); /* noop */ } }} className="flex items-center gap-1 rounded-lg border border-accent/30 px-3 py-1.5 text-xs font-medium text-accent hover:bg-accent/10 transition">🔗 Share</button>
              )}
          </div>
        </div>
        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
          <span className="font-mono">{scan.address.slice(0, 12)}...</span>
          <span>{chains.length} chains</span>
          <span>{scan.result?.totals.tokenCount ?? scan.tokenCount} tokens</span>
          <span>{new Date(scan.createdAt).toLocaleString()}</span>
          {scan.result?.totals.chainsWithErrors ? <span className="text-yellow-300">⚠ {scan.result.totals.chainsWithErrors} with errors</span> : null}
        </div>
      </div>

      {health ? <PortfolioHealthPanel health={health} formatValue={formatValue} /> : null}

      {chains.length > 0 ? (
        <ValueDistribution chains={chains} />
      ) : null}

      <div className="mt-6 space-y-3">
        {chainCards.map(({ chain, assets }) => (
          <div key={chain.chainKey} className="rounded-lg border border-border bg-card p-4">
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <h3 className="font-semibold text-sm">{chain.chainName}</h3>
                <VmBadge vm={chain.vm as "EVM" | "SVM" | "COSMOS"} />
                {chain.degraded ? <span className="text-[11px] text-yellow-400">[DEGRADED]</span> : null}
              </div>
              {(() => { const v = historicalChainValue(chain.totals, chain); return <span className="font-mono text-sm font-semibold" title={v.qualifier === "PARTIAL" ? "Partial known value" : undefined}>{v.value === null ? "Unknown" : `${formatValue(v.value)}${v.qualifier === "PARTIAL" ? " *" : ""}`}</span>; })()}
            </div>

            {chain.errors.length > 0 ? (
              <div className="mb-2 text-[11px] text-yellow-300 bg-yellow-400/5 rounded px-2 py-1">
                {chain.errors.map((e, i) => <div key={i}>⚠ {e.message}</div>)}
              </div>
            ) : null}

            {assets.length > 0 ? (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-muted border-b border-border/30">
                      <th className="text-left py-1 pr-2 font-normal">Asset</th>
                      <th className="text-right py-1 px-2 font-normal">Balance</th>
                      <th className="text-right py-1 px-2 font-normal">Price</th>
                      <th className="text-right py-1 pl-2 font-normal">Value</th>
                    </tr>
                  </thead>
                  <tbody>
                    {assets.map((asset, i) => (
                      <tr key={i} className="border-b border-border/20 last:border-0">
                        <td className="py-1.5 pr-2">
                          <div className="flex items-center gap-1.5">
                            {httpsLogoUrl(asset.logoUrl) ? <img src={httpsLogoUrl(asset.logoUrl)!} alt="" className="w-4 h-4 rounded-full" onError={(e) => { (e.target as HTMLImageElement).style.display = "none"; }} /> : null}
                            <span className="font-medium">{asset.symbol}</span>
                            <span className="text-muted truncate max-w-[120px]">{asset.name}</span>
                          </div>
                        </td>
                        <td className="py-1.5 px-2 text-right font-mono text-muted">
                          {Number(asset.balance) < 0.0001 ? asset.balance.toExponential(2) : Number(asset.balance).toLocaleString(undefined, { maximumFractionDigits: 6 })}
                        </td>
                        <td className="py-1.5 px-2 text-right font-mono text-muted">
                          {asset.priceEur != null ? formatValue(asset.priceEur) : <span className="text-red-400">—</span>}
                        </td>
                        <td className="py-1.5 pl-2 text-right font-mono">
                          {asset.valueEur != null ? formatValue(asset.valueEur) : <span className="text-muted">—</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="text-xs text-muted text-center py-4">No assets with value</p>
            )}
          </div>
        ))}
      </div>

      {chains.length === 0 ? (
        <p className="text-center text-muted py-8">No chain data available for this scan.</p>
      ) : null}
    </>
  );
}
