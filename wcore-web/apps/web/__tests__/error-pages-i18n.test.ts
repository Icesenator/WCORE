import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as React from "react";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { TRANSLATIONS } from "../lib/i18n";
import { pickLanguage } from "../lib/use-stored-language";
import RouteError from "../app/error";
import GlobalError from "../app/global-error";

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

test("the root error boundaries render without PreferencesProvider", () => {
  (globalThis as { React?: unknown }).React = React; // tsx compiles the pages with the classic JSX runtime
  for (const page of [RouteError, GlobalError]) {
    const html = renderToString(createElement(page, { error: new Error("boom"), reset: () => {} }));
    assert.ok(html.includes("boom") && html.includes(TRANSLATIONS.tryAgain!.en));
  }
});

test("the saved language wins; a blocked storage still follows the browser", () => {
  const blocked = () => { throw new Error("blocked"); };
  assert.equal(pickLanguage(blocked, ["fr-FR"]), "fr");
  assert.equal(pickLanguage(blocked, ["de-DE"]), "en");
  assert.equal(pickLanguage(() => "en", ["fr-FR"]), "en");
  assert.equal(pickLanguage(() => "xx", ["fr"]), "fr");
});
