"use client";

import { useEffect, useRef, useState } from "react";
import { pinnedContract, sameNativeAsset, type BridgeProviderId, type BridgeQuoteRequest, type BridgeStatusResponse, type BridgeToken, type OutboundLink, type PreparedBridge } from "@wcore/shared";

import { getApiUrl } from "../../lib/api";
import { explorerAddressUrl, explorerTxUrl, formatReceived, isFinalState, minutesLabel, shortAddress, stateLabel, statusQuery } from "../../lib/bridge";
import { describeReasons, executeBridge } from "../../lib/bridge-exec";
import { addPending, loadPending, type PendingBridge } from "../../lib/bridge-pending";
import { useBridgeWallet } from "../../hooks/useBridgeWallet";

const BUTTON = "rounded-md border border-border px-3 py-1.5 text-sm font-semibold disabled:opacity-50";
const PROVIDER_NAMES = { lifi: "LI.FI", relay: "Relay" } as const;
const CANNOT: Record<string, string> = {
  unsupported: "This route cannot be run from WCORE",
  disabled: "This provider is not enabled yet",
  no_route: "No executable route for this pair and amount",
  unavailable: "Provider unavailable, try again",
  quota: "Quote limit reached, try again later",
};

/** The kill switch, read from the API each time a signature is about to be asked. Unreadable means off. */
async function readExecutionFlag(): Promise<boolean> {
  const res = await fetch(`${getApiUrl()}/api/bridge/config`, { cache: "no-store", signal: AbortSignal.timeout(5000) });
  if (!res.ok) return false;
  return ((await res.json()) as { executionEnabled?: unknown }).executionEnabled === true;
}

/** One signature flow at a time for the whole page: a flow that outlives its screen (new quote) keeps the lock until it ends. */
let signingActive = false;
const BUSY = "Another bridge is still waiting for your wallet: finish or cancel it there first";

type Phase =
  | { kind: "idle" }
  | { kind: "preparing" }
  | { kind: "summary"; prepared: PreparedBridge; notice?: string }
  | { kind: "running"; text: string }
  | { kind: "blocked"; reasons: string[]; note?: string; txHash?: string }
  | { kind: "sent"; txHash: string; confirmed: boolean };

interface Props {
  provider: BridgeProviderId;
  tool: string;
  request: BridgeQuoteRequest;
  fromToken: BridgeToken;
  toToken: BridgeToken;
  amountText: string;
  links: OutboundLink[];
  onTracked: (entries: PendingBridge[]) => void;
}

/** The contract behind a ticker, in full, with a warning when WCORE does not know it. */
function TokenContract({ token, base }: { token: BridgeToken; base: Parameters<typeof explorerAddressUrl>[0] }) {
  if (token.native) return null;
  const url = explorerAddressUrl(base, token.address);
  return (
    <span className="mt-1 block break-all text-muted">
      Token contract {url ? <a className="underline" href={url} target="_blank" rel="noopener noreferrer">{token.address}</a> : token.address}
      {!token.verified && <span className="block font-semibold">WCORE does not know this contract: check it before you sign.</span>}
    </span>
  );
}

async function askPrepare(props: Props, user: string): Promise<{ prepared: PreparedBridge } | { blocked: string[] }> {
  try {
    const res = await fetch(`${getApiUrl()}/api/bridge/prepare`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: props.provider, tool: props.tool, ...props.request, user }),
    });
    if (res.status === 404) return { blocked: ["Bridging from WCORE is not available right now"] };
    if (res.status === 429) return { blocked: [CANNOT.quota!] };
    if (!res.ok) return { blocked: [CANNOT.unavailable!] };
    const body = (await res.json()) as { status: string; prepared?: PreparedBridge; reasons?: Array<{ message: string }> };
    if (body.status === "ok" && body.prepared) return { prepared: body.prepared };
    if (body.status === "refused") return { blocked: (body.reasons ?? []).map((r) => r.message) };
    return { blocked: [CANNOT[body.status] ?? CANNOT.unavailable!] };
  } catch {
    return { blocked: [CANNOT.unavailable!] };
  }
}

