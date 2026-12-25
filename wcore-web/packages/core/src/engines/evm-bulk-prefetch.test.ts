import { test } from "node:test";
import assert from "node:assert/strict";
import { getEvmWalletAssets } from "./evm-scan.js";
import { getEvmWalletsAssets } from "./evm-batch.js";
import { onchainReader } from "./evm-pricing.js";
import { MemoryPricingCache } from "../pricing/index.js";
import { gtConfirmMarkerKey } from "../pricing/markers.js";
import { TOKEN_REGISTRY } from "../tokens/registry.js";

const OWNER = "0x17d518736ee9341dcdc0a2498e013d33cfcdd080";
const TOKEN = "0x1111111111111111111111111111111111111111";

/** Discovery, dispatcher and RPC stubs that give the scan one token with a balance. */
function scanHarness(batches: {
  onLlama: () => Promise<Map<string, number>>;
  onGt: () => Promise<Map<string, number>>;
}, priceCache: MemoryPricingCache, over: { contract?: string; batch?: boolean; customTokens?: string[]; ownedContracts?: string[]; signal?: AbortSignal; cache?: unknown; onPrice?: () => void; onDex?: () => Promise<unknown>; onNativePrice?: () => void } = {}) {
  const discovery = {
    async discoverTokensForWallet() {
      return [{ contract: over.contract ?? TOKEN, symbol: "TKN", name: "Token", decimals: 18 }];
    },
  };
  const dispatcher = {
    async run<T>(_e: ReadonlyArray<string>, call: (endpoint: string, opts: unknown) => Promise<T>) {
      const value = await call("https://rpc.example", {});
      return { consensus: true, value, votes: 1, total: 1, attempts: [] };
    },
  };
  const rpc = {
    async getBalance(): Promise<bigint> { return 0n; },
    async blockNumber(): Promise<bigint> { return 100n; },
    async call(): Promise<string> { return "0x"; },
    async ethCall(): Promise<string> {
      return "0x" + 1_000_000_000_000_000_000n.toString(16).padStart(64, "0");
    },
  };
  const none = { getTokenPriceUsd: async () => { over.onPrice?.(); return null; }, getNativePriceUsd: async () => { over.onNativePrice?.(); return null; } };
  const sources = {
    defillama: { ...none, batchTokenPrices: batches.onLlama },
    geckoterminal: { ...none, batchTokenPrices: batches.onGt },
    dexscreener: over.onDex ? { getTokenPriceUsd: over.onDex } : none,
    coingecko: none,
    jupiter: { getTokenPriceUsd: async () => null },
    onchainV3: { getTokenPriceUsd: async () => null },
  };

  const opts = {
    dispatcher: dispatcher as never,
    rpc: rpc as never,
    sources: sources as never,
    tokenDiscovery: discovery as never,
    sharedPriceCache: priceCache,
    fxRate: 1,
    ...(over.customTokens ? { customTokens: over.customTokens } : {}),
    ...(over.ownedContracts ? { ownedContracts: over.ownedContracts } : {}),
    ...(over.signal ? { signal: over.signal } : {}),
    ...(over.cache ? { cache: over.cache as never } : {}),
  };
  return over.batch
    ? getEvmWalletsAssets([OWNER], "base", opts).then((scan) => scan.wallets[0]!.assets)
    : getEvmWalletAssets(OWNER, "base", opts);
}

/** The prefetch is only useful if the scanned token ends up carrying its price. */
function tokenPrice(result: { tokens: Array<{ contract: string; priceEur: number | null }> }) {
  return result.tokens.find((t) => t.contract.toLowerCase() === TOKEN)?.priceEur ?? null;
}

