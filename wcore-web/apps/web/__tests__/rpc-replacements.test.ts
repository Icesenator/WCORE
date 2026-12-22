import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { WEB_RPC_REPLACEMENTS } from "../../../packages/core/src/chains/web-overrides";

const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("the lists used by the browser follow the endpoints replaced by the scanner", () => {
  const generated = source("../app/dev/deploy/chain-data.ts");
  const wagmi = source("../lib/wagmi.ts");
  for (const [dropped, replacement] of Object.entries(WEB_RPC_REPLACEMENTS)) {
    assert.ok(!generated.includes(`"${dropped}"`), `chain-data.ts still lists ${dropped}`);
    assert.ok(!wagmi.includes(`"${dropped}"`), `wagmi.ts still lists ${dropped}`);
    if (replacement) assert.ok(generated.includes(`"${replacement}"`), `chain-data.ts lacks ${replacement}: run scripts/extract-deploy-chain-data.mjs`);
  }
});
