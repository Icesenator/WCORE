// Le nombre de chaines publie est lu dans le registre a l'execution ; sans registre lisible, le site
// retombe sur une valeur ecrite en dur (143 : 142 au registre + Zero ATLAS, propre au site). Ce test echoue si le registre n'est plus lisible depuis
// son emplacement public, ou si la valeur de repli s'ecarte du registre (derive silencieuse).
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getCoverageStats } from "../lib/coverage";

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("le registre public est lisible depuis apps/web et son compte egale la valeur de repli", () => {
  assert.ok(existsSync(resolve(WEB, "../../chain-registry/chains")), "wcore-web/chain-registry/chains introuvable");
  const before = process.cwd();
  process.chdir(WEB);
  try {
    assert.equal(getCoverageStats().chainConfigCount, 143, "compte du registre different de la valeur de repli de coverage.ts : mettre les deux a jour");
  } finally {
    process.chdir(before);
  }
});
