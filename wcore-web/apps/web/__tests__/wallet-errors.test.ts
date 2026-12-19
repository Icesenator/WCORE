import test from "node:test";
import assert from "node:assert/strict";
import { classifyWalletSignError, walletErrorLabel, WALLET_ERROR_KEYS } from "../lib/wallet-errors";
import { TRANSLATIONS } from "../lib/i18n";

test("every wallet error code has an English and a French message", () => {
  for (const [code, key] of Object.entries(WALLET_ERROR_KEYS)) {
    assert.ok(TRANSLATIONS[key]?.en, `${code}: en`);
    assert.ok(TRANSLATIONS[key]?.fr, `${code}: fr`);
  }
  // Both codes set by ConnectButton itself, not by classifyWalletSignError.
  assert.ok(WALLET_ERROR_KEYS.wallet_extension_conflict);
  assert.ok(WALLET_ERROR_KEYS.no_wallet_detected);
});

test("walletErrorLabel follows the t() it is given", () => {
  const fr = (key: string) => TRANSLATIONS[key]?.fr ?? key;
  assert.equal(walletErrorLabel("signature_refused", fr), "Signature refusée.");
  assert.match(walletErrorLabel("wallet_extension_conflict", fr), /WalletConnect/);
  assert.equal(walletErrorLabel("mystery_code", fr), "Erreur: mystery_code");
  assert.equal(walletErrorLabel("mystery_code"), "Error: mystery_code");
});

test("classifyWalletSignError only reports signature_refused for explicit user rejection", () => {
  assert.equal(classifyWalletSignError({ code: 4001, message: "User rejected the request" }), "signature_refused");
  assert.equal(classifyWalletSignError({ name: "ConnectorNotConnectedError", message: "Connector not connected" }), "wallet_not_connected");
  assert.equal(classifyWalletSignError({ code: -32002, message: "Resource unavailable: request already pending" }), "wallet_request_pending");
  assert.equal(classifyWalletSignError(new Error("No provider found on window.ethereum")), "wallet_provider_missing");
  assert.equal(classifyWalletSignError(new Error("Internal connector error")), "signature_failed");
});

test("walletErrorLabel gives a specific message for non-rejection signature failures", () => {
  assert.match(walletErrorLabel("signature_failed"), /Could not open/);
  assert.match(walletErrorLabel("wallet_not_connected"), /Reconnect/);
  assert.equal(walletErrorLabel("signature_refused"), "Signature rejected.");
});
