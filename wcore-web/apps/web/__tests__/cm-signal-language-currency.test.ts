import { test } from "node:test";
import assert from "node:assert/strict";
import { TRANSLATIONS, defaultLanguage } from "../lib/i18n";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bubbleMoney, formatBubblePrice, formatCompactMoney } from "../lib/market-bubbles";

// Signal WCORE CM du 11/12 : infobulles en francais dans l'interface anglaise, et « $ » sans effet sur Crypto Bubbles.

test("without a stored choice, the language follows the browser: fr only for a French browser", () => {
  assert.equal(defaultLanguage(["en-US", "fr-FR"]), "en");
  assert.equal(defaultLanguage(["fr-FR", "en-US"]), "fr");
  assert.equal(defaultLanguage(["FR"]), "fr");
  assert.equal(defaultLanguage(["de-DE"]), "en");
  assert.equal(defaultLanguage([]), "en");
  assert.equal(defaultLanguage(undefined), "en");
  assert.equal(defaultLanguage([undefined, "fr-CA"]), "fr");
});

// Revue Grok de la PR 305 : le premier rendu serveur sortait en francais pour tout visiteur.
test("the server-rendered language is English, matching <html lang> and the no-browser default", () => {
  const provider = readFileSync(join(__dirname, "../components/PreferencesProvider.tsx"), "utf8");
  const layout = readFileSync(join(__dirname, "../app/layout.tsx"), "utf8");
  assert.match(provider, /useState<Language>\("en"\)/);
  assert.doesNotMatch(provider, /useState<Language>\("fr"\)/);
  assert.match(layout, /<html lang="en"/);
  assert.equal(defaultLanguage(undefined), "en");
});

test("the Refresh All tooltip has its own translation, never French with an English suffix", () => {
  assert.equal(TRANSLATIONS.refreshAll?.en, "Re-scan all");
  assert.equal(TRANSLATIONS.refreshAll?.fr, "Re-scanner tout");
});

test("bubble prices stay identical in euros", () => {
  assert.equal(formatBubblePrice(1234.5), "€1,235");
  assert.equal(formatBubblePrice(12.345), "€12.35");
  assert.equal(formatBubblePrice(0.0000001), "<€0.000001");
  assert.equal(formatBubblePrice(0), null);
});

test("bubble prices are converted into the selected currency", () => {
  const usd = bubbleMoney("USD", 1.1);
  assert.equal(formatBubblePrice(100, usd), "$110.00");
  assert.equal(formatBubblePrice(0.0000001, usd), "<$0.000001");
  // Les versions d'ICU ecrivent « $2.2B » ou « $2.20B » : seule la devise et la valeur comptent ici.
  assert.match(formatCompactMoney(2_000_000_000, usd), /^\$2\.20?B$/);
  assert.equal(formatCompactMoney(null, usd), "-");
});

test("an unknown currency or an invalid rate falls back to euros, never a wrong symbol", () => {
  assert.deepEqual(bubbleMoney("USD", 0), { currency: "EUR", rate: 1 });
  assert.deepEqual(bubbleMoney("USD", Number.NaN), { currency: "EUR", rate: 1 });
  assert.deepEqual(bubbleMoney("XYZ", 2), { currency: "EUR", rate: 1 });
  assert.deepEqual(bubbleMoney(undefined, undefined), { currency: "EUR", rate: 1 });
  assert.equal(formatBubblePrice(100, { currency: "USD", rate: -1 }), "€100.00");
});
