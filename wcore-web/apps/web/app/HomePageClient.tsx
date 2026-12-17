"use client";
import { ArrowLeftRight, ArrowRight, ArrowUpRight, ChevronDown, ChevronUp, List } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { cexFetch } from "@/lib/cex-api";

import { useState, useCallback, useEffect, useRef, type FormEvent } from "react";
import { useAccount } from "wagmi";
import { useRouter, useSearchParams } from "next/navigation";
import { ChainSelector, useChainList } from "@/components/ChainSelector";
import { MyGroups } from "@/components/MyGroups";
import { useWallet } from "@/components/ConnectButton";
import { WalletManager, type WalletManagerProps } from "@/components/WalletManager";
import { usePreferences } from "@/components/PreferencesProvider";
import { DEFAULT_CHAINS } from "@/lib/defaults";
import { buildCexWalletListItem, parseCexWalletAddress, shouldApplyCexWalletRequest, type CexProvider, type CexWalletListItem } from "@/lib/cex-display";
import { readLinkedWallets, writeLinkedWallets } from "@/lib/linked-wallet-storage";
import { bucketChainCount, bucketWalletCount, normalizeCampaign, trackFunnelEvent } from "@/lib/funnel-analytics";
import type { CoverageStats } from "@/lib/coverage";

function detectVmType(addr: string): string {
  if (/^0x[0-9a-fA-F]{40}$/.test(addr)) return "EVM";
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr)) return "SVM";
  if (/^[a-z]{1,32}1[a-z0-9]{38,58}$/.test(addr)) return "COSMOS";
  if (/^(EQ|UQ|Ef|Uf)[A-Za-z0-9_-]{40,60}$/.test(addr)) return "TON";
  if (/^-?[0-9]+:[a-fA-F0-9]{64}$/.test(addr)) return "TON";
  return "EVM";
}

import dynamic from "next/dynamic";

const WelcomeModal = dynamic(() => import("@/components/WelcomeModal").then(m => ({ default: m.WelcomeModal })), { ssr: false });

interface CexAccountApi {
  id: string;
  provider: CexProvider;
  label: string | null;
  holdings: Array<{ valueEur: number | null }>;
}

function cexAccountTotal(account: CexAccountApi): number {
  return Math.round(account.holdings.reduce((sum, h) => sum + (h.valueEur ?? 0), 0) * 100) / 100;
}

