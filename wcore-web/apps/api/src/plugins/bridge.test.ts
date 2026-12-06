import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import type { BridgeProviderId, BridgeProviderResult } from "@wcore/shared";

import { createLifiAdapter } from "../bridge/lifi.js";
import { createRelayAdapter } from "../bridge/relay.js";
import { noExecution } from "../bridge/test-support.js";
import type { ProviderAdapter } from "../bridge/types.js";
import { bridgePlugin, type BridgePluginDeps } from "./bridge.js";

const registry = [
  { key: "BASE", chainId: 8453, name: "Base" },
  { key: "OP", chainId: 10, name: "Optimism" },
];
const ZERO = "0x0000000000000000000000000000000000000000";
const good = { fromChainId: 8453, toChainId: 10, fromToken: ZERO, toToken: ZERO, amountRaw: "1000" };

type Fake = ProviderAdapter & { calls: number };
function fake(id: BridgeProviderId, over: Partial<ProviderAdapter> = {}): Fake {
  const a: Fake = {
    calls: 0,
    id,
    enabled: true,
    listChains: async () => new Map([[8453, "base"], [10, "optimism"]]),
    listTokens: async () => [{ address: ZERO, symbol: id, decimals: 18, native: true }],
    quote: async () => ({ provider: id, status: "no_route", routes: [] }),
    ...noExecution,
    ...over,
  };
  const quote = a.quote;
  a.quote = async (req, signal) => {
    a.calls += 1;
    return quote(req, signal);
  };
  return a;
}

async function make(adapters: ProviderAdapter[], opts: Partial<BridgePluginDeps> = {}, logs?: string[]) {
  const app = Fastify(logs ? { logger: { level: "trace", stream: { write: (line: string) => void logs.push(line) } } } : {});
  await app.register(bridgePlugin, { adapters, chains: () => registry, lifiKeyed: true, ...opts });
  return app;
}
const post = (app: Awaited<ReturnType<typeof make>>, body: object) => app.inject({ method: "POST", url: "/api/bridge/quotes", payload: body });
const statuses = (res: { json(): { results: BridgeProviderResult[] } }) => res.json().results.map((r) => r.status);

test("rejects bad requests without calling providers", async () => {
  const lifi = fake("lifi");
  const app = await make([lifi]);
  const bad = [{ fromChainId: 424242 }, { fromChainId: 8333 }, { toChainId: 8453 }, { fromToken: "x" }, { amountRaw: "0" }, { amountRaw: "-1" }, { amountRaw: "1.5" }, { fromChainId: "8453" }];
  for (const patch of bad) assert.equal((await post(app, { ...good, ...patch })).statusCode, 400, JSON.stringify(patch));
  assert.equal(lifi.calls, 0);
});

test("one slow or broken provider does not hide the other", async () => {
  const hangs = fake("lifi", { quote: (_req, signal) => new Promise((_ok, ko) => signal.addEventListener("abort", () => ko(new Error("aborted")))) });
  const ok = fake("relay", { quote: async () => ({ provider: "relay", status: "ok", routes: [] }) });
  // AbortSignal.timeout does not keep the process alive by itself.
  const keep = setTimeout(() => {}, 5000);
  const res = await post(await make([hangs, ok], { timeoutMs: 20 }), good);
  clearTimeout(keep);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(statuses(res), ["unavailable", "ok"]);
});

test("answers unsupported or disabled without a quote call", async () => {
  const lacks = fake("lifi", { listChains: async () => new Map([[8453, "base"]]) });
  const off = fake("relay", { enabled: false });
  assert.deepEqual(statuses(await post(await make([lacks, off]), good)), ["unsupported", "disabled"]);
  assert.equal(lacks.calls + off.calls, 0);
});

test("asks the provider anyway when its chain list never answered", async () => {
  const blind = fake("lifi", { listChains: async () => { throw new Error("down"); } });
  assert.deepEqual(statuses(await post(await make([blind]), good)), ["no_route"]);
});

test("caches identical quotes for 30 s, but not failures", async () => {
  let t = 0;
  const steady = fake("lifi");
  const flaky = fake("relay", { quote: async () => ({ provider: "relay", status: "unavailable", routes: [] }) });
  const app = await make([steady, flaky], { now: () => t });
  await post(app, good);
  await post(app, good);
  assert.deepEqual([steady.calls, flaky.calls], [1, 2]);
  t = 30_001;
  await post(app, good);
  assert.equal(steady.calls, 2);
});

