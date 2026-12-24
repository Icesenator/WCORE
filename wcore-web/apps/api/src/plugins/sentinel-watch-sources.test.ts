// Run: tsx --test apps/api/src/plugins/sentinel-watch-sources.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { WATCH_SOURCES } from "./sentinel-watch-sources.js";
import { isPublicHttp } from "../lib/safe-http.js";
import { chainList } from "@wcore/core";
import { VERIFIED_LIFECYCLE_REGISTRY, normalizeChainKey } from "@wcore/shared";

test("sources de veille : https publiques, sans doublon chaine+url, cles en minuscules", () => {
  assert.ok(WATCH_SOURCES.length >= 40);
  const seen = new Set<string>();
  for (const s of WATCH_SOURCES) {
    assert.ok(s.url.startsWith("https://") && isPublicHttp(s.url), s.url);
    assert.match(s.chainKey, /^[a-z0-9_]+$/);
    const k = `${s.chainKey}|${s.url}`;
    assert.ok(!seen.has(k), k);
    seen.add(k);
  }
});

// EDU Chain a ferme le 23/12/2026 sans etre vue : elle n'avait ni page suivie ni fiche, et rien ne le signalait.
// Une chaine ajoutee au site doit avoir l'une des deux, ou figurer ici avec la raison.
const SANS_PAGE_LISIBLE: Record<string, string> = {
  awaji: "reseau de test",
  beam: "la newsletter cite la fermeture d'autres projets",
  bxn: "aucun site officiel lisible sans JavaScript",
  dbk_chain: "aucun site joignable",
  elysium: "sites officiels injoignables",
  endurance: "page d'accueil trop courte, blog Medium protege contre les robots",
  moonchain: "canal WEMIX : annonce surtout l'arret de jeux du groupe",
  openledger: "site dessine par JavaScript",
  playnance_playblock: "site dessine par JavaScript",
  robinhood_chain: "newsroom de groupe",
  shibarium: "news.shib.io cite la fermeture d'autres projets",
  shido_network: "site dessine par JavaScript",
  zero_atlas: "aucune page officielle prouvee",
  zkfair: "site qui refuse les lectures automatiques",
};

test("sources de veille : chaque chaine lue par le site a une page suivie, une fiche ou une raison ecrite", () => {
  const suivies = new Set([...WATCH_SOURCES, ...VERIFIED_LIFECYCLE_REGISTRY].map((x) => x.chainKey));
  const lues = chainList.map((c) => normalizeChainKey(c.key));
  assert.deepEqual(lues.filter((k) => !suivies.has(k) && !(k in SANS_PAGE_LISIBLE)), []);
  assert.deepEqual(Object.keys(SANS_PAGE_LISIBLE).filter((k) => suivies.has(k) || !lues.includes(k)), []);
});
