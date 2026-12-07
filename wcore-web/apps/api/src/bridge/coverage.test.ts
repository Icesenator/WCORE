import assert from "node:assert/strict";
import { test } from "node:test";

import { createCoverage, registryChains } from "./coverage.js";
import { noExecution } from "./test-support.js";
import type { ProviderAdapter } from "./types.js";

const registry = [
  { key: "BASE", chainId: 8453, name: "Base" },
  { key: "CITREA", chainId: 4114, name: "Citrea" },
  { key: "NONE", chainId: 777, name: "None" },
];

function setup() {
  const state = { t: 0, lifiCalls: 0, lifiFails: false };
  const adapter = (id: "lifi" | "relay", list: () => Promise<Map<number, string>>): ProviderAdapter => ({
    id,
    enabled: true,
    listChains: list,
    listTokens: async () => [],
    quote: async () => ({ provider: id, status: "no_route", routes: [] }),
    ...noExecution,
  });
  const adapters = [
    adapter("lifi", async () => {
      state.lifiCalls += 1;
      if (state.lifiFails) throw new Error("down");
      return new Map([[8453, "bas"], [999, "other"]]);
    }),
    adapter("relay", async () => new Map([[8453, "base"]])),
  ];
  return { state, svc: createCoverage({ chains: () => registry, adapters, now: () => state.t }) };
}

test("coverage merges registry, providers and official bridges", async () => {
  const { chains, stale } = await setup().svc.get();
  assert.deepEqual(chains.map((c) => c.chainId).sort((a, b) => a - b), [777, 4114, 8453]);
  const base = chains.find((c) => c.chainId === 8453)!;
  assert.deepEqual([base.lifi, base.relaySlug, base.gaszip], [true, "base", true]);
  const none = chains.find((c) => c.chainId === 777)!;
  assert.deepEqual([none.lifi, none.relaySlug, none.gaszip, none.officialBridge], [false, null, false, null]);
  assert.ok(chains.find((c) => c.chainId === 4114)!.officialBridge);
  assert.deepEqual(stale, []);
});

test("coverage caches an hour and keeps the last list on failure", async () => {
  const { state, svc } = setup();
  await svc.get();
  state.t = 3_599_999;
  await svc.get();
  assert.equal(state.lifiCalls, 1);
  state.lifiFails = true;
  state.t = 3_600_001;
  const r = await svc.get();
  assert.equal(r.chains.find((c) => c.chainId === 8453)!.lifi, true);
  assert.deepEqual(r.stale, ["lifi"]);
});

test("coverage with a provider that never answered retries after a minute only", async () => {
  const { state, svc } = setup();
  state.lifiFails = true;
  const r = await svc.get();
  assert.ok(r.chains.every((c) => c.lifi === false));
  assert.deepEqual(r.stale, ["lifi"]);
  state.t = 59_999;
  await svc.get();
  assert.equal(state.lifiCalls, 1);
  state.lifiFails = false;
  state.t = 60_001;
  assert.deepEqual((await svc.get()).stale, []);
  assert.equal(state.lifiCalls, 2);
});

test("concurrent reads share one provider call", async () => {
  const { state, svc } = setup();
  await Promise.all([svc.get(), svc.get(), svc.get()]);
  assert.equal(state.lifiCalls, 1);
});

test("registry chains: active EVM mainnets with a chain id, once each", () => {
  const list = [
    { key: "BASE", vm: "EVM", CHAIN: { CHAIN_ID: 8453, NAME: "Base" } },
    { key: "BASE2", vm: "EVM", CHAIN: { CHAIN_ID: "8453", NAME: "Base again" } },
    { key: "SOL", vm: "SVM", CHAIN: { CHAIN_ID: 101 } },
    { key: "OFF", vm: "EVM", CHAIN: { CHAIN_ID: 5 } },
    { key: "NOID", vm: "EVM", CHAIN: {} },
    { key: "BARE", vm: "EVM", CHAIN: { CHAIN_ID: 7 } },
  ];
  assert.deepEqual(registryChains(list, (key) => key === "OFF"), [
    { key: "BASE", chainId: 8453, name: "Base" },
    { key: "BARE", chainId: 7, name: "BARE" },
  ]);
});