test("returns quota when the provider budget is spent, without calling", async () => {
  const lifi = fake("lifi");
  const app = await make([lifi], { limits: { lifi: { limit: 0, windowMs: 1000 } } });
  assert.deepEqual(statuses(await post(app, good)), ["quota"]);
  assert.equal(lifi.calls, 0);
});

test("limits a visitor, more tightly without a LI.FI key", async () => {
  for (const [lifiKeyed, max] of [[true, 10], [false, 5]] as const) {
    const app = await make([fake("lifi")], { lifiKeyed });
    for (let i = 0; i < max; i++) assert.equal((await post(app, good)).statusCode, 200);
    const over = await post(app, good);
    assert.equal(over.statusCode, 429);
    assert.equal(over.json().error, "rate_limited");
  }
});

test("serves the chains and the tokens of the first provider listing the chain", async () => {
  const lifi = fake("lifi", { listChains: async () => new Map([[8453, "bas"]]) });
  const app = await make([lifi, fake("relay")]);
  const chains = (await app.inject("/api/bridge/chains")).json();
  assert.equal(chains.chains.length, 2);
  const tokens = async (id: number | string) => (await app.inject(`/api/bridge/tokens?chainId=${id}`));
  assert.equal((await tokens(8453)).json().tokens[0].symbol, "lifi");
  assert.equal((await tokens(10)).json().tokens[0].symbol, "relay");
  assert.equal((await tokens(424242)).statusCode, 400);
  assert.equal((await tokens("x")).statusCode, 400);
});

test("a token list failure is an error, not an empty list", async () => {
  const lifi = fake("lifi", { listTokens: async () => { throw new Error("down"); } });
  assert.equal((await (await make([lifi])).inject("/api/bridge/tokens?chainId=8453")).statusCode, 502);
});

test("shares one token call and remembers a failure for a minute", async () => {
  let t = 0;
  let calls = 0;
  const lifi = fake("lifi", { listTokens: async () => { calls += 1; throw new Error("down"); } });
  const app = await make([lifi], { now: () => t });
  const get = () => app.inject("/api/bridge/tokens?chainId=8453");
  assert.deepEqual((await Promise.all([get(), get(), get()])).map((r) => r.statusCode), [502, 502, 502]);
  t = 59_999;
  assert.equal((await get()).statusCode, 502);
  assert.equal(calls, 1);
  t = 60_001;
  await get();
  assert.equal(calls, 2);
});

test("token calls to a provider stay inside their own budget", async () => {
  let calls = 0;
  const lifi = fake("lifi", { listTokens: async () => { calls += 1; return []; } });
  const app = await make([lifi], { tokenLimit: { limit: 1, windowMs: 60_000 } });
  assert.equal((await app.inject("/api/bridge/tokens?chainId=8453")).statusCode, 200);
  assert.equal((await app.inject("/api/bridge/tokens?chainId=10")).statusCode, 502);
  assert.equal((await app.inject("/api/bridge/tokens?chainId=8453")).statusCode, 200);
  assert.equal(calls, 1);
});

test("a chain answer built on a stale list is not cached by browsers", async () => {
  const fresh = await (await make([fake("lifi")])).inject("/api/bridge/chains");
  assert.equal(fresh.headers["cache-control"], "public, max-age=300");
  const stale = await (await make([fake("lifi", { listChains: async () => { throw new Error("down"); } })])).inject("/api/bridge/chains");
  assert.equal(stale.headers["cache-control"], "no-store");
});

test("never returns or logs a key", async () => {
  const boom = (async () => { throw new Error("SECRET-L SECRET-R"); }) as typeof fetch;
  const logs: string[] = [];
  const app = await make([createLifiAdapter({ fetch: boom, apiKey: "SECRET-L" }), createRelayAdapter({ fetch: boom, apiKey: "SECRET-R" })], {}, logs);
  const bodies = [await post(app, good), await app.inject("/api/bridge/chains"), await app.inject("/api/bridge/tokens?chainId=8453")].map((r) => r.body);
  assert.ok(logs.length > 0);
  assert.doesNotMatch(bodies.join() + logs.join(), /SECRET-/);
});
