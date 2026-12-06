import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import Fastify from "fastify";
import { checkPrepared, type PreparedBridge } from "@wcore/shared";

import { createLifiAdapter } from "../bridge/lifi.js";
import { createRelayAdapter } from "../bridge/relay.js";
import { noExecution } from "../bridge/test-support.js";
import type { ProviderAdapter } from "../bridge/types.js";
import { bridgePlugin, type BridgePluginDeps } from "./bridge.js";

const fx = (name: string) => JSON.parse(readFileSync(new URL(`../bridge/fixtures/${name}`, import.meta.url), "utf8"));
const ZERO = "0x0000000000000000000000000000000000000000";
const USER = "0x000000000000000000000000000000000000dEaD";
const SECRET = "SECRET-KEY-VALUE";
const registry = [
  { key: "BASE", chainId: 8453, name: "Base" },
  { key: "ARB", chainId: 42161, name: "Arbitrum" },
];
const USDC_BASE = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const USDC_ARB = "0xaf88d065e77c8cc2239327c5edb3a432268e5831";
const body = { provider: "lifi", fromChainId: 8453, toChainId: 42161, fromToken: USDC_BASE, toToken: USDC_ARB, amountRaw: "10000000", user: USER };
const setWord = (data: string, index: number, word: string) => data.slice(0, 10 + index * 64) + word + data.slice(10 + index * 64 + 64);

/** A provider-like fetch: chain lists and the recorded quote, nothing else. */
function providerFetch(quote: unknown, seen: string[] = [], toSymbol = "USDC") {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push(`${init?.method ?? "GET"} ${url}`);
    if (url.includes("/tokens")) {
      const token = (address: string, symbol: string) => ({ address, symbol, decimals: 6, name: symbol });
      return new Response(JSON.stringify({ tokens: { "8453": [token(USDC_BASE, "USDC")], "42161": [token(USDC_ARB, toSymbol)] } }));
    }
    if (url.includes("/chains")) return new Response(JSON.stringify({ chains: [{ id: 8453, key: "bas", name: "base" }, { id: 42161, key: "arb", name: "arbitrum" }] }));
    return new Response(JSON.stringify(quote));
  }) as typeof fetch;
}

async function make(adapters: ProviderAdapter[], opts: Partial<BridgePluginDeps> = {}, logs?: string[]) {
  const app = Fastify(logs ? { logger: { level: "trace", stream: { write: (line: string) => void logs.push(line) } } } : {});
  await app.register(bridgePlugin, { adapters, chains: () => registry, lifiKeyed: true, ...opts });
  return app;
}
const prepare = (app: Awaited<ReturnType<typeof make>>, over: object = {}) => app.inject({ method: "POST", url: "/api/bridge/prepare", payload: { ...body, ...over } });
const stub = (id: "lifi" | "relay", over: Partial<ProviderAdapter> = {}): ProviderAdapter & { calls: { chains: number; prepare: number } } => {
  const calls = { chains: 0, prepare: 0 };
  return Object.assign(
    {
      id,
      enabled: true,
      listChains: async () => {
        calls.chains += 1;
        return new Map([[8453, "bas"], [42161, "arb"]]);
      },
      listTokens: async () => [],
      quote: async () => ({ provider: id, status: "no_route" as const, routes: [] }),
      ...noExecution,
      ...over,
    },
    { calls },
  );
};

test("with the switch off (default) prepare does not exist and nothing is asked of anyone", async () => {
  const lifi = stub("lifi", { prepare: async () => { calls += 1; return { status: "unavailable" }; } });
  let calls = 0;
  for (const deps of [{}, { executionEnabled: false }]) {
    const app = await make([lifi], deps);
    const res = await prepare(app);
    assert.equal(res.statusCode, 404);
    assert.equal(res.json().error, "execution_disabled");
    // even a malformed request gets the same answer: the route reveals nothing while off
    assert.equal((await prepare(app, { user: "nope" })).statusCode, 404);
    assert.deepEqual((await app.inject("/api/bridge/config")).json(), { executionEnabled: false });
  }
  assert.equal(calls, 0);
  assert.equal(lifi.calls.chains, 0);
});