/** Run a route on wcore.xyz: connect, summary, sign. Anything the checks refuse falls back to the outbound links. */
export function BridgeExecute(props: Props) {
  const { provider, request, fromToken, toToken, amountText, links, onTracked } = props;
  const wallet = useBridgeWallet();
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const current = useRef(0);
  // The minimum the user accepted by ticking the box in the summary: nothing else can supply a confirmation.
  const [acceptedMin, setAcceptedMin] = useState<string | null>(null);

  // A new route or pair: whatever was prepared for another one is forgotten.
  const routeKey = [provider, props.tool, request.fromChainId, request.toChainId, request.fromToken, request.toToken, request.amountRaw].join("|");
  useEffect(() => {
    current.current += 1;
    setAcceptedMin(null);
    setPhase({ kind: "idle" });
  }, [routeKey]);

  if (!wallet.executableChainIds.has(request.fromChainId)) return <p className="mt-2 text-xs text-muted">Not available from WCORE on this departure chain yet: use the links below.</p>;
  if (!wallet.address) {
    return (
      <button type="button" className={`${BUTTON} mt-2`} onClick={wallet.openPicker}>
        Connect wallet to bridge here
      </button>
    );
  }
  const user = wallet.address;
  const links_ = links.length > 0 && (
    <ul className="mt-1 space-y-1 text-sm">
      {links.map((l) => (
        <li key={l.kind}>
          <a className="underline" href={l.url} target="_blank" rel="noopener noreferrer">
            {l.label}
          </a>
        </li>
      ))}
    </ul>
  );

  async function prepare() {
    if (signingActive) return setPhase({ kind: "blocked", reasons: [BUSY] });
    const mine = ++current.current;
    // A new quote never inherits the box ticked for a previous one.
    setAcceptedMin(null);
    setPhase({ kind: "preparing" });
    const out = await askPrepare(props, user);
    if (mine !== current.current) return;
    setPhase("blocked" in out ? { kind: "blocked", reasons: out.blocked } : { kind: "summary", prepared: out.prepared });
  }

  async function confirm(shown: PreparedBridge) {
    if (signingActive) return setPhase({ kind: "blocked", reasons: [BUSY] });
    signingActive = true;
    try {
      await run(shown);
    } finally {
      signingActive = false;
    }
  }

  async function run(shown: PreparedBridge) {
    const accepted = acceptedMin === shown.toAmountMinRaw;
    if (!accepted && !sameNativeAsset(request)) return;
    const port = wallet.buildPort(request.fromChainId);
    if (!port) return;
    const mine = ++current.current;
    let prepared = shown;
    let sentHash: string | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      setPhase({ kind: "running", text: "Confirm in your wallet…" });
      const out = await executeBridge({
        prepared,
        request,
        port,
        executableChainIds: wallet.executableChainIds,
        confirmedMinRaw: accepted || sameNativeAsset(request) ? shown.toAmountMinRaw : null,
        readFlag: readExecutionFlag,
        onEvent: (event) => {
          if (event.type === "sent" && event.hash) {
            sentHash = event.hash;
            const entry: PendingBridge = {
              provider,
              txHash: event.hash,
              requestId: provider === "relay" ? prepared.requestId : "",
              fromChainId: request.fromChainId,
              toChainId: request.toChainId,
              label: `${amountText} ${fromToken.symbol}`.slice(0, 80),
              at: Date.now(),
            };
            // Tracking does not depend on the screen still being there.
            try {
              onTracked(addPending(window.localStorage, entry));
            } catch {
              // storage refused (private mode, quota): the transaction is sent all the same, only its local tracking is lost
            }
          }
          if (mine !== current.current) return;
          if (event.type === "switching") setPhase({ kind: "running", text: "Switch to the departure chain in your wallet…" });
          if (event.type === "approving") setPhase({ kind: "running", text: "Authorize the exact amount in your wallet…" });
          if (event.type === "sending") setPhase({ kind: "running", text: "Confirm the bridge transaction in your wallet…" });
        },
      });
      if (mine !== current.current) return;
      if (out.ok) {
        setPhase({ kind: "sent", txHash: out.txHash, confirmed: true });
        return;
      }
      // Sent, receipt unreadable: never a success screen, but not a refusal either (the transaction exists and is tracked).
      if (out.stage === "confirm" && out.reasons.length === 1 && out.reasons[0] === "receipt_unreadable" && out.txHash) {
        setPhase({ kind: "sent", txHash: out.txHash, confirmed: false });
        return;
      }
      if (out.reasons.includes("stale") && attempt === 0) {
        // The quote went stale (the wallet took a while): ask again; a lower minimum needs a new confirmation.
        setPhase({ kind: "running", text: "Refreshing the quote…" });
        const again = await askPrepare(props, user);
        if (mine !== current.current) return;
        if ("blocked" in again) return setPhase({ kind: "blocked", reasons: again.blocked });
        if (BigInt(again.prepared.toAmountMinRaw) < BigInt(shown.toAmountMinRaw)) {
          setAcceptedMin(null);
          return setPhase({ kind: "summary", prepared: again.prepared, notice: "The quote was refreshed and the minimum you receive went down. Check it before signing." });
        }
        prepared = again.prepared;
        continue;
      }
      if (out.reasons.length === 1 && out.reasons[0] === "rejected") return setPhase({ kind: "summary", prepared: shown, notice: "Cancelled in your wallet." });
      const note = out.approvalHashes.length > 0 ? "An authorization limited to the exact amount was already sent; nothing else was. You can revoke it in your wallet's token approvals." : undefined;
      // A transaction that was broadcast keeps its hash on screen, whatever happened to it afterwards.
      return setPhase({ kind: "blocked", reasons: describeReasons(out.reasons), note, txHash: out.txHash ?? sentHash });
    }
  }

  if (phase.kind === "idle") {
    return (
      <button type="button" className={`${BUTTON} mt-2`} onClick={prepare}>
        Bridge with WCORE
      </button>
    );
  }
  if (phase.kind === "preparing") return <p className="mt-2 text-sm text-muted">Preparing your transaction…</p>;
  if (phase.kind === "running") return <p className="mt-2 text-sm" role="status">{phase.text}</p>;
  if (phase.kind === "blocked") {
    return (
      <div className="mt-2 rounded-md border border-border p-2 text-sm" role="alert">
        <p className="font-semibold">Not sent from WCORE</p>
        <ul className="list-disc pl-5 text-xs text-muted">
          {phase.reasons.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
        {phase.note && <p className="mt-1 text-xs text-muted">{phase.note}</p>}
        {phase.txHash && (
          <p className="mt-1 break-all text-xs" data-testid="blocked-hash">
            Transaction sent from your wallet: {phase.txHash}{" "}
            {explorerTxUrl(wallet.explorerBase(request.fromChainId), phase.txHash) && (
              <a className="underline" href={explorerTxUrl(wallet.explorerBase(request.fromChainId), phase.txHash)!} target="_blank" rel="noopener noreferrer">
                View transaction
              </a>
            )}
          </p>
        )}
        <p className="mt-1 text-xs">Use one of these instead:</p>
        {links_}
        <button type="button" className={`${BUTTON} mt-2`} onClick={() => setPhase({ kind: "idle" })}>
          Close
        </button>
      </div>
    );
  }
  if (phase.kind === "sent") {
    const url = explorerTxUrl(wallet.explorerBase(request.fromChainId), phase.txHash);
    return (
      <p className="mt-2 text-sm" role="status">
        {phase.confirmed ? "Sent." : "Sent, but WCORE could not read the confirmation yet: check the transaction before doing anything else."} Tracking it below.{" "}
        {url && (
          <a className="underline" href={url} target="_blank" rel="noopener noreferrer">
            View transaction
          </a>
        )}
      </p>
    );
  }

  const p = phase.prepared;
  const contract = pinnedContract(provider, request.fromChainId);
  const contractUrl = contract ? explorerAddressUrl(wallet.explorerBase(request.fromChainId), contract) : null;
  const wcoreFee = p.wcoreFee;
  return (
    <div className="mt-2 space-y-2 rounded-md border border-border p-3 text-sm" aria-label="Bridge summary">
      <div className="font-semibold">Summary</div>
      {phase.notice && <p className="text-xs font-semibold">{phase.notice}</p>}
      <dl className="grid grid-cols-[auto,1fr] gap-x-3 gap-y-1 text-xs">
        <dt className="text-muted">You send</dt>
        <dd>{amountText} {fromToken.symbol} on chain {p.fromChainId}<TokenContract token={fromToken} base={wallet.explorerBase(p.fromChainId)} /></dd>
        <dt className="text-muted">You receive about</dt>
        <dd>{formatReceived(p.toAmountRaw, toToken.decimals)} {toToken.symbol} on chain {p.toChainId}<TokenContract token={toToken} base={wallet.explorerBase(p.toChainId)} /></dd>
        <dt className="text-muted">Minimum received</dt>
        <dd className="font-semibold">
          {formatReceived(p.toAmountMinRaw, toToken.decimals)} {toToken.symbol}
          {!sameNativeAsset(request) && (
            <span className="mt-1 block text-xs font-normal" data-testid="min-unverified">
              This minimum is Relay's own figure: WCORE cannot check it independently for this route.
              <label className="mt-1 flex items-start gap-2">
                <input type="checkbox" checked={acceptedMin === p.toAmountMinRaw} onChange={(e) => setAcceptedMin(e.target.checked ? p.toAmountMinRaw : null)} />
                <span>I accept receiving at least {formatReceived(p.toAmountMinRaw, toToken.decimals)} {toToken.symbol}.</span>
              </label>
            </span>
          )}
        </dd>
        <dt className="text-muted">Recipient</dt>
        <dd>{shortAddress(p.recipient)} (your wallet)</dd>
        <dt className="text-muted">Contract called</dt>
        <dd>
          {PROVIDER_NAMES[provider]} {contract ? shortAddress(contract) : "?"}
          {contractUrl && (
            <>
              {" "}
              <a className="underline" href={contractUrl} target="_blank" rel="noopener noreferrer">
                explorer
              </a>
            </>
          )}
        </dd>
        <dt className="text-muted">Time</dt>
        <dd>{minutesLabel(p.etaSec)}</dd>
        <dt className="text-muted">Fees</dt>
        <dd>
          {p.fees.length === 0 && "none announced"}
          {p.fees.map((fee, i) => (
            <div key={`${fee.label}-${i}`}>
              {fee.label}: {fee.amountUsd === null ? "unknown" : `$${fee.amountUsd}`}
              {fee.included !== null && (fee.included ? " (included)" : " (extra)")}
            </div>
          ))}
          {wcoreFee && (
            <div className="font-semibold">
              WCORE fee: {(wcoreFee.bps / 100).toFixed(2)} % of the amount sent{wcoreFee.amountUsd !== null && ` (about $${wcoreFee.amountUsd})`}
            </div>
          )}
        </dd>
      </dl>
      <p className="text-xs text-muted">
        Your wallet asks to authorize exactly {amountText} {fromToken.symbol} for the contract above (only for a token that needs it and only if not already authorized), then to send one transaction. Network gas is paid by you on the departure chain.
      </p>
      <p className="text-xs text-muted">
        {provider === "relay"
          ? "Relay's transaction data is specific to Relay: WCORE checks the contract, the depositor, the token and the amount, but cannot prove the destination address and the minimum received that the data encodes. It relies on that contract and on Relay."
          : "WCORE decodes the LI.FI transaction and checks the receiver, the arrival chain and the asset. The minimum received on the arrival chain is announced by LI.FI and is not part of what can be decoded."}{" "}
        WCORE never holds your funds or keys.
      </p>
      <div className="flex gap-2">
        <button type="button" className={BUTTON} disabled={!sameNativeAsset(request) && acceptedMin !== p.toAmountMinRaw} onClick={() => confirm(p)}>
          Confirm and sign in wallet
        </button>
        <button type="button" className={BUTTON} onClick={() => { setAcceptedMin(null); setPhase({ kind: "idle" }); }}>
          Cancel
        </button>
      </div>
    </div>
  );
}

