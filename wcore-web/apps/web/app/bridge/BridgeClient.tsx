"use client";

import { useEffect, useRef, useState } from "react";
import {
  buildOutboundLinks,
  parseBridgeAmount,
  type BridgeChain,
  type BridgeChainsResponse,
  type BridgeProviderResult,
  type BridgeQuoteRequest,
  type BridgeToken,
  type OutboundLink,
} from "@wcore/shared";

import { getApiUrl } from "../../lib/api";
import { formatReceived, minutesLabel, noKnownRoute, quoteKey, statusMessage, visibleResults } from "../../lib/bridge";
import type { PendingBridge } from "../../lib/bridge-pending";
import { BridgeExecute, BridgeTracker, loadTracked } from "./BridgeExecute";

const PROVIDER_NAMES = { lifi: "LI.FI", relay: "Relay" } as const;
const TERMS = [
  ["LI.FI", "https://li.fi/legal/terms-and-conditions"],
  ["Relay", "https://relay.link/terms"],
  ["Jumper", "https://jumper.xyz/terms-of-business"],
  ["Gas.zip", "https://www.gas.zip/terms-of-service"],
] as const;
const FIELD = "w-full rounded-md border border-border bg-card px-3 py-2 text-sm";

interface Answer {
  key: string;
  results: BridgeProviderResult[];
  error: string | null;
}

/** Token list of one chain, reloaded when the chain changes; a late answer for another chain is ignored. */
function useTokens(chainId: number | null) {
  const [state, setState] = useState<{ chainId: number; tokens: BridgeToken[]; failed: boolean } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (chainId === null) return;
    const abort = new AbortController();
    setState(null);
    fetch(`${getApiUrl()}/api/bridge/tokens?chainId=${chainId}`, { signal: abort.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error("tokens");
        const { tokens } = (await res.json()) as { tokens: BridgeToken[] };
        setState({ chainId, tokens, failed: false });
      })
      .catch(() => {
        if (!abort.signal.aborted) setState({ chainId, tokens: [], failed: true });
      });
    return () => abort.abort();
  }, [chainId, attempt]);
  const current = state?.chainId === chainId ? state : null;
  return { tokens: current?.tokens ?? [], loading: !current, failed: current?.failed ?? false, retry: () => setAttempt((n) => n + 1) };
}

function ChainPicker({ label, chains, value, onChange }: { label: string; chains: BridgeChain[]; value: number | null; onChange: (id: number) => void }) {
  const [search, setSearch] = useState("");
  const needle = search.trim().toLowerCase();
  const matches = chains.filter((c) => !needle || c.name.toLowerCase().includes(needle) || String(c.chainId) === needle);
  const selected = chains.find((c) => c.chainId === value);
  const options = selected && !matches.includes(selected) ? [selected, ...matches] : matches;
  return (
    <div className="space-y-2">
      <div className="text-sm font-medium">{label}</div>
      <input
        className={FIELD}
        placeholder="Search chain"
        aria-label={`${label} chain search`}
        value={search}
        onChange={(e) => {
          setSearch(e.target.value);
          const first = chains.find((c) => c.name.toLowerCase() === e.target.value.trim().toLowerCase());
          if (first) onChange(first.chainId);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && matches[0]) onChange(matches[0].chainId);
        }}
      />
      <select className={FIELD} aria-label={`${label} chain`} value={value ?? ""} onChange={(e) => onChange(Number(e.target.value))}>
        {options.map((c) => (
          <option key={c.chainId} value={c.chainId}>
            {c.name}
          </option>
        ))}
      </select>
    </div>
  );
}

function TokenSelect({ label, list, value, onChange }: { label: string; list: ReturnType<typeof useTokens>; value: string; onChange: (address: string) => void }) {
  if (list.loading) return <p className="text-sm text-muted">Loading tokens…</p>;
  if (list.failed) {
    return (
      <p className="text-sm text-muted">
        Token list unavailable.{" "}
        <button type="button" className="underline" onClick={list.retry}>
          Retry
        </button>
      </p>
    );
  }
  if (!list.tokens.length) return <p className="text-sm text-muted">No token list for this chain</p>;
  return (
    <select className={FIELD} aria-label={`${label} token`} value={value} onChange={(e) => onChange(e.target.value)}>
      {list.tokens.map((t) => (
        <option key={t.address} value={t.address}>
          {t.symbol}
          {t.native ? " (native)" : ""}
        </option>
      ))}
    </select>
  );
}

