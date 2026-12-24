// Run: cd apps/web && npx tsx --test __tests__/token-coverage.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { chainsReadingRecentTokens } from "../lib/token-coverage";
import { TRANSLATIONS, withCount } from "../lib/i18n";

test("chaque réseau sans explorateur est nommé une fois, quel que soit le nombre d'adresses", () => {
  const chains = [
    { chainKey: "SONIC", chainName: "Sonic", tokenCoverage: "recent" as const },
    { chainKey: "BASE", chainName: "Base" },
    { chainKey: "LINEA", chainName: "Linea", tokenCoverage: "recent" as const },
    { chainKey: "SONIC", chainName: "Sonic", tokenCoverage: "recent" as const },
  ];
  assert.deepEqual(chainsReadingRecentTokens(chains), ["Linea", "Sonic"]);
  assert.deepEqual(chainsReadingRecentTokens([chains[1]!]), []);
});

test("la phrase s'accorde en nombre dans les deux langues", () => {
  const { fr, en } = TRANSLATIONS.oldTokensMayBeMissing!;
  assert.equal(withCount(fr, 1), "Des jetons peuvent manquer sur 1 chaîne");
  assert.equal(withCount(fr, 12), "Des jetons peuvent manquer sur 12 chaînes");
  assert.equal(withCount(en, 1), "Tokens may be missing on 1 chain");
  assert.equal(withCount(en, 12), "Tokens may be missing on 12 chains");
});
