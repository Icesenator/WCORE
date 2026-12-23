// Run: node --import tsx --test packages/core/src/pricing/sources/realt-outage.test.ts
//
// 2026-12-22 : RealT est hors service (API en 522 apres 20 s, catalogue en 404). Chaque lecture de GNOSIS,
// et celles d'ETHEREUM hors pause, attendait le registre 15 s ; le classeur relit toutes les 30 a 40 min,
// donc presque toujours apres la fin de la pause.
import { test } from "node:test";
import assert from "node:assert/strict";
import { RealTPriceSource } from "./realt.js";
import { MemoryCacheStore } from "../../cache/memory-cache.js";
import type { PricingToken } from "../types.js";
import type { ChainConfig } from "../../types.js";

const REGISTRY = "realt:registry:v2";
const REGISTRY_FAILED = "realt:registry:failed:v1";
const CATALOGUE_FAILED = "realt:woo:failed:v1";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const A = "0x3333333333333333333333333333333333333333";
const B = "0x4444444444444444444444444444444444444444";
const gnosis: ChainConfig = { key: "GNOSIS", vm: "EVM", CHAIN: { CHAIN_ID: 100 } };

function realt(contract: string, street = "11222"): PricingToken {
  return { key: contract, contract, symbol: `REALTOKEN-S-${street}-TEST-ST`, name: `RealToken ${street} Test St`, chain: gnosis };
}

/** The two RealT services, each with its own answer, and how many times each was asked. */
function realtServices(registry: () => Response | Promise<Response>, catalogue: () => Response | Promise<Response>) {
  const calls = { registry: 0, catalogue: 0 };
  const impl = (async (input: string | URL | Request) => {
    if (String(input).includes("api.realtoken.community")) { calls.registry++; return registry(); }
    calls.catalogue++;
    return catalogue();
  }) as typeof fetch;
  return { calls, impl };
}
const never = () => new Promise<Response>(() => { /* a service that does not answer */ });
const gone = () => new Response("Not Found", { status: 404 });
const registryRow = () => Response.json([{ gnosisContract: A, tokenPrice: 52.5, currency: "USD", symbol: "REALTOKEN-A" }]);
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
/** RealT failed the last time it was asked, and its pause is over. */
const failedBefore = (cache: MemoryCacheStore) => cache.set(REGISTRY_FAILED, { ts: Date.now() - 31 * MINUTE }, HOUR);

test("RealT: a native coin never waits for the registry", async () => {
  const { calls, impl } = realtServices(never, never);
  const source = new RealTPriceSource(new MemoryCacheStore(), impl);
  const native: PricingToken = { key: "native@gnosis", contract: "native", symbol: "XDAI", chain: gnosis, isNative: true };
  assert.equal(await source.isKnownRealTContract(native), false);
  assert.equal(calls.registry, 0);
});

test("RealT: a registry that never answers costs one scan two seconds, and the next scans nothing", async (t) => {
  const cache = new MemoryCacheStore();
  await failedBefore(cache);
  const { calls, impl } = realtServices(never, gone);
  const scan = new RealTPriceSource(cache, impl);

  t.mock.timers.enable({ apis: ["setTimeout"] });
  let settled = false;
  const first = scan.isKnownRealTContract(realt(A)).then((known) => { settled = true; return known; });
  await flush();
  t.mock.timers.tick(1_900);
  await flush();
  assert.equal(settled, false, "a registry that answers within two seconds is still used");
  t.mock.timers.tick(100);
  assert.equal(await first, true, "recognised by its symbol: never priced from a pool");

  assert.equal(await scan.getTokenPriceUsd(realt(B)), null, "the other tokens of the scan do not wait");
  const next = new RealTPriceSource(cache, impl);
  assert.equal(await next.getTokenPriceUsd(realt(A)), null, "nor does the next scan, during the pause");
  assert.equal(calls.registry, 1);
});

