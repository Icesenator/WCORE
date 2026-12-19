import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

const WEB = process.cwd();

function source(path: string): string {
  return readFileSync(resolve(WEB, path), "utf8");
}

/**
 * How many chain configs the product actually ships.
 *
 * The copy used to pin a literal, and this test pinned the same literal, so when the
 * registry moved from 183 to 182 nothing complained: the public site kept advertising a
 * chain it no longer had. Reading the registry means the claim cannot drift again.
 */
function registryChainCount(): number {
  const dir = resolve(WEB, "../../chain-registry/chains");
  return readdirSync(dir).filter((f) => f.endsWith(".ts") && f !== "index.ts").length;
}

test("public site copy advertises selected DeFi coverage without stale claims", () => {
  // Le texte de l'accueil vit dans lib/i18n.ts (FR et EN) ; la page et HomeHero n'en gardent que les cles.
  const home = [source("app/page.tsx"), source("app/HomeHero.tsx")].join("\n");
  const homeCopy = source("lib/i18n.ts");
  // Seules les cles de l'accueil (home*) sont du texte public de cette page : elles passent les memes controles.
  const homeKeys = homeCopy.split(/\r?\n/).filter((line) => /^\s*home[A-Za-z]*: \{/.test(line)).join("\n");
  assert.ok(homeKeys.includes("homeTrackBody"), "home copy keys are found in lib/i18n.ts");
  const homeClient = source("app/HomePageClient.tsx");
  const about = source("app/about/page.tsx");
  const layout = source("app/layout.tsx");
  const footer = source("components/SidebarLayout.tsx");
  // Le texte de la fenetre d'accueil vit aussi dans lib/i18n.ts (cles welcome*) : il passe les memes controles.
  const welcome = [source("components/WelcomeModal.tsx"), ...homeCopy.split(/\r?\n/).filter((line) => /^\s*welcome[A-Za-z]*: \{/.test(line))].join("\n");
  const all = [home, homeKeys, homeClient, about, layout, footer, welcome].join("\n");

  assert.match(home, /t\("homeDefi"\)/);
  assert.match(homeCopy, /homeDefi: \{ en: "Selected DeFi positions", fr: "Positions DeFi sélectionnées" \}/);
  assert.match(homeClient, /t\("homeDefiBody"\)/);
  assert.match(homeCopy, /Compound V3 collateral and debt/);
  assert.match(about, /Selected DeFi positions/);
  assert.match(about, /Coinbase, Kraken and OKX/);
  const chains = registryChainCount();
  assert.match(layout, /coverage\.chainConfigCount} tracked chains/);
  assert.match(layout, /getCoverageStats/);
  assert.match(footer, /coverage\.chainConfigCount} \{t\("footerTrackedChains"\)\}/);
  assert.match(footer, /coverage\.cexProviderCount} CEX/);
  assert.match(footer, /coverage\.gmEnabledChainCount} \{t\("footerGmChains"\)\}/);
  assert.match(homeCopy, /footerTrackedChains: \{ en: "tracked chains", fr: "chaînes suivies" \}/);
  assert.match(homeCopy, /footerGmChains: \{ en: "GM chains", fr: "chaînes GM" \}/);

  // No page may advertise a different count from the one the registry ships.
  for (const [name, text] of [["home", home], ["homeCopy", homeKeys], ["homeClient", homeClient], ["about", about], ["welcome", welcome]] as const) {
    const claims = [...text.matchAll(/(\d{2,4})\s+(?:tracked\s+)?(?:chains|chaînes)/g)].map((m) => Number(m[1]));
    for (const claim of claims) {
      assert.equal(claim, chains, `${name} advertises ${claim} chains but the registry ships ${chains}`);
    }
  }
  assert.match(welcome, /Selected DeFi positions/);
  assert.doesNotMatch(all, /170\+ chains|183 live blockchains|8 dead chains|8 chains with 0 live RPCs|Dead-chain filter|Complex DeFi positions .* are not yet tracked|TON \(new\)|CEX \(new\)|Smart cache/);
});
