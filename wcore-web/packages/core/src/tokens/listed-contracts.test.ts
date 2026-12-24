// Run: node --import tsx --test packages/core/src/tokens/listed-contracts.test.ts
// packages/shared/src/listed-contracts.ts est écrit par scripts/build-listed-contracts.mts à partir des deux listes d'ici.
import { test } from "node:test";
import assert from "node:assert/strict";
import { detectScam } from "@wcore/shared";
import { isListedContract } from "../../../shared/src/listed-contracts.js";
import { TOKEN_REGISTRY } from "./registry.js";
import { WATCHLIST_DATA } from "./watchlist-data.js";

const ours = [
  ...Object.values(TOKEN_REGISTRY).flat(),
  ...Object.values(WATCHLIST_DATA).flatMap(({ tokens }) => tokens.map(([contract, symbol, name]) => ({ contract, symbol, name }))),
];

test("aucun montant n'écarte du total un jeton identifié", () => {
  const listed = ours.filter((t) => isListedContract(t.contract));
  assert.ok(listed.length > 300, "relancer le script si une liste a changé");
  const removed = listed.filter((t) => [300, 5_000].some((usd) => [0.01, 1, 2_500].some((price) => detectScam(t.symbol, t.name, usd / price, price, t.contract).isSuspicious)));
  assert.deepEqual(removed.map((t) => t.symbol), []);
});

test("être dans une de nos listes ne suffit pas", () => {
  const bySymbol = (symbol: string) => ours.find((t) => t.symbol === symbol)!.contract;
  assert.deepEqual(["BONSAI", "WZRD", "JAMES"].map(bySymbol).map(isListedContract), [false, false, false]);
});