const POLL_MS = 10_000;
const GIVE_UP_MS = 3 * 3_600_000;

function Tracked({ entry, explorerBase }: { entry: PendingBridge; explorerBase: (chainId: number) => string | undefined }) {
  const [status, setStatus] = useState<BridgeStatusResponse | null>(null);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      let next: BridgeStatusResponse | null = null;
      try {
        const res = await fetch(`${getApiUrl()}/api/bridge/status?${statusQuery(entry)}`);
        if (res.ok) next = (await res.json()) as BridgeStatusResponse;
      } catch {
        // Network trouble: try again at the next tick.
      }
      if (stopped) return;
      if (next) setStatus(next);
      if (!(next && isFinalState(next.state)) && Date.now() - entry.at < GIVE_UP_MS) timer = setTimeout(tick, POLL_MS);
    };
    void tick();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [entry]);
  const origin = explorerTxUrl(explorerBase(entry.fromChainId), entry.txHash);
  const dest = status?.destTxHash ? explorerTxUrl(explorerBase(entry.toChainId), status.destTxHash) : null;
  return (
    <li className="rounded-md border border-border p-2 text-sm">
      <div>
        {entry.label}: chain {entry.fromChainId} → chain {entry.toChainId} via {PROVIDER_NAMES[entry.provider]}
      </div>
      <div className="text-xs text-muted" role="status">
        {status ? stateLabel(status.state) : "Checking…"}
        {origin && (
          <>
            {" · "}
            <a className="underline" href={origin} target="_blank" rel="noopener noreferrer">
              departure transaction
            </a>
          </>
        )}
        {dest && (
          <>
            {" · "}
            <a className="underline" href={dest} target="_blank" rel="noopener noreferrer">
              arrival transaction
            </a>
          </>
        )}
      </div>
    </li>
  );
}

/** Bridges sent from this browser; tracking resumes after a reload. "Completed" only on the provider's confirmation. */
export function BridgeTracker({ entries }: { entries: PendingBridge[] }) {
  const wallet = useBridgeWallet();
  if (entries.length === 0) return null;
  return (
    <div>
      <h2 className="mb-2 font-semibold">Your bridges</h2>
      <ul className="space-y-2">
        {entries.map((entry) => (
          <Tracked key={entry.txHash} entry={entry} explorerBase={wallet.explorerBase} />
        ))}
      </ul>
    </div>
  );
}

export const loadTracked = (): PendingBridge[] => (typeof window === "undefined" ? [] : loadPending(window.localStorage));