/** What the lot 2 button needs; absent while execution is off (nothing extra is shown then). */
interface Exec {
  request: BridgeQuoteRequest;
  fromToken: BridgeToken;
  amountText: string;
  links: OutboundLink[];
  onTracked: (entries: PendingBridge[]) => void;
}

function Results({ results, token, exec }: { results: BridgeProviderResult[]; token: BridgeToken; exec: Exec | null }) {
  return (
    <div className="space-y-3">
      {results.map((r) => (
        <div key={r.provider} className="rounded-lg border border-border bg-card p-3">
          <div className="font-semibold">{PROVIDER_NAMES[r.provider]}</div>
          {r.status !== "ok" && <p className="text-sm text-muted">{statusMessage(r.status)}</p>}
          {r.routes.map((route) => (
            <div key={route.routeId} className="mt-2 border-t border-border pt-2 text-sm">
              <div>
                You receive about <span className="font-semibold">{formatReceived(route.toAmountRaw, token.decimals)} {token.symbol}</span>
              </div>
              <div className="text-xs text-muted">
                Minimum {formatReceived(route.toAmountMinRaw, token.decimals)} {token.symbol} · via {route.tool} · {minutesLabel(route.etaSec)}
                {route.gasUsd !== null && ` · gas ~$${route.gasUsd}`}
              </div>
              {route.fees.length > 0 && (
                <ul className="text-xs text-muted">
                  {route.fees.map((fee, i) => (
                    <li key={`${fee.label}-${i}`}>
                      {fee.label}: {fee.amountUsd === null ? "unknown" : `$${fee.amountUsd}`}
                      {fee.included !== null && (fee.included ? " (included)" : " (extra)")}
                    </li>
                  ))}
                </ul>
              )}
              {exec && r.provider === "relay" && (
                <BridgeExecute
                  provider={r.provider}
                  tool={route.tool}
                  request={exec.request}
                  fromToken={exec.fromToken}
                  toToken={token}
                  amountText={exec.amountText}
                  links={exec.links}
                  onTracked={exec.onTracked}
                />
              )}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

export function BridgeClient() {
  const [coverage, setCoverage] = useState<BridgeChainsResponse | null>(null);
  const [coverageFailed, setCoverageFailed] = useState(false);
  const [fromId, setFromId] = useState<number | null>(null);
  const [toId, setToId] = useState<number | null>(null);
  const [fromPick, setFromPick] = useState("");
  const [toPick, setToPick] = useState("");
  const [amount, setAmount] = useState("");
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const latest = useRef(0);
  // Lot 2 is switched on by the API, never by the build: the kill switch needs no deployment of the site.
  const [executionEnabled, setExecutionEnabled] = useState(false);
  const [tracked, setTracked] = useState<PendingBridge[]>([]);

  useEffect(() => {
    const abort = new AbortController();
    fetch(`${getApiUrl()}/api/bridge/config`, { signal: abort.signal })
      .then(async (res) => {
        if (!res.ok) return;
        const body = (await res.json()) as { executionEnabled?: unknown };
        setExecutionEnabled(body.executionEnabled === true);
        if (body.executionEnabled === true) setTracked(loadTracked());
      })
      .catch(() => {});
    return () => abort.abort();
  }, []);

  useEffect(() => {
    const abort = new AbortController();
    fetch(`${getApiUrl()}/api/bridge/chains`, { signal: abort.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error("chains");
        const body = (await res.json()) as BridgeChainsResponse;
        body.chains.sort((x, y) => x.name.localeCompare(y.name));
        setCoverage(body);
        const has = (id: number) => (body.chains.some((c) => c.chainId === id) ? id : (body.chains[0]?.chainId ?? null));
        setFromId(has(1));
        setToId(has(8453));
      })
      .catch(() => {
        if (!abort.signal.aborted) setCoverageFailed(true);
      });
    return () => abort.abort();
  }, []);

  const fromTokens = useTokens(fromId);
  const toTokens = useTokens(toId);
  const chains = coverage?.chains ?? [];
  const from = chains.find((c) => c.chainId === fromId);
  const to = chains.find((c) => c.chainId === toId);
  const fromToken = fromTokens.tokens.find((t) => t.address === fromPick) ?? fromTokens.tokens[0];
  const toToken = toTokens.tokens.find((t) => t.address === toPick) ?? toTokens.tokens.find((t) => t.symbol === fromToken?.symbol) ?? toTokens.tokens[0];
  const amountRaw = fromToken ? parseBridgeAmount(amount, fromToken.decimals) : null;
  const request: BridgeQuoteRequest | null =
    from && to && from !== to && fromToken && toToken && amountRaw
      ? { fromChainId: from.chainId, toChainId: to.chainId, fromToken: fromToken.address, toToken: toToken.address, amountRaw }
      : null;
  const results = visibleResults(request, answer);
  const error = request && answer?.key === quoteKey(request) ? answer.error : null;
  const loading = request !== null && pendingKey === quoteKey(request);
  const links = from && to && from !== to ? buildOutboundLinks(from, to) : [];

  async function quote() {
    if (!request) return;
    const key = quoteKey(request);
    const mine = ++latest.current;
    setPendingKey(key);
    setAnswer(null);
    let next: Answer;
    try {
      const res = await fetch(`${getApiUrl()}/api/bridge/quotes`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request) });
      if (!res.ok) next = { key, results: [], error: statusMessage(res.status === 429 ? "quota" : "unavailable") };
      else next = { key, results: ((await res.json()) as { results: BridgeProviderResult[] }).results, error: null };
    } catch {
      next = { key, results: [], error: statusMessage("unavailable") };
    }
    if (mine !== latest.current) return;
    setAnswer(next);
    setPendingKey(null);
  }

  return (
    <main className="mx-auto max-w-3xl px-4 py-6">
      <h1 className="text-2xl font-bold">Bridge</h1>
      <p className="mb-6 text-sm text-muted">
        {executionEnabled
          ? "Find a way between two chains and run it from your wallet. You sign every transaction yourself; WCORE never holds your funds or keys."
          : "Find a way between two chains. Quotes only: nothing is signed here."}
      </p>

      {coverageFailed && <p className="text-sm text-muted">Chain list unavailable. Reload the page to try again.</p>}
      {!coverage && !coverageFailed && <p className="text-sm text-muted">Loading chains…</p>}

      {coverage && (
        <div className="space-y-4">
          {coverage.stale.length > 0 && <p className="text-xs text-muted">Provider list may be outdated</p>}
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <ChainPicker label="From" chains={chains} value={fromId} onChange={(id) => { setFromId(id); setFromPick(""); }} />
              <TokenSelect label="From" list={fromTokens} value={fromToken?.address ?? ""} onChange={setFromPick} />
            </div>
            <div className="space-y-2">
              <ChainPicker label="To" chains={chains} value={toId} onChange={(id) => { setToId(id); setToPick(""); }} />
              <TokenSelect label="To" list={toTokens} value={toToken?.address ?? ""} onChange={setToPick} />
            </div>
          </div>

          <div className="space-y-1">
            <input className={FIELD} inputMode="decimal" placeholder="Amount" aria-label="Amount" value={amount} onChange={(e) => setAmount(e.target.value)} />
            {amount && fromToken && !amountRaw && <p className="text-xs text-muted">Enter a positive amount with a dot and at most {fromToken.decimals} decimals</p>}
            {from && from === to && <p className="text-xs text-muted">Choose two different chains</p>}
          </div>

          <button type="button" className="rounded-md border border-border px-4 py-2 text-sm font-semibold disabled:opacity-50" disabled={!request || loading} onClick={quote}>
            {loading ? "Getting quotes…" : "Get quotes"}
          </button>

          {error && <p className="text-sm text-muted">{error}</p>}
          {toToken && results.length > 0 && (
            <Results
              results={results}
              token={toToken}
              exec={executionEnabled && request && fromToken ? { request, fromToken, amountText: amount.trim(), links, onTracked: setTracked } : null}
            />
          )}

          {from && to && from !== to && noKnownRoute(links.length, coverage.stale, results) && <p className="text-sm">No known route for this pair</p>}
          {executionEnabled && <BridgeTracker entries={tracked} />}
          {links.length > 0 && (
            <div>
              <h2 className="mb-2 font-semibold">Other ways</h2>
              <ul className="space-y-2">
                {links.map((l) => (
                  <li key={l.kind}>
                    <a className="underline" href={l.url} target="_blank" rel="noopener noreferrer">
                      {l.label}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      <p className="mt-6 text-xs text-muted">
        Quotes come from third-party services. Using them or following an outbound link is subject to their terms.{" "}
        {executionEnabled
          ? "Running a route here sends your transaction to the provider's contract: their terms apply, and any WCORE fee is shown in the summary before you sign."
          : "WCORE adds no fee and asks for no signature on this page."}{" "}
        {TERMS.map(([name, url]) => (
          <a key={name} className="mr-2 underline" href={url} target="_blank" rel="noopener noreferrer">
            {name} terms
          </a>
        ))}
      </p>
    </main>
  );
}