test("RealT: a slow registry is waited for when RealT has not failed: its tokens do not all carry the usual symbol", async (t) => {
  const cache = new MemoryCacheStore();
  let answer: (response: Response) => void = () => undefined;
  const { impl } = realtServices(() => new Promise<Response>((resolve) => { answer = resolve; }), gone);

  t.mock.timers.enable({ apis: ["setTimeout"] });
  let known: boolean | undefined;
  const reading = new RealTPriceSource(cache, impl).isKnownRealTContract({ ...realt(A), symbol: "RT", name: "11222 Test St" }).then((value) => { known = value; });
  await flush();
  t.mock.timers.tick(10_000);
  await flush();
  assert.equal(known, undefined, "taken for an ordinary token, it would get the price of a pool");
  answer(registryRow());
  await reading;
  assert.equal(known, true);
});

test("RealT: an old failure says nothing of today: the registry is waited for again", async (t) => {
  const cache = new MemoryCacheStore();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-22T12:00:00Z") });
  let answer: (response: Response) => void = () => undefined;
  let registry: () => Response | Promise<Response> = () => new Response("timeout", { status: 522 });
  const { impl } = realtServices(() => registry(), gone);
  const unusual = { ...realt(A), symbol: "RT", name: "11222 Test St" };
  const lasting = new RealTPriceSource(cache, impl);
  await lasting.isKnownRealTContract(unusual);

  registry = () => new Promise<Response>((resolve) => { answer = resolve; });
  for (const source of [lasting, new RealTPriceSource(cache, impl)]) {
    t.mock.timers.tick(12 * HOUR);
    await cache.delete(REGISTRY);
    let known: boolean | undefined;
    const reading = source.isKnownRealTContract(unusual).then((value) => { known = value; });
    await flush();
    t.mock.timers.tick(10_000);
    await flush();
    assert.equal(known, undefined);
    answer(registryRow());
    await reading;
    assert.equal(known, true);
  }
});

test("RealT: while the registry is missing, its tokens are recognised by their name too, but not REG", async () => {
  const down = realtServices(() => new Response("timeout", { status: 522 }), gone);
  const scan = new RealTPriceSource(new MemoryCacheStore(), down.impl);
  assert.equal(await scan.isKnownRealTContract({ ...realt(A), symbol: "RT" }), true);
  assert.equal(await scan.isKnownRealTContract({ ...realt(B), symbol: "REG", name: "RealToken Ecosystem Governance" }), false);
  const up = new RealTPriceSource(new MemoryCacheStore(), realtServices(registryRow, gone).impl);
  assert.equal(await up.isKnownRealTContract({ ...realt(B), symbol: "RT" }), false, "a registry that does not list it decides");
});

test("RealT: a failure is remembered after its pause, until RealT answers again", async (t) => {
  const cache = new MemoryCacheStore();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-22T12:00:00Z") });
  await new RealTPriceSource(cache, realtServices(() => new Response("timeout", { status: 522 }), gone).impl).isKnownRealTContract(realt(A));

  t.mock.timers.tick(2 * HOUR);
  let settled = false;
  const reading = new RealTPriceSource(cache, realtServices(never, gone).impl).isKnownRealTContract(realt(A)).then(() => { settled = true; });
  await flush();
  t.mock.timers.tick(2_000);
  await flush();
  assert.equal(settled, true, "still down: two seconds, not the whole call");
  await reading;

  t.mock.timers.tick(HOUR);
  await new RealTPriceSource(cache, realtServices(registryRow, gone).impl).isKnownRealTContract(realt(A));
  assert.equal(await cache.get(REGISTRY_FAILED), undefined);
});

test("RealT: a clock that starts at zero is no failure, and a failure at that instant is one", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const cache = new MemoryCacheStore();
  const down = realtServices(gone, gone);
  const up = realtServices(registryRow, gone);
  const price = async (services: typeof up, store = cache) => (await new RealTPriceSource(store, services.impl).getTokenPriceUsd(realt(A)))?.priceUsd;

  assert.equal(await price(up, new MemoryCacheStore()), 52.5);
  assert.equal(await price(down), undefined);
  assert.equal(await price(up), undefined);
  assert.deepEqual([up.calls.registry, down.calls.registry], [1, 1]);

  t.mock.timers.tick(31 * MINUTE);
  assert.equal(await price(up), 52.5);
  assert.equal(await cache.get(REGISTRY_FAILED) ?? null, null);
});