test("the two bulk prefetches are issued together, not one after the other", async () => {
  let inFlight = 0;
  let peak = 0;
  const slow = async () => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 40));
    inFlight--;
    return new Map<string, number>();
  };

  await scanHarness({ onLlama: slow, onGt: slow }, new MemoryPricingCache());

  // Awaiting them in sequence made every scan pay both latencies in a row, for two
  // single-call prefetches that have nothing to do with each other.
  assert.equal(peak, 2, `both prefetches must overlap, peak was ${peak}`);
});

// LINK on Arc (2026-12-23): GeckoTerminal quoted 2.7 times its price, close enough to pass as agreement within 3x.
test("DefiLlama keeps its price for a contract GeckoTerminal also quotes, as in the per-token cascade", async () => {
  const priceCache = new MemoryPricingCache();
  priceCache.setMarker(gtConfirmMarkerKey("base", TOKEN), "GT_OK");
  const result = await scanHarness({
    // GeckoTerminal answers last in wall-clock terms; precedence must not depend on that.
    onLlama: async () => new Map([[TOKEN, 10]]),
    onGt: async () => {
      await new Promise((r) => setTimeout(r, 30));
      return new Map([[TOKEN, 27]]);
    },
  }, priceCache);

  assert.equal(tokenPrice(result as never), 10);
});

test("one prefetch failing does not lose the other", async () => {
  const priceCache = new MemoryPricingCache();
  priceCache.setMarker(gtConfirmMarkerKey("base", TOKEN), "GT_OK");
  const result = await scanHarness({
    onLlama: async () => { throw new Error("llama down"); },
    onGt: async () => new Map([[TOKEN, 7]]),
  }, priceCache);

  assert.equal(tokenPrice(result as never), 7, "a failing batch must degrade only its own source");
});

test("an unconfirmed GeckoTerminal bulk price is not served (IJN drained-pool price)", async () => {
  const priceCache = new MemoryPricingCache();
  const result = await scanHarness({
    onLlama: async () => new Map<string, number>(),
    onGt: async () => new Map([[TOKEN, 0.000214]]),
  }, priceCache);

  // No DefiLlama agreement and no GT_OK marker: the token goes through the per-token
  // cascade (all sources null here) instead of trusting the simple price blindly.
  assert.equal(tokenPrice(result as never), null);
});

test("a GeckoTerminal bulk price diverging from DefiLlama by more than 3x is dropped", async () => {
  const priceCache = new MemoryPricingCache();
  const result = await scanHarness({
    onLlama: async () => new Map([[TOKEN, 10]]),
    onGt: async () => new Map([[TOKEN, 47]]),
  }, priceCache);

  assert.equal(tokenPrice(result as never), 10, "DefiLlama stays when GeckoTerminal disagrees");
});

test("a token sent by anyone gets no value its pool could not pay, in both scans", async () => {
  // The wallet holds one token, priced by GeckoTerminal alone: the depth of its pools is unknown.
  const read = async (price: number, over: { batch?: boolean; customTokens?: string[]; ownedContracts?: string[] }) => {
    const priceCache = new MemoryPricingCache();
    priceCache.setMarker(gtConfirmMarkerKey("base", TOKEN), "GT_OK");
    const result = await scanHarness({ onLlama: async () => new Map(), onGt: async () => new Map([[TOKEN, price]]) }, priceCache, over);
    const held = result.tokens.find((t) => t.contract.toLowerCase() === TOKEN)!;
    assert.equal(held.balance, 1, "the token itself is still shown");
    assert.ok(!result.errors?.some((error) => /TKN/.test(error)), "an unpriced token is not a failure of the scan");
    return [held.priceEur, held.valueEur, held.priceSource, result.totalValueEur];
  };
  for (const batch of [false, true]) {
    assert.deepEqual(await read(400, { batch }), [400, 400, "gt-batch", 400], `batch ${batch}`);
    assert.deepEqual(await read(90_000, { batch }), [null, null, null, 0], `batch ${batch}`);
    assert.deepEqual(await read(90_000, { batch, customTokens: [TOKEN] }), [90_000, 90_000, "gt-batch", 90_000], "asked for by its owner");
  }
  assert.deepEqual(await read(90_000, { customTokens: [TOKEN], ownedContracts: [] }), [null, null, null, 0], "asked for, but not among the holdings the caller names");
  assert.deepEqual(await read(90_000, { ownedContracts: [TOKEN.toUpperCase().replace("0X", "0x")] }), [90_000, 90_000, "gt-batch", 90_000], "a named holding");
});

