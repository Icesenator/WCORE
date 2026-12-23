import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { balanceUnreadableMessage, getGmContractChainId, hasWithdrawableBalance, withdrawBlockedMessage } from "../hooks/useGmContracts";
import { getGmChainId } from "../hooks/useOnChainGm";

describe("GM contract helpers", () => {
  test("resolves factory chain IDs case-insensitively", () => {
    assert.equal(getGmContractChainId("base"), 8453);
    assert.equal(getGmContractChainId("BASE"), 8453);
    assert.equal(getGmContractChainId("  Base  "), 8453);
  });

  test("resolves uppercase random-contract chain keys from the API", () => {
    assert.equal(getGmChainId("BASE"), 8453);
  });

  test("resolves an active factory chain after deployment", () => {
    assert.equal(getGmContractChainId("CRONOS"), 25);
    assert.equal(getGmChainId("cronos"), 25);
  });

  test("keeps the chain ID needed to withdraw from retired DuckChain contracts", () => {
    assert.equal(getGmContractChainId("DUCKCHAIN"), 5545);
  });

  test("withdraw senders provide wallet_addEthereumChain fallback for unknown chains", () => {
    // Regression: clicking "Fees Earned" on Merlin (4200) did nothing because
    // useGmContracts built senders without lookupAddChain, so switchChainAny
    // threw on 4902 instead of adding the chain. See lib/onchain-tx.ts.
    const source = readFileSync(new URL("../hooks/useGmContracts.ts", import.meta.url), "utf8");
    assert.match(source, /lookupAddChain:/,
      "useGmContracts buildSenders must pass lookupAddChain so withdrawals can add missing chains");
  });

  test("any positive balance is withdrawable; an empty one explains itself instead of doing nothing", () => {
    // 09/12/2026: the UI floor (1e12 wei) is removed; the contract only requires amount > 0.
    // Mezo showed 5.3584e-7 BTC as "below the minimum" although the contract accepts it.
    assert.equal(hasWithdrawableBalance("535840000000"), true);
    assert.equal(hasWithdrawableBalance("1"), true, "one wei is withdrawable");
    assert.equal(hasWithdrawableBalance("0"), false);
    assert.equal(hasWithdrawableBalance(""), false);
    assert.equal(hasWithdrawableBalance("not-a-number"), false);
    assert.equal(withdrawBlockedMessage("749960000000", "BTC", "fr"), null);
    assert.equal(withdrawBlockedMessage("1", "BTC", "en"), null);
    // Regression (B2, 24/11/2026): the click must show a reason rather than return silently.
    assert.equal(withdrawBlockedMessage("0", "ETH", "fr"), "Rien à retirer");
    assert.equal(withdrawBlockedMessage("0", "ETH", "en"), "Nothing to withdraw");
    assert.equal(withdrawBlockedMessage("5000000000000000", "ETH", "en"), null);
    // The button must show that message rather than returning silently.
    const source = readFileSync(new URL("../components/GmWithdrawButton.tsx", import.meta.url), "utf8");
    assert.match(source, /const blocked = withdrawBlockedMessage\(refreshed, symbol, language\);\s*if \(blocked\) \{ setError\(\(\) => \(lang: Language\) => withdrawBlockedMessage\(refreshed, symbol, lang\) \?\? blocked\); return; \}/);
  });
});

describe("unreadable balance", () => {
  test("says so instead of returning silently, in both languages", () => {
    assert.match(balanceUnreadableMessage("fr"), /Solde illisible/);
    assert.match(balanceUnreadableMessage("en"), /Balance unreadable/);
    const source = readFileSync(new URL("../components/GmWithdrawButton.tsx", import.meta.url), "utf8");
    assert.match(source, /if \(refreshed == null\) \{ setError\(\(e\) => e \?\? balanceUnreadableMessage\); return; \}/);
  });
});
