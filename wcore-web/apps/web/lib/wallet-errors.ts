import { TRANSLATIONS } from "./i18n";

export function classifyWalletSignError(error: unknown): string {
  const err = error as { name?: string; shortMessage?: string; message?: string; code?: number | string };
  const name = String(err?.name ?? "").toLowerCase();
  const message = String(err?.shortMessage ?? err?.message ?? error ?? "").toLowerCase();
  const code = String(err?.code ?? "");

  if (code === "4001" || name.includes("userrejected") || message.includes("user rejected") || message.includes("user denied") || message.includes("rejected the request")) {
    return "signature_refused";
  }
  if (message.includes("connector not connected") || message.includes("not connected") || name.includes("connectornotconnected")) {
    return "wallet_not_connected";
  }
  if (message.includes("resource unavailable") || message.includes("already pending") || code === "-32002") {
    return "wallet_request_pending";
  }
  if (message.includes("no provider") || message.includes("provider not found") || message.includes("window.ethereum")) {
    return "wallet_provider_missing";
  }
  return "signature_failed";
}

/** Error code → i18n key (texts in lib/i18n.ts). */
export const WALLET_ERROR_KEYS: Record<string, string> = {
  signature_refused: "walletErrSignatureRefused",
  signature_failed: "walletErrSignatureFailed",
  wallet_not_connected: "walletErrNotConnected",
  wallet_request_pending: "walletErrRequestPending",
  wallet_provider_missing: "walletErrProviderMissing",
  wallet_extension_conflict: "walletErrExtensionConflict",
  no_wallet_detected: "noWalletDetected",
  login_failed: "walletErrLoginFailed",
  logout_failed: "walletErrLogoutFailed",
  nonce_failed: "walletErrNonceFailed",
  network_error: "walletErrNetwork",
  chain_id_mismatch: "walletErrChainMismatch",
};

const english = (key: string) => TRANSLATIONS[key]?.en ?? key;

/** Pass the t() of usePreferences to get the message in the user's language. */
export function walletErrorLabel(error: string, t: (key: string) => string = english): string {
  const key = WALLET_ERROR_KEYS[error];
  return key ? t(key) : `${t("walletErrPrefix")}: ${error}`;
}