test("a token of our own list has a wider limit, not none, in both scans", async () => {
  const contract = TOKEN_REGISTRY.BASE!.find((t) => t.symbol === "LOUDER")!.contract.toLowerCase();
  for (const batch of [false, true]) {
    const read = async (price: number, over: { customTokens?: string[] } = {}) => {
      const priceCache = new MemoryPricingCache();
      priceCache.setMarker(gtConfirmMarkerKey("base", contract), "GT_OK");
      const result = await scanHarness({ onLlama: async () => new Map(), onGt: async () => new Map([[contract, price]]) }, priceCache, { batch, contract, ...over });
      return result.tokens.find((t) => t.contract.toLowerCase() === contract)!.valueEur;
    };
    assert.equal(await read(9_000), 9_000, `batch ${batch}`);
    assert.equal(await read(90_000), null, `batch ${batch}`);
    assert.equal(await read(90_000, { customTokens: [contract] }), 90_000, "asked for by its owner");
  }
});

test("no token is priced once the caller has left, and nothing half priced is kept", async () => {
  for (const batch of [false, true]) {
    const ctrl = new AbortController();
    const kept: string[] = [];
    const cache = { get: async () => null, mget: async (keys: string[]) => keys.map(() => null), delete: async () => {}, set: async (key: string) => { kept.push(key); } };
    let asked = 0, askedLate = 0;
    const result = await scanHarness({ onLlama: async () => { ctrl.abort(); return new Map(); }, onGt: async () => new Map() }, new MemoryPricingCache(), {
      batch, signal: ctrl.signal, cache, onPrice: () => { asked += 1; }, onNativePrice: () => { if (ctrl.signal.aborted) askedLate += 1; },
    });
    assert.deepEqual([asked, askedLate], [0, 0], `batch ${batch}: no price is asked, native coin included`);
    assert.deepEqual(result.tokens.map((t) => [t.balance, t.priceEur]), [[1, null]], "the balance was read, and stays");
    assert.ok(result.errors.some((e) => e.startsWith("[DEGRADED] base pricing stopped")), result.errors.join(" | "));
    assert.deepEqual(kept.filter((key) => key.startsWith("bal_cache") || key.includes("emptyWallet")), [], "the next scan starts afresh");
  }
});

test("a price search already begun goes no further once the caller has left", async () => {
  for (const batch of [false, true]) {
    const ctrl = new AbortController();
    let asked = 0;
    await scanHarness({ onLlama: async () => new Map(), onGt: async () => new Map() }, new MemoryPricingCache(), {
      batch, signal: ctrl.signal, onPrice: () => { asked += 1; ctrl.abort(); },
    });
    assert.equal(asked, 1, `batch ${batch}: the other sources are left alone`);
  }
});

const word = (n: number) => n.toString(16).padStart(64, "0");
/** What Multicall3 answers when each call returns one number. */
const grouped = (values: number[]) =>
  `0x${word(32)}${word(values.length)}${values.map((_, i) => word((values.length + i * 4) * 32)).join("")}${values.map((v) => `${word(1)}${word(64)}${word(32)}${word(v)}`).join("")}`;
const now = () => Math.floor(Date.now() / 1000);
const nodes = (count: number) => Array.from({ length: count }, (_, i) => `https://node.example:${9000 + i}`);
const nodeIndex = (endpoint: string) => Number(new URL(endpoint).port) - 9000;
const TWO_READS = [{ to: TOKEN, data: "0x01" }, { to: TOKEN, data: "0x02" }];

