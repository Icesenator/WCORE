import { TX_HASH, type BridgeProviderId } from "@wcore/shared";

/** Bridges sent from this browser, kept so tracking resumes after a reload. Nothing here leaves the browser. */
export interface PendingBridge {
  provider: BridgeProviderId;
  txHash: string;
  /** Relay request id (status key); empty for LI.FI. */
  requestId: string;
  fromChainId: number;
  toChainId: number;
  /** Display text, e.g. "0.05 ETH". */
  label: string;
  at: number;
}

export const PENDING_KEY = "wcore.bridge.pending.v1";
const MAX_ENTRIES = 10;
const MAX_AGE_MS = 7 * 24 * 3_600_000;

type Reader = Pick<Storage, "getItem">;
type Writer = Pick<Storage, "setItem">;

function valid(entry: unknown, now: number): entry is PendingBridge {
  const e = entry as Partial<PendingBridge> | null;
  return (
    !!e &&
    (e.provider === "lifi" || e.provider === "relay") &&
    typeof e.txHash === "string" && TX_HASH.test(e.txHash) &&
    typeof e.requestId === "string" && (e.requestId === "" || TX_HASH.test(e.requestId)) &&
    Number.isInteger(e.fromChainId) && Number.isInteger(e.toChainId) &&
    typeof e.label === "string" && e.label.length <= 80 &&
    typeof e.at === "number" && now - e.at < MAX_AGE_MS
  );
}

export function loadPending(storage: Reader, now = Date.now()): PendingBridge[] {
  try {
    const parsed = JSON.parse(storage.getItem(PENDING_KEY) ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((e): e is PendingBridge => valid(e, now)).slice(0, MAX_ENTRIES) : [];
  } catch {
    return [];
  }
}

export function addPending(storage: Reader & Writer, entry: PendingBridge): PendingBridge[] {
  const next = [entry, ...loadPending(storage, entry.at).filter((e) => e.txHash.toLowerCase() !== entry.txHash.toLowerCase())].slice(0, MAX_ENTRIES);
  try {
    storage.setItem(PENDING_KEY, JSON.stringify(next));
  } catch {
    // Private mode or full storage: tracking then lasts until the page is closed.
  }
  return next;
}
