import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { TRANSLATIONS } from "../lib/i18n";

// Lit NAV_LINKS dans le source réel du menu (pas de copie de la liste ici).
const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sidebarSource = readFileSync(resolve(WEB, "components/Sidebar.tsx"), "utf8");
const links = Array.from(
  sidebarSource.matchAll(/\{\s*href:\s*"([^"]+)",\s*label:\s*"([^"]+)",\s*labelKey:\s*"([^"]+)"/g),
  (m) => ({ href: m[1] ?? "", label: m[2] ?? "", labelKey: m[3] ?? "" }),
);

describe("sidebar i18n", () => {
  test("every NAV_LINKS entry has a labelKey", () => {
    const entries = sidebarSource.match(/\{\s*href:\s*"[^"]+",\s*label:/g) ?? [];
    assert.ok(links.length > 0, "no NAV_LINKS entry with labelKey found in Sidebar.tsx");
    assert.equal(links.length, entries.length, "a NAV_LINKS entry has no labelKey");
  });

  test("each labelKey exists in TRANSLATIONS with non-empty en and fr", () => {
    for (const link of links) {
      const entry = TRANSLATIONS[link.labelKey];
      assert.ok(entry, `TRANSLATIONS missing key "${link.labelKey}" for "${link.href}"`);
      assert.ok(entry.en.length > 0 && entry.fr.length > 0, `TRANSLATIONS.${link.labelKey} has an empty value`);
    }
  });

  test("the en value of each labelKey equals the link label", () => {
    for (const link of links) assert.equal(TRANSLATIONS[link.labelKey]?.en, link.label);
  });

  test("the sidebar renders t(labelKey), not the raw label", () => {
    assert.match(sidebarSource, /\{t\(link\.labelKey\)\}/);
    assert.doesNotMatch(sidebarSource, /\{link\.label\}/);
  });
});