test("RealT: a registry that answers too late serves the next scan", async (t) => {
  const cache = new MemoryCacheStore();
  await failedBefore(cache);
  let answer: (response: Response) => void = () => undefined;
  const { calls, impl } = realtServices(() => new Promise<Response>((resolve) => { answer = resolve; }), gone);

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = new RealTPriceSource(cache, impl).getTokenPriceUsd(realt(A));
  await flush();
  t.mock.timers.tick(2_000);
  assert.equal(await first, null);

  answer(registryRow());
  await flush();
  const next = await new RealTPriceSource(cache, impl).getTokenPriceUsd(realt(A));
  assert.equal(next?.priceUsd, 52.5, "the pause does not hide a registry that arrived since");
  assert.equal(calls.registry, 1);
});

test("RealT: a stale registry is served during the pause without asking again", async () => {
  const cache = new MemoryCacheStore();
  await cache.set(REGISTRY, { ts: Date.now() - 7 * HOUR, entries: [[A, { priceUsd: 40, currency: "USD", symbol: "REALTOKEN-A" }]] });
  const down = realtServices(() => new Response("timeout", { status: 522 }), gone);
  for (let scan = 0; scan < 3; scan++) {
    const price = await new RealTPriceSource(cache, down.impl).getTokenPriceUsd(realt(A));
    assert.equal(price?.priceUsd, 40);
  }
  assert.equal(down.calls.registry, 1, "one attempt per pause, whatever the number of scans");
});

test("RealT: a catalogue that is gone is asked once per pause, not once per token and per scan", async () => {
  const cache = new MemoryCacheStore();
  await cache.set(REGISTRY_FAILED, { ts: Date.now() }, HOUR);
  const { calls, impl } = realtServices(never, gone);
  const scan = new RealTPriceSource(cache, impl);
  assert.equal(await scan.getTokenPriceUsd(realt(A)), null);
  assert.equal(await scan.getTokenPriceUsd(realt(B, "18433")), null);
  assert.equal(await new RealTPriceSource(cache, impl).getTokenPriceUsd(realt(A)), null);
  assert.equal(calls.catalogue, 1);
});

test("RealT: the catalogue is asked again after its pause", async () => {
  const cache = new MemoryCacheStore();
  await cache.set(REGISTRY_FAILED, { ts: Date.now() }, HOUR);
  await cache.set(CATALOGUE_FAILED, { ts: Date.now() - 31 * MINUTE }, HOUR);
  const product = { id: 1, name: "11222 Test St, Detroit", prices: { price: "50460000", currency_code: "USD", currency_minor_unit: 6 } };
  const { calls, impl } = realtServices(never, () => Response.json([product]));
  const price = await new RealTPriceSource(cache, impl).getTokenPriceUsd(realt(A));
  assert.equal(price?.priceUsd, 50.46);
  assert.equal(calls.catalogue, 1);
});

test("RealT: a token the registry does not hold gets no price from its name", async () => {
  const product = { id: 1, name: "11222 Test St, Detroit", prices: { price: "50460000", currency_code: "USD", currency_minor_unit: 6 } };
  const { calls, impl } = realtServices(registryRow, () => Response.json([product]));
  const source = new RealTPriceSource(new MemoryCacheStore(), impl);
  assert.equal((await source.getTokenPriceUsd(realt(A)))?.priceUsd, 52.5);
  assert.equal(await source.getTokenPriceUsd(realt(B)), null);
  assert.equal(calls.catalogue, 0);
});

test("RealT: one token's name never pauses the catalogue for the others", async () => {
  const cache = new MemoryCacheStore();
  await cache.set(REGISTRY_FAILED, { ts: Date.now() }, HOUR);
  let answer = 414;
  const { calls, impl } = realtServices(never, () => new Response("", { status: answer }));
  const source = new RealTPriceSource(cache, impl);
  assert.equal(await source.getTokenPriceUsd(realt(A, "9".repeat(5_000))), null);
  assert.equal(calls.catalogue, 0, "no RealT name is that long");
  await source.getTokenPriceUsd(realt(A));
  answer = 503;
  await source.getTokenPriceUsd(realt(B));
  await source.getTokenPriceUsd(realt(A));
  assert.equal(calls.catalogue, 2, "a refused search pauses nothing, a failing service does");
});