export function HomePageClient({ coverage }: { coverage: CoverageStats }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const campaign = normalizeCampaign(searchParams.get("campaign"));
  const { address: connectedAddress, authStep } = useWallet();
  const authenticatedCexAddress = authStep === "authenticated" ? connectedAddress : null;
  const { isConnected } = useAccount();
  const { formatValue, t } = usePreferences();
  const [address, setAddress] = useState("");
  const [addressLabel, setAddressLabel] = useState("");
  const [chains, setChains] = useState<string[]>([...DEFAULT_CHAINS]);
  const [deepScan] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [linkedWallets, setLinkedWallets] = useState<WalletManagerProps["wallets"]>([]);
  const [cexWallets, setCexWallets] = useState<CexWalletListItem[]>([]);
  const [recentScans, setRecentScans] = useState<Array<{ totalEur: number; chains: string[]; tokenCount: number; createdAt: string }>>([]);
  const [scansLeft, setScansLeft] = useState<number | null>(null);
  const [referralCode, setReferralCode] = useState<string | null>(null);
  const [showWelcome, setShowWelcome] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  // Perimetre du scan toujours visible, meme options repliees : combien de chaines, lesquelles, et si c est la selection par defaut.
  const chainList = useChainList();
  const isDefaultSelection = chains.length === DEFAULT_CHAINS.length && DEFAULT_CHAINS.every((key) => chains.includes(key));
  const chainNames = chains.map((key) => chainList.find((c) => c.key === key)?.name).filter((name): name is string => Boolean(name));
  const scopeNames = chainNames.length === 0
    ? ""
    : chainNames.slice(0, 4).join(", ") + (chains.length > Math.min(chainNames.length, 4) ? ` ${t("homeScopeMore").replace("{k}", String(chains.length - Math.min(chainNames.length, 4)))}` : "");
  const welcomeCheckedRef = useRef(false);
  const landingTrackedRef = useRef(false);
  const cexRequestIdRef = useRef(0);
  const latestCexSessionRef = useRef<string | null>(authenticatedCexAddress?.toLowerCase() ?? null);
  const [, setWelcomeLoading] = useState(true);

  useEffect(() => {
    if (campaign === "unknown" || landingTrackedRef.current) return;
    landingTrackedRef.current = true;
    void trackFunnelEvent({
      event: "campaign_landing_viewed",
      campaign,
      surface: "home",
      variant: "control",
      dimensions: {},
    });
  }, [campaign]);

  useEffect(() => {
    const stored = readLinkedWallets(localStorage, authenticatedCexAddress);
    const next = stored.map((wallet) => ({
      ...wallet,
      chainType: detectVmType(wallet.address),
    }));
    if (authenticatedCexAddress && connectedAddress && !next.some((wallet) => wallet.address.toLowerCase() === connectedAddress.toLowerCase())) {
      next.push({ address: connectedAddress, label: connectedAddress.slice(0, 10), chainType: detectVmType(connectedAddress) });
    }
    setLinkedWallets(next);
  }, [authenticatedCexAddress, connectedAddress]);

  // Show welcome modal on first wallet connection (DB-backed, cross-device)
  useEffect(() => {
    if (welcomeCheckedRef.current || !isConnected || authStep !== "authenticated") return;
    welcomeCheckedRef.current = true;
    apiFetch("/api/auth/me")
      .then(r => r.json())
      .then((d: { referralCode?: string; welcomeCompleted?: boolean }) => {
        if (d.referralCode) setReferralCode(d.referralCode);
        if (d.welcomeCompleted === false) setShowWelcome(true);
      })
      .catch(() => {})
      .finally(() => setWelcomeLoading(false));
  }, [isConnected, authStep]);

  useEffect(() => {
    if (connectedAddress) {
      const vm = detectVmType(connectedAddress);
      const key = vm === "EVM" || vm === "TON" ? connectedAddress : connectedAddress;
      setAddress(connectedAddress);
      setLinkedWallets((prev) => {
        const existing = prev.find((w) => w.address.toLowerCase() === key.toLowerCase());
        if (existing) {
          if (existing.label === "🔗 Connected" || existing.label === "Connected") {
            const cleaned = prev.map((w) => w.address.toLowerCase() === key.toLowerCase() ? { ...w, label: key.slice(0, 10) } : w);
            writeLinkedWallets(localStorage, authenticatedCexAddress, cleaned.map(w => ({ address: w.address as string, label: w.label })));
            return cleaned;
          }
          return prev;
        }
        let savedLabel = key.slice(0, 10);
        try {
          const parsed = readLinkedWallets(localStorage, authenticatedCexAddress);
          if (parsed.length) {
            const saved = parsed.find((w) => w.address.toLowerCase() === key.toLowerCase());
            if (saved?.label && saved.label !== "🔗 Connected" && saved.label !== "Connected") {
              savedLabel = saved.label;
            }
          }
        } catch { /* ignore */ }
        return [...prev, { address: key, label: savedLabel, chainType: vm }];
      });
    }
  }, [connectedAddress, authenticatedCexAddress]);

  const loadCexWallets = useCallback(async () => {
    const requestSessionKey = authenticatedCexAddress?.toLowerCase();
    if (!requestSessionKey) { setCexWallets([]); return; }
    const requestId = ++cexRequestIdRef.current;
    const canApply = () => shouldApplyCexWalletRequest(
      latestCexSessionRef.current,
      requestSessionKey,
      requestId,
      cexRequestIdRef.current,
    );
    try {
      const res = await cexFetch("/api/cex/accounts");
      if (!res.ok) { if (canApply()) setCexWallets([]); return; }
      const data = await res.json() as { accounts?: CexAccountApi[] };
      if (!canApply()) return;
      setCexWallets((data.accounts ?? []).map((account) => buildCexWalletListItem({
        id: account.id,
        provider: account.provider,
        label: account.label,
        totalEur: cexAccountTotal(account),
      })));
    } catch (_e) {
      console.error("Failed to load CEX wallets:", _e);
      if (canApply()) setCexWallets([]);
    }
  }, [authenticatedCexAddress]);

  useEffect(() => {
    latestCexSessionRef.current = authenticatedCexAddress?.toLowerCase() ?? null;
    cexRequestIdRef.current += 1;
    if (!authenticatedCexAddress) setCexWallets([]);
    void loadCexWallets();
  }, [authenticatedCexAddress, loadCexWallets]);

  useEffect(() => {
    const handler = () => { void loadCexWallets(); };
    window.addEventListener("wcore-cex-updated", handler);
    return () => window.removeEventListener("wcore-cex-updated", handler);
  }, [loadCexWallets]);

  useEffect(() => {
    if (!authenticatedCexAddress) {
      setRecentScans([]);
      setScansLeft(null);
      return;
    }
    const controller = new AbortController();
    const requestOwner = authenticatedCexAddress.toLowerCase();
    Promise.all([
      apiFetch("/api/me/profile", { signal: controller.signal }),
      apiFetch("/api/wallets", { signal: controller.signal }),
      apiFetch("/api/me/plan", { signal: controller.signal }),
    ]).then(async ([profRes, walletsRes, planRes]) => {
      const profData = await profRes.json() as { recentScans?: Array<{ totalEur: number; chains: string[]; tokenCount: number; createdAt: string }> };
      const walletsData = await walletsRes.json() as { wallets?: Array<{ id: string; address: string; label: string | null }> };
      if (controller.signal.aborted || latestCexSessionRef.current !== requestOwner) return;
      if (profData.recentScans) setRecentScans(profData.recentScans.slice(0, 5));
      const planData = await planRes.json() as { scansRemainingToday?: number };
      if (typeof planData.scansRemainingToday === "number") setScansLeft(planData.scansRemainingToday);
      if (walletsData.wallets?.length) {
        const fromApi = walletsData.wallets.map((w) => {
          const vm = detectVmType(w.address);
          return { address: vm === "EVM" || vm === "TON" ? w.address : w.address, label: w.label ?? w.address.slice(0, 10), chainType: vm as "EVM" | "SVM" | "COSMOS" | "TON" };
        });
        setLinkedWallets((prev) => {
          if (latestCexSessionRef.current !== requestOwner) return prev;
          const apiAddrs = new Set(fromApi.map((w) => w.address.toLowerCase()));
          const localOnly = prev.filter((w) => !apiAddrs.has(w.address.toLowerCase()));
          const merged = [...fromApi, ...localOnly];
          writeLinkedWallets(localStorage, requestOwner, merged.map(w => ({ address: w.address, label: w.label })));
          return merged;
        });
      }
    }).catch((_e) => { if (!controller.signal.aborted) console.error("Failed to load profile/wallets/plan:", _e); });
    return () => controller.abort();
  }, [authenticatedCexAddress]);

  const handleChainsChange = useCallback((newChains: string[]) => setChains(newChains), []);

  function addWallet(addr: string, label: string) {
    const vm = detectVmType(addr);
    const key = vm === "EVM" ? addr.toLowerCase() : addr;
    if (linkedWallets.some((w) => w.address === key)) return;
    const updated = [...linkedWallets, { address: key, label, chainType: vm }];
    setLinkedWallets(updated);
    writeLinkedWallets(localStorage, authenticatedCexAddress, updated.map(w => ({ address: w.address, label: w.label })));
      apiFetch("/api/wallets", {
        method: "POST",
        body: JSON.stringify({ address: addr, label: label || null, mode: "view_only" }),
      }).catch(() => {});
  }

  function removeWallet(addr: string) {
    const cex = parseCexWalletAddress(addr);
    if (cex) {
      apiFetch(`/api/cex/accounts/${cex.id}`, { method: "DELETE" })
        .then((res) => {
          if (!res.ok) throw new Error("Delete failed");
          setCexWallets((prev) => prev.filter((w) => w.cexId !== cex.id));
          window.dispatchEvent(new Event("wcore-cex-updated"));
        })
        .catch((_e) => { console.error("Failed to delete CEX wallet:", _e); });
      return;
    }
    const updated = linkedWallets.filter((w) => w.address !== addr);
    setLinkedWallets(updated);
    writeLinkedWallets(localStorage, authenticatedCexAddress, updated.map(w => ({ address: w.address, label: w.label })));
  }

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const targets: string[] = [];
    const seen = new Set<string>();
    if (connectedAddress) { const k = connectedAddress.toLowerCase(); targets.push(k); seen.add(k); }
    for (const w of linkedWallets.filter((wallet) => !wallet.isCex)) {
      const key = w.address;
      if (!seen.has(key.toLowerCase())) { targets.push(key); seen.add(key.toLowerCase()); }
    }
    const manualAddr = address.trim();
    if (manualAddr) {
      const vm = detectVmType(manualAddr);
      const key = vm === "EVM" ? manualAddr.toLowerCase() : manualAddr;
      if (!seen.has(key.toLowerCase())) { targets.push(key); seen.add(key.toLowerCase()); }
    }
    if (targets.length === 0) {
      setError("Enter an address or connect a wallet.");
      return;
    }
    if (!chains.length) {
      setError("Select at least one chain.");
      return;
    }
    setError(null);
    const encoded = encodeURIComponent(targets.join(","));
    const onChainLinkedWallets = linkedWallets.filter((wallet) => !wallet.isCex);
    const linkedParam = encodeURIComponent(onChainLinkedWallets.map((w) => w.address).join(","));
    const labelsParts = onChainLinkedWallets.map((w) => w.address.toLowerCase() + "=" + encodeURIComponent(w.label));
    const manualLabel = addressLabel.trim();
    if (manualAddr && manualLabel) {
      const vm = detectVmType(manualAddr);
      const key = vm === "EVM" ? manualAddr.toLowerCase() : manualAddr;
      if (!labelsParts.some(p => p.startsWith(key.toLowerCase() + "=")) && !linkedWallets.some(w => w.address.toLowerCase() === key.toLowerCase())) {
        labelsParts.push(key + "=" + encodeURIComponent(manualLabel));
      }
    }
    const labelsParam = labelsParts.length > 0 ? "&labels=" + labelsParts.join(",") : "";
    void trackFunnelEvent({
      event: "scan_started",
      campaign,
      surface: "home",
      variant: "control",
      dimensions: {
        walletCount: bucketWalletCount(targets.length),
        chainCount: bucketChainCount(chains.length),
        authState: authStep === "authenticated" ? "authenticated" : authStep === "ready" ? "ready" : "anonymous",
        scanMode: deepScan ? "deep" : "standard",
      },
    });
    router.push(`/wallet/${encoded}?chains=${chains.join(",")}&deep=${deepScan ? "1" : "0"}${linkedParam ? `&linked=${linkedParam}` : ""}${labelsParam}&campaign=${campaign}`);
  }

  return (
    <>
      <section className="rounded-2xl border border-border bg-card p-6 sm:p-8">
        <p className="text-center text-sm text-muted mb-4">{t("homePaste")}</p>

        <form onSubmit={onSubmit} className="space-y-4">
          {connectedAddress ? (
            <div className="rounded-lg border border-accent/20 bg-accent/5 px-3 py-2 flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-accent" />
              <span className="text-xs text-accent font-medium">
                {(() => {
                  const vm = detectVmType(connectedAddress);
                  const key = vm === "EVM" ? connectedAddress.toLowerCase() : connectedAddress;
                  const found = linkedWallets.find((w) => w.address.toLowerCase() === key.toLowerCase());
                  return found?.label || connectedAddress.slice(0, 10);
                })()}
              </span>
              <span className="text-xs text-muted font-mono truncate">{connectedAddress}</span>
            </div>
          ) : null}

          <div className="flex gap-2 flex-wrap sm:flex-nowrap">
            <input
              id="address"
              aria-label={t("homeAddressAria")}
              type="text"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              placeholder="0x... / cosmos1... / Solana base58 / TON (EQ...)"
              className="w-full sm:flex-1 sm:w-auto min-w-0 rounded-xl border border-border bg-bg px-5 py-4 text-fg text-base outline-none focus:border-accent focus:ring-2 focus:ring-accent/40 placeholder:text-muted"
              autoComplete="off"
              spellCheck={false}
            />
            <input
              type="text"
              aria-label={t("homeLabelAria")}
              value={addressLabel}
              onChange={(e) => setAddressLabel(e.target.value)}
              placeholder={t("homeLabelPlaceholder")}
              className="flex-1 sm:flex-none sm:w-36 min-w-0 rounded-xl border border-border bg-bg px-3 py-4 text-fg text-sm outline-none focus:border-accent focus:ring-2 focus:ring-accent/40 placeholder:text-muted"
              autoComplete="off"
            />
            <button type="submit" className="rounded-xl bg-accent px-8 py-4 font-bold text-bg hover:opacity-90 transition shrink-0 text-base disabled:opacity-60">
              {t("homeScan")}
            </button>
          </div>

          {error ? <p className="text-sm text-red-400 text-center">{error}</p> : null}

          <div className="flex flex-col gap-3 rounded-lg border border-accent/30 bg-accent/5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <p className="text-sm font-semibold text-fg">
                {t("homeScopeTitle").replace("{n}", String(chains.length)).replace("{total}", String(coverage.chainConfigCount))}
                <span className="ml-2 font-normal text-muted">· {isDefaultSelection ? t("homeScopeDefault") : t("homeScopeCustom")}</span>
              </p>
              <p className="mt-0.5 min-h-[1rem] truncate text-xs text-muted">{scopeNames}</p>
            </div>
            <button
              type="button"
              onClick={() => setShowAdvanced(!showAdvanced)}
              aria-expanded={showAdvanced}
              aria-controls={showAdvanced ? "scan-options" : undefined}
              className="inline-flex items-center gap-1 shrink-0 rounded-lg border border-accent/30 px-3 py-1.5 text-xs font-medium text-accent transition hover:bg-accent/10"
            >
              {showAdvanced ? <ChevronUp className="inline-block h-3.5 w-3.5 shrink-0" aria-hidden="true" /> : <ChevronDown className="inline-block h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
              {showAdvanced ? t("homeScopeHide") : t("homeScopeEdit")}
            </button>
          </div>

          <div className="flex items-center justify-center gap-4 text-xs text-muted">

            {scansLeft != null ? (
              <span>{scansLeft} {t("homeScansLeft")}</span>
            ) : null}
          </div>

          {showAdvanced ? (
            <div id="scan-options" className="space-y-4 pt-2 border-t border-border/50">
              <ChainSelector selected={chains} onChange={handleChainsChange} />
              <div className="space-y-1.5">
                <label className="text-xs text-muted">{t("homeAddWallet")}</label>
                <WalletManager wallets={[...linkedWallets, ...cexWallets]} onAdd={addWallet} onRemove={removeWallet} connectedAddress={connectedAddress} />
              </div>
            </div>
          ) : null}
        </form>
      </section>

      <MyGroups chains={chains} onExplore={(href) => router.push(href)} />

      {recentScans.length > 0 ? (
        <div className="mt-10 rounded-lg border border-border bg-card p-5">
          <p className="mb-3 text-xs font-semibold uppercase tracking-wider text-muted">{t("recentScans")}</p>
          <div className="space-y-2">
            {recentScans.map((s, i) => (
              <div key={i} className="flex items-center justify-between rounded border border-border/60 bg-bg/30 px-3 py-2 text-sm">
                <span className="text-muted text-xs">{new Date(s.createdAt).toLocaleDateString()}</span>
                <span className="text-xs">{t("recentScansCount").replace("{c}", String(s.chains.length)).replace("{t}", String(s.tokenCount))}</span>
                <span className="font-mono text-sm font-semibold">{formatValue(s.totalEur)}</span>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      <div className="mt-10 grid gap-x-8 gap-y-6 lg:grid-cols-[1.4fr_1fr]" aria-label={t("homeToolsAria")}>
        <div className="border-t border-border py-5">
          <ArrowUpRight aria-hidden="true" className="mb-2 block h-5 w-5 shrink-0 text-accent" />
          <h3 className="text-sm font-semibold mb-1">{t("homeTrackTitle").replace("{n}", String(coverage.chainConfigCount))}</h3>
          <p className="text-xs text-muted leading-relaxed">
            {t("homeTrackBody")}
          </p>
        </div>
        <div className="border-t border-border py-5">
          <ArrowLeftRight aria-hidden="true" className="mb-2 block h-5 w-5 shrink-0 text-accent" />
          <h3 className="text-sm font-semibold mb-1">{t("homeDefi")}</h3>
          <p className="text-xs text-muted leading-relaxed">
            {t("homeDefiBody")}
          </p>
        </div>
        <div className="border-t border-border py-5">
          <List aria-hidden="true" className="mb-2 block h-5 w-5 shrink-0 text-accent" />
          <h3 className="text-sm font-semibold mb-1">{t("homeCexTitle")}</h3>
          <p className="text-xs text-muted leading-relaxed">
            {t("homeCexBody")}
          </p>
        </div>
        <div className="border-t border-border py-5">
          <ArrowRight aria-hidden="true" className="mb-2 block h-5 w-5 shrink-0 text-accent" />
          <h3 className="text-sm font-semibold mb-1">{t("homeGmTitle")}</h3>
          <p className="text-xs text-muted leading-relaxed">
            {t("homeGmBody").replace("{n}", String(coverage.gmEnabledChainCount))}
          </p>
        </div>
      </div>

      {showWelcome ? (
        <WelcomeModal coverage={coverage} referralCode={referralCode} onClose={() => setShowWelcome(false)} />
      ) : null}
    </>
  );
}