test("a price read on the chain needs two nodes that say the same", async () => {
  const read = async (values: Array<number | null>) => {
    const asked: string[] = [], clock = now(); // one clock for all nodes: a second passing between two of them is a disagreement
    const rpc = {
      async call(endpoint: string, method: string) {
        if (method === "eth_blockNumber") return "0x64";
        asked.push(endpoint);
        const value = values[nodeIndex(endpoint)];
        if (value == null) throw new Error("HTTP 503");
        return grouped([value, value, clock]);
      },
    };
    const rows = await onchainReader("base", nodes(values.length), rpc as never).batch(TWO_READS);
    assert.equal(rows[0], rows[1]);
    return [rows[0] && Number(rows[0]), asked.length];
  };
  assert.deepEqual(await read([10, 10, 10]), [10, 2], "one request per node, however many reads");
  assert.deepEqual(await read([11, 10, 10]), [10, 3], "the first to answer does not decide");
  assert.deepEqual(await read([11, null, null]), [null, 3], "alone, it proves nothing");
  assert.deepEqual(await read([11]), [11, 1], "a chain with a single node has nobody else to ask");
});

test("both nodes read a pool at the same block, one that each of them has", async () => {
  const read = async (heads: Array<number | null>) => {
    let headReads = 0;
    const clock = now();
    const rpc = {
      async call(endpoint: string, method: string, params: unknown[]) {
        const head = heads[nodeIndex(endpoint)];
        if (head == null) throw new Error("HTTP 503");
        if (method === "eth_blockNumber") { headReads += 1; return `0x${head.toString(16)}`; }
        // A pool that moves with every block, as busy ones do.
        const at = params[1] === "latest" ? head : Number(params[1]);
        if (at > head) throw new Error("header not found");
        return grouped([at, at, clock - (1_003 - at)]);
      },
    };
    const reader = onchainReader("base", nodes(heads.length), rpc as never);
    const [first, second] = [await reader.batch(TWO_READS), await reader.batch(TWO_READS)];
    assert.deepEqual(first, second);
    assert.ok(headReads <= heads.length, "the block is kept for the reads that follow");
    return first[0] && Number(first[0]);
  };
  assert.equal(await read([1_000, 1_003]), 997, "a little below: a public node spreads its requests over servers of its own");
  assert.equal(await read([1_000, 1_003, 1_001]), 998);
  assert.equal(await read([1_000, null, 1_003]), 997);
  assert.equal(await read([9_999_999, 1_003, 1_001]), 1_000, "a false height stops nothing");
  assert.equal(await read([1_003, 101, 100]), null, "two nodes stuck on the same old block do not make a price");
  assert.equal(await read([100, 1_003]), null, "no price from an old block");
  assert.equal(await read([1_000]), 997, "a single node reads its own");
});

test("the market is measured before a holding loses its value for an unknown depth", async () => {
  for (const batch of [false, true]) {
    const read = async (price: number, depthUsd?: number) => {
      const priceCache = new MemoryPricingCache();
      priceCache.setMarker(gtConfirmMarkerKey("base", TOKEN), "GT_OK");
      let asked = 0;
      const onDex = async () => { asked += 1; return depthUsd == null ? null : { priceUsd: price, source: "dex", depthUsd }; };
      const result = await scanHarness({ onLlama: async () => new Map(), onGt: async () => new Map([[TOKEN, price]]) }, priceCache, { batch, onDex });
      return [result.tokens[0]?.valueEur, asked];
    };
    assert.deepEqual(await read(9_000, 20_000), [9_000, 1], `batch ${batch}: the pool holds enough`);
    assert.deepEqual(await read(9_000, 60), [null, 1], "it does not");
    assert.deepEqual(await read(9_000), [null, 1], "nobody knows");
    assert.deepEqual(await read(400, 20_000), [400, 0], "nothing to measure for a small value");
  }
});
