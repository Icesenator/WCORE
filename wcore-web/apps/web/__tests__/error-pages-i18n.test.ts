import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TRANSLATIONS } from "../lib/i18n";

const PAGES = ["app/error.tsx", "app/global-error.tsx", "app/gm/error.tsx", "app/history/error.tsx", "app/profile/error.tsx"];

test("error pages show their texts through translation keys present in English and French", () => {
  for (const page of PAGES) {
    const source = readFileSync(join(process.cwd(), page), "utf8");
    const keys = [...source.matchAll(/\bt\("([A-Za-z]+)"\)/g)].map((m) => m[1]!);
    assert.ok(keys.length >= 2, `${page}: uses t()`);
    for (const key of keys) {
      assert.ok(TRANSLATIONS[key]?.en && TRANSLATIONS[key]?.fr, `${page}: ${key} has en and fr`);
    }
    assert.doesNotMatch(source, />\s*(Something went wrong|Try again|Reload page)\s*</, `${page}: no hard-coded English`);
  }
});
