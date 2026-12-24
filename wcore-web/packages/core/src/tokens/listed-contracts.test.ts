// Run: node --import tsx --test packages/core/src/tokens/listed-contracts.test.ts
// packages/shared/src/listed-contracts.ts est écrit par scripts/build-listed-contracts.mts à partir des deux listes d'ici.
import { test } from "node:test";
import assert from "node:assert/strict";
import { detectScam } from "@wcore/shared";
import { isListedContract } from "../../../shared/src/listed-contracts.js";
import { TOKEN_REGISTRY } from "./registry.js";
import { WATCHLIST_DATA } from "./watchlist-data.js";

const registry = Object.values(TOKEN_REGISTRY).flat().filter((t) => /^0x[0-9a-f]{40}$/i.test(t.contract));

test("tout jeton de notre registre a une identité établie : aucun montant ne l'écarte du total", () => {
  assert.deepEqual(registry.filter((t) => !isListedContract(t.contract)).map((t) => t.symbol), [], "relancer le script");
  const removed = registry.filter((t) => [300, 5_000].some((usd) => [0.001, 1, 2_500].some((price) => detectScam(t.symbol, t.name, usd / price, price, t.contract).isSuspicious)));
  assert.deepEqual(removed.map((t) => t.symbol), []);
});

test("être dans la liste relevée sur la chaîne ne suffit pas", () => {
  const unproven = WATCHLIST_DATA.MONAD!.tokens.find(([, symbol]) => symbol === "JAMES")!;
  assert.equal(isListedContract(unproven[0]), false);
});
