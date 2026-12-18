import test from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { dirname, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chains } from "../../../chain-registry/chains/index";
import { WEB_ONLY_CHAIN_KEYS, isRetiredChain } from "@wcore/shared";
import nextConfig from "../next.config.mjs";

process.env.WCORE_COVERAGE_REGISTRY = nextConfig.env!.WCORE_COVERAGE_REGISTRY;

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("advertised coverage matches the active generated registry regardless of cwd", async () => {
  const { getCoverageStats } = await import("../lib/coverage");
  let expected = WEB_ONLY_CHAIN_KEYS.length;
  for (const [key, chain] of Object.entries(chains)) {
    if ([key, chain.key, String(chain.CHAIN?.CHAIN_ID)].some(isRetiredChain)) continue;
    expected++;
  }
  const before = process.cwd();
  try {
    for (const cwd of [WEB, resolve(WEB, "../.."), tmpdir(), parse(WEB).root]) {
      process.chdir(cwd);
      assert.equal(getCoverageStats().chainConfigCount, expected, `coverage differs in ${cwd}`);
    }
  } finally {
    process.chdir(before);
  }
});

test("the build-time snapshot carries chain ids in decimal, the form RETIRED_CHAINS uses", () => {
  const identities: string[][] = JSON.parse(nextConfig.env!.WCORE_COVERAGE_REGISTRY!);
  assert.ok(identities.length > 0);
  for (const [entryKey, , id] of identities) assert.match(id ?? "", /^(?:[1-9]\d*)?$/, `${entryKey}: ${id}`);
  for (const [key, chain] of Object.entries(chains)) {
    const raw = chain.CHAIN?.CHAIN_ID;
    if (raw == null || !/^(?:0x[\da-f]+|\d+)$/i.test(String(raw))) continue; // non-EVM ids (Celestia...) carry no number
    const snapshot = identities.find(([entryKey]) => entryKey === key);
    assert.equal(snapshot?.[2], String(Number(raw)), key);
  }
});