test("the switch is reported by the API, no-store", async () => {
  const app = await make([stub("lifi")], { executionEnabled: true });
  const res = await app.inject("/api/bridge/config");
  assert.deepEqual(res.json(), { executionEnabled: true });
  assert.equal(res.headers["cache-control"], "no-store");
});

test("a recorded LI.FI quote goes out as a prepared quote that the shared check accepts", async () => {
  const seen: string[] = [];
  const app = await make([createLifiAdapter({ fetch: providerFetch(fx("lifi-quote-usdc.json"), seen), apiKey: undefined })], { executionEnabled: true });
  const res = await prepare(app);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["cache-control"], "no-store");
  const out = res.json() as { status: string; prepared: PreparedBridge };
  assert.equal(out.status, "ok");
  const { user: _u, provider: _p, ...request } = body;
  const meta = { symbol: "USDC", decimals: 6 };
  const checked = checkPrepared(out.prepared, { walletAddress: USER, walletChainId: 8453, executableChainIds: new Set([8453]), request, fromTokenMeta: meta, toTokenMeta: meta, now: out.prepared.preparedAt + 1000 });
  assert.equal(checked.ok, true);
  assert.ok(seen.some((s) => s.includes("/quote?") && s.includes("fromAddress=")));
});

test("a hostile provider answer is refused on the server and its transaction never leaves", async () => {
  const hostile = fx("lifi-quote-usdc.json");
  // receiver word replaced by another address
  hostile.transactionRequest.data = setWord(hostile.transactionRequest.data, 8, "000000000000000000000000000000000000000000000000000000000000beef");
  assert.notEqual(hostile.transactionRequest.data, fx("lifi-quote-usdc.json").transactionRequest.data);
  const res = await prepare(await make([createLifiAdapter({ fetch: providerFetch(hostile), apiKey: undefined })], { executionEnabled: true }));
  const out = res.json();
  assert.equal(out.status, "refused");
  assert.ok(out.reasons.some((r: { code: string }) => r.code === "receiver"));
  assert.equal("prepared" in out, false);
  assert.equal(JSON.stringify(out).includes(hostile.transactionRequest.data), false);
  // another contract
  const other = fx("lifi-quote-usdc.json");
  other.transactionRequest.to = "0x000000000000000000000000000000000000bEEF";
  const out2 = (await prepare(await make([createLifiAdapter({ fetch: providerFetch(other), apiKey: undefined })], { executionEnabled: true }))).json();
  assert.equal(out2.status, "refused");
  assert.ok(out2.reasons.some((r: { code: string }) => r.code === "contract_not_listed"));
});

test("a call WCORE cannot decode completely, or a minimum tied to another asset, is refused on the server", async () => {
  // truncated by one word after the facet data: not an exact layout
  const cut = fx("lifi-quote-usdc.json");
  cut.transactionRequest.data = cut.transactionRequest.data.slice(0, -64);
  const out = (await prepare(await make([createLifiAdapter({ fetch: providerFetch(cut), apiKey: undefined })], { executionEnabled: true }))).json();
  assert.equal(out.status, "refused");
  assert.ok(out.reasons.some((r: { code: string }) => r.code === "calldata"));
  // the arrival token is another asset in the token list: no minimum can be tied to the call
  const unbound = (await prepare(await make([createLifiAdapter({ fetch: providerFetch(fx("lifi-quote-usdc.json"), [], "WETH"), apiKey: undefined })], { executionEnabled: true }))).json();
  assert.equal(unbound.status, "refused");
  assert.ok(unbound.reasons.some((r: { code: string }) => r.code === "minimum_unbound"));
});

test("bad requests are 400 before any provider call", async () => {
  const lifi = stub("lifi", { prepare: async () => { throw new Error("must not be called"); } });
  const app = await make([lifi], { executionEnabled: true });
  const bad = [{ user: "0x1" }, { user: undefined }, { provider: "other" }, { fromChainId: 424242 }, { toChainId: 8453 }, { amountRaw: "0" }, { amountRaw: "1.5" }, { tool: "a b" }];
  for (const patch of bad) assert.equal((await prepare(app, patch)).statusCode, 400, JSON.stringify(patch));
  assert.equal(lifi.calls.prepare, 0);
});

