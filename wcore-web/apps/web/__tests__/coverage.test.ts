import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { CEX_PROVIDERS, GM_FACTORIES, WEB_ONLY_CHAIN_KEYS } from "@wcore/shared";
import nextConfig from "../next.config.mjs";

process.env.WCORE_COVERAGE_REGISTRY = nextConfig.env!.WCORE_COVERAGE_REGISTRY;

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { isRetiredChain } from "@wcore/shared";

test("build snapshot excludes retired entry keys, chain keys and IDs without runtime filesystem access", () => {
  const identities = [
    ["ETHEREUM", "ETHEREUM", "1"],
    ["SUPERSEED", "LEGACY_ENTRY", "123"],
    ["LEGACY_KEY", "SUPERSEED", "123"],
    ["LEGACY_ID", "LEGACY_ID", "5330"],
    ["LEGACY_HEX_ID", "LEGACY_HEX_ID", "0x14d2"],
    ["SUPR", "SUPR", "123"],
  ];
  const exports: any = {};
  const code = ts.transpileModule(readFileSync(new URL('../lib/coverage.ts', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  runInNewContext(code, { exports, process: { env: { WCORE_COVERAGE_REGISTRY: JSON.stringify(identities) } }, require(id: string) {
    if (id === '@wcore/shared') return { CEX_PROVIDERS, GM_FACTORIES, WEB_ONLY_CHAIN_KEYS, isRetiredChain };
    throw new Error(id);
  } });
  // ETHEREUM et SUPR au registre, + Zero ATLAS propre au site.
  assert.equal(exports.getCoverageStats().chainConfigCount, 2 + WEB_ONLY_CHAIN_KEYS.length);
  assert.throws(() => runInNewContext(code, {
    exports: {}, process: { env: {} },
    require: () => ({ CEX_PROVIDERS, GM_FACTORIES, WEB_ONLY_CHAIN_KEYS, isRetiredChain }),
  }), /Missing build-time chain registry snapshot/);
});

describe("coverage stats", () => {
  test("derives counts from live registries instead of copied integers", async () => {
    const { getCoverageStats } = await import("../lib/coverage");
    const stats = getCoverageStats();
    assert.equal(stats.cexProviderCount, CEX_PROVIDERS.length);
    assert.equal(stats.gmEnabledChainCount, Object.keys(GM_FACTORIES).length);
    assert.equal(stats.cexProviderCount, 7);
  });

  test("advertised chain coverage is the exposed core registry, retired chains excluded", async () => {
    const { getCoverageStats } = await import("../lib/coverage");
    const { chainList } = await import("../../../packages/core/src/chains/index.js");
    assert.equal(getCoverageStats().chainConfigCount, chainList.length);
  });
});
