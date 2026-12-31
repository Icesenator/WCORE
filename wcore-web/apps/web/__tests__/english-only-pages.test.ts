import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// <html lang> suit la langue de l'interface : une page ecrite seulement en anglais doit l'annoncer elle-meme,
// sinon un lecteur d'ecran la lit avec la voix francaise et le navigateur ne propose pas de la traduire.
const ENGLISH_ONLY = [
  "app/about/page.tsx", "app/bridge/BridgeClient.tsx", "app/cmc/CmcTableClient.tsx", "app/leaderboard/page.tsx",
  "app/not-found.tsx", "app/pricing/page.tsx", "app/stats/page.tsx",
];

test("pages written only in English declare it on their main element", () => {
  for (const page of ENGLISH_ONLY) {
    const source = readFileSync(join(process.cwd(), page), "utf8");
    const mains = source.match(/<main\b[^>]*/g) ?? [];
    assert.ok(mains.length > 0, `${page}: has a main element`);
    for (const main of mains) assert.match(main, /\blang="en"/, page);
    assert.doesNotMatch(source, /usePreferences/, `${page}: once translated, remove lang="en" and this entry`);
  }
});