test("unsupported, disabled, rate limit and provider budget", async () => {
  const lacks = stub("lifi", { listChains: async () => new Map([[8453, "bas"]]) });
  assert.deepEqual((await prepare(await make([lacks], { executionEnabled: true }))).json(), { status: "unsupported" });
  const off = stub("relay", { enabled: false });
  assert.deepEqual((await prepare(await make([off], { executionEnabled: true }), { provider: "relay" })).json(), { status: "disabled" });
  const ok = stub("lifi", { prepare: async () => ({ status: "quota" as const }) });
  const limited = await make([ok], { executionEnabled: true, prepareLimit: { limit: 2, windowMs: 60_000 } });
  assert.equal((await prepare(limited)).statusCode, 200);
  assert.equal((await prepare(limited)).statusCode, 200);
  assert.equal((await prepare(limited)).statusCode, 429);
  const spent = await make([stub("lifi")], { executionEnabled: true, limits: { lifi: { limit: 0, windowMs: 1000 } } });
  assert.deepEqual((await prepare(spent)).json(), { status: "quota" });
});

test("fees are passed to the provider only when configured", async () => {
  let seen: unknown;
  const relay = stub("relay", { prepare: async (req) => { seen = req; return { status: "unavailable" as const }; } });
  await prepare(await make([relay], { executionEnabled: true }), { provider: "relay" });
  assert.equal((seen as { fee: unknown }).fee, null);
  const fees = { lifi: null, lifiIntegrator: undefined, relay: { bps: 40, collector: "0x000000000000000000000000000000000000beef" } };
  await prepare(await make([relay], { executionEnabled: true, fees }), { provider: "relay" });
  assert.deepEqual((seen as { fee: unknown }).fee, fees.relay);
});

test("no key shows up in any answer or log", async () => {
  const logs: string[] = [];
  const lifi = createLifiAdapter({ fetch: (async () => { throw new Error(`boom ${SECRET}`); }) as typeof fetch, apiKey: SECRET });
  const relay = createRelayAdapter({ fetch: (async () => { throw new Error(`boom ${SECRET}`); }) as typeof fetch, apiKey: SECRET });
  const app = await make([lifi, relay], { executionEnabled: true }, logs);
  const answers = [
    await prepare(app),
    await prepare(app, { provider: "relay" }),
    await app.inject(`/api/bridge/status?provider=lifi&fromChainId=8453&toChainId=42161&txHash=0x${"ab".repeat(32)}`),
    await app.inject(`/api/bridge/status?provider=relay&fromChainId=8453&toChainId=42161&requestId=0x${"ab".repeat(32)}`),
  ];
  for (const res of answers) assert.equal(res.body.includes(SECRET), false);
  assert.equal(logs.join("\n").includes(SECRET), false);
});

test("status: strict inputs, provider reading, short cache and a visitor limit", async () => {
  let t = 0;
  let asked = 0;
  const lifi = stub("lifi", { status: async () => { asked += 1; return { state: "pending" as const, destTxHash: null }; } });
  const app = await make([lifi], { now: () => t, statusLimit: { limit: 4, windowMs: 60_000 } });
  const hash = `0x${"ab".repeat(32)}`;
  const q = (extra = "") => app.inject(`/api/bridge/status?provider=lifi&fromChainId=8453&toChainId=42161&txHash=${hash}${extra}`);
  assert.equal((await app.inject("/api/bridge/status?provider=lifi&fromChainId=8453&toChainId=42161")).statusCode, 400);
  assert.equal((await app.inject("/api/bridge/status?provider=lifi&fromChainId=8453&toChainId=42161&txHash=0x12")).statusCode, 400);
  assert.equal((await app.inject(`/api/bridge/status?provider=relay&fromChainId=8453&toChainId=42161&txHash=${hash}`)).statusCode, 400);
  assert.equal((await app.inject(`/api/bridge/status?provider=zzz&fromChainId=8453&toChainId=42161&txHash=${hash}`)).statusCode, 400);
  const first = await q();
  assert.deepEqual(first.json(), { state: "pending", destTxHash: null });
  assert.equal(first.headers["cache-control"], "no-store");
  await q();
  assert.equal(asked, 1);
  t = 5_001;
  await q();
  assert.equal(asked, 2);
  assert.equal((await q()).statusCode, 200); // fourth request of the window
  assert.equal((await q()).statusCode, 429);
});
