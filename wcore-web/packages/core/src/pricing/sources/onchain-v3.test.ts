// Run: node --import tsx --test packages/core/src/pricing/sources/onchain-v3.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  OnchainV3PriceSource,
  encodeSqrtPriceX96ForPrice,
  onchainV3SpecForChain,
  sqrtRatioX96ToPrice,
} from "./onchain-v3.js";
import { priceTokenCascade } from "../cascade.js";
import { MemoryPricingCache } from "../types.js";
import type { PricingToken } from "../types.js";
import type { ChainConfig } from "../../types.js";

const TOKEN = "0x1111111111111111111111111111111111111111";
const POOL = "0x2222222222222222222222222222222222222222";
const WETH_POOL = "0x4444444444444444444444444444444444444444";

const baseChain: ChainConfig = {
  key: "BASE",
  vm: "EVM",
  CHAIN: {
    NAME: "Base",
    CHAIN_ID: 8453,
    GT_NETWORK: "base",
  },
  RPC: {
    ENDPOINTS: ["https://rpc.example"],
  },
};

function token(): PricingToken {
  return {
    key: TOKEN,
    contract: TOKEN,
    symbol: "MICRO",
    chain: baseChain,
  };
}

function word(value: bigint): string {
  return value.toString(16).padStart(64, "0");
}

function encodedAddress(address: string): string {
  return `0x${"0".repeat(24)}${address.slice(2).toLowerCase()}`;
}

test("onchain-v3 returns the USDC pool price", async () => {
  const calls: Array<{ to: string; data: string }> = [];
  const spec = onchainV3SpecForChain(baseChain);
  assert.ok(spec);
  const sqrtPriceX96 = encodeSqrtPriceX96ForPrice(2, 18, 6, true);

  const rpc = {
    async batch(batchCalls: Array<{ to: string; data: string }>): Promise<string[]> {
      calls.push(...batchCalls);
      if (batchCalls.length === 3 && batchCalls.every((call) => call.to === spec.factories[0]?.address)) {
        return [encodedAddress(POOL), `0x${word(0n)}`, `0x${word(0n)}`];
      }
      if (batchCalls.length === 4 && batchCalls[0]?.to === POOL) {
        return [
          `0x${word(sqrtPriceX96)}`,
          `0x${word(10n ** 15n)}`,
          encodedAddress(TOKEN),
          `0x${word(1_000n * 10n ** 6n)}`, // pool holds 1000 USDC
        ];
      }
      if (batchCalls.length === 1 && batchCalls[0]?.to === TOKEN) {
        return [`0x${word(18n)}`];
      }
      if (batchCalls.length === 1 && batchCalls[0]?.to === spec.factories[0]?.quoter) return [`0x${word(49_900_000n)}`];
      throw new Error(`unexpected batch ${batchCalls.length}`);
    },
  };

  const source = new OnchainV3PriceSource({ rpc });
  const result = await source.getTokenPriceUsd(token());

  assert.equal(typeof result, "object");
  assert.ok(result && typeof result === "object" && "priceUsd" in result);
  assert.equal(Math.round((result.priceUsd ?? 0) * 100) / 100, 2);
  assert.equal(result && typeof result === "object" ? result.source : null, "onchain-v3");
  assert.equal(calls.some((call) => call.data.startsWith(spec.selectors.getPool)), true);
});

test("onchain-v3 returns null for unsupported chains", async () => {
  const source = new OnchainV3PriceSource();
  const result = await source.getTokenPriceUsd({
    ...token(),
    chain: { key: "FOO", vm: "EVM", CHAIN: { CHAIN_ID: 999999 } },
  });

  assert.equal(result, null);
});

test("onchain-v3 falls back to WETH pool using native USD price", async () => {
  const spec = onchainV3SpecForChain(baseChain);
  assert.ok(spec);
  const sqrtPriceX96 = encodeSqrtPriceX96ForPrice(0.01, 18, 18, true);

  const rpc = {
    async batch(batchCalls: Array<{ to: string; data: string }>): Promise<string[]> {
      if (batchCalls.length === 6 && batchCalls.every((call) => call.to === spec.factories[0]?.address)) {
        return [
          `0x${word(0n)}`,
          `0x${word(0n)}`,
          `0x${word(0n)}`,
          encodedAddress(WETH_POOL),
          `0x${word(0n)}`,
          `0x${word(0n)}`,
        ];
      }
      if (batchCalls.length === 6) return batchCalls.map(() => `0x${word(0n)}`);
      if (batchCalls.length === 4 && batchCalls[0]?.to === WETH_POOL) {
        // pool holds 1 WETH (x 3000 $ native price)
        return [`0x${word(sqrtPriceX96)}`, `0x${word(10n ** 19n)}`, encodedAddress(TOKEN), `0x${word(10n ** 18n)}`];
      }
      if (batchCalls.length === 1 && batchCalls[0]?.to === TOKEN) {
        return [`0x${word(18n)}`];
      }
      // 50 $ of a 30 $ token, for 0.0166 WETH
      if (batchCalls.length === 1 && batchCalls[0]?.to === spec.factories[0]?.quoter) return [`0x${word(166n * 10n ** 14n)}`];
      throw new Error(`unexpected batch ${batchCalls.length}`);
    },
  };

  const source = new OnchainV3PriceSource({ rpc, nativePriceUsd: () => 3000 });
  const result = await source.getTokenPriceUsd(token());

  assert.ok(result && typeof result === "object" && "priceUsd" in result);
  assert.equal(Math.round((result.priceUsd ?? 0) * 100) / 100, 30);
  assert.equal(result.reason, "uniswap-v3:WETH:500");
});

test("onchain-v3 chooses the highest-liquidity priced pool", async () => {
  const spec = onchainV3SpecForChain(baseChain);
  assert.ok(spec);
  const lowPrice = encodeSqrtPriceX96ForPrice(2, 18, 6, true);
  const highLiquidityPrice = encodeSqrtPriceX96ForPrice(5, 18, 6, true);
  const lowPool = "0x5555555555555555555555555555555555555555";
  const highPool = "0x6666666666666666666666666666666666666666";

  const rpc = {
    async batch(batchCalls: Array<{ to: string; data: string }>): Promise<string[]> {
      if (batchCalls.length === 3 && batchCalls.every((call) => call.to === spec.factories[0]?.address)) {
        return [encodedAddress(lowPool), encodedAddress(highPool), `0x${word(0n)}`];
      }
      if (batchCalls.length === 8 && batchCalls[0]?.to === lowPool && batchCalls[4]?.to === highPool) {
        return [
          `0x${word(lowPrice)}`,
          `0x${word(10n ** 15n)}`,
          encodedAddress(TOKEN),
          `0x${word(1_000n * 10n ** 6n)}`,
          `0x${word(highLiquidityPrice)}`,
          `0x${word(10n ** 17n)}`,
          encodedAddress(TOKEN),
          `0x${word(1_000n * 10n ** 6n)}`,
        ];
      }
      if (batchCalls.length === 1 && batchCalls[0]?.to === TOKEN) {
        return [`0x${word(18n)}`];
      }
      if (batchCalls.length === 2 && batchCalls.every((call) => call.to === spec.factories[0]?.quoter)) return batchCalls.map(() => `0x${word(49_900_000n)}`);
      throw new Error(`unexpected batch ${batchCalls.length}`);
    },
  };

  const source = new OnchainV3PriceSource({ rpc });
  const result = await source.getTokenPriceUsd(token());

  assert.ok(result && typeof result === "object" && "priceUsd" in result);
  assert.equal(Math.round((result.priceUsd ?? 0) * 100) / 100, 5);
  assert.equal(result.reason, "uniswap-v3:USDC:3000");
});

// --- Empty-pool guard (BONSAI / RBF on Base) ---------------------------------

const BALANCE_OF = "0x70a08231";

interface MockPool {
  addr: string;
  quote: "USDC" | "WETH";
  fee: number;
  sqrtPriceX96: bigint;
  liquidity: bigint;
  token0: string;
  quoteBalance: bigint;
  /** What the exchange answers for a sale; by default its value at the pool's price, less the fee. */
  received?: bigint;
}

// Per-call mock RPC: answers each call by (to, selector), independent of batch shape.
function poolRpc(tokenAddr: string, tokenDecimals: bigint, pools: MockPool[], chain = baseChain) {
  const spec = onchainV3SpecForChain(chain);
  assert.ok(spec);
  const uniswap = spec.factories[0]?.address;
  const quoteAddr = (label: "USDC" | "WETH") => (label === "USDC" ? spec.usdc : spec.weth);
  const zero = `0x${word(0n)}`;
  return {
    async batch(batchCalls: Array<{ to: string; data: string }>): Promise<string[]> {
      return batchCalls.map((call) => {
        const to = call.to.toLowerCase();
        const data = call.data.toLowerCase();
        if (data.startsWith(spec.selectors.getPool)) {
          if (to !== uniswap) return zero;
          const quote = `0x${data.slice(10 + 64 + 24, 10 + 128)}`;
          const fee = Number(BigInt(`0x${data.slice(10 + 128, 10 + 192)}`));
          const hit = pools.find((p) => quoteAddr(p.quote) === quote && p.fee === fee);
          return hit ? encodedAddress(hit.addr) : zero;
        }
        if (data.startsWith(BALANCE_OF)) {
          const holder = `0x${data.slice(10 + 24, 10 + 64)}`;
          const hit = pools.find((p) => p.addr === holder && quoteAddr(p.quote) === to);
          return hit ? `0x${word(hit.quoteBalance)}` : zero;
        }
        if (to === tokenAddr && data === spec.selectors.decimals) return `0x${word(tokenDecimals)}`;
        if (to === spec.factories[0]?.quoter && data.startsWith(spec.selectors.quoteExactInputSingle)) {
          const [, quote, amount, fee] = data.slice(10).match(/.{64}/g)!.map((arg) => BigInt(`0x${arg}`));
          const hit = pools.find((p) => BigInt(quoteAddr(p.quote)) === quote && BigInt(p.fee) === fee)!;
          const ratio = (Number(hit.sqrtPriceX96) / 2 ** 96) ** 2;
          const value = Number(amount) * (hit.token0 === tokenAddr ? ratio : 1 / ratio) * (1 - hit.fee / 1e6);
          return `0x${word(hit.received ?? BigInt(Math.floor(value)))}`;
        }
        const pool = pools.find((p) => p.addr === to);
        if (pool && data === spec.selectors.slot0) return `0x${word(pool.sqrtPriceX96)}`;
        if (pool && data === spec.selectors.liquidity) return `0x${word(pool.liquidity)}`;
        if (pool && data === spec.selectors.token0) return encodedAddress(pool.token0);
        throw new Error(`unexpected call ${call.to} ${call.data.slice(0, 10)}`);
      });
    },
  };
}

function baseToken(addr: string, symbol: string): PricingToken {
  return { key: addr, contract: addr, symbol, chain: baseChain };
}

function priceOf(result: unknown): number | null {
  if (result && typeof result === "object" && "priceUsd" in result) {
    const value = (result as { priceUsd?: number | null }).priceUsd;
    return typeof value === "number" ? value : null;
  }
  return null;
}

const BONSAI = "0x474f4cb764df9da079d94052fed39625c147c12c";
const RBF = "0x15de59489de5e7f240d72f787dc4a292b8199339";

test("onchain-v3 rejects near-empty BONSAI/USDC V3 pool (reserve ~0.000002 $)", async () => {
  const rpc = poolRpc(BONSAI, 18n, [
    {
      addr: "0xa7be20054ec76eb5692d3a99b29551b82ca27ee7",
      quote: "USDC",
      fee: 3000,
      sqrtPriceX96: encodeSqrtPriceX96ForPrice(0.01198, 18, 6, true),
      liquidity: 10n ** 15n,
      token0: BONSAI,
      quoteBalance: 2n, // 0.000002 USDC
    },
  ]);
  const result = await new OnchainV3PriceSource({ rpc }).getTokenPriceUsd(baseToken(BONSAI, "BONSAI"));
  assert.equal(priceOf(result), null);
});

test("onchain-v3 rejects near-empty RBF/USDC 1% V3 pool (reserve ~0.0011 $)", async () => {
  const rpc = poolRpc(RBF, 18n, [
    {
      addr: "0x824d9d43abf80c189ee366442bf87ef6b10c6802",
      quote: "USDC",
      fee: 10000,
      sqrtPriceX96: encodeSqrtPriceX96ForPrice(0.0006776, 18, 6, true),
      liquidity: 10n ** 16n,
      token0: RBF,
      quoteBalance: 1_100n, // 0.0011 USDC
    },
  ]);
  const result = await new OnchainV3PriceSource({ rpc }).getTokenPriceUsd(baseToken(RBF, "RBF"));
  assert.equal(priceOf(result), null);
});

test("onchain-v3 rejects near-empty WETH pool (WETH balance x native price < 50 $)", async () => {
  const rpc = poolRpc(TOKEN, 18n, [
    {
      addr: WETH_POOL,
      quote: "WETH",
      fee: 3000,
      sqrtPriceX96: encodeSqrtPriceX96ForPrice(0.01, 18, 18, true),
      liquidity: 10n ** 19n,
      token0: TOKEN,
      quoteBalance: 10n ** 15n, // 0.001 WETH x 3000 $ = 3 $
    },
  ]);
  const result = await new OnchainV3PriceSource({ rpc, nativePriceUsd: () => 3000 }).getTokenPriceUsd(token());
  assert.equal(priceOf(result), null);
});

test("onchain-v3 prefers a funded pool over an empty pool with higher V3 liquidity", async () => {
  const rpc = poolRpc(BONSAI, 18n, [
    {
      addr: "0xa7be20054ec76eb5692d3a99b29551b82ca27ee7",
      quote: "USDC",
      fee: 500,
      sqrtPriceX96: encodeSqrtPriceX96ForPrice(0.01198, 18, 6, true),
      liquidity: 10n ** 18n, // larger V3 liquidity, but empty
      token0: BONSAI,
      quoteBalance: 2n,
    },
    {
      addr: "0x7777777777777777777777777777777777777777",
      quote: "USDC",
      fee: 3000,
      sqrtPriceX96: encodeSqrtPriceX96ForPrice(0.00175, 18, 6, true),
      liquidity: 10n ** 17n,
      token0: BONSAI,
      quoteBalance: 5_000n * 10n ** 6n, // 5000 USDC
    },
  ]);
  const result = await new OnchainV3PriceSource({ rpc }).getTokenPriceUsd(baseToken(BONSAI, "BONSAI"));
  const price = priceOf(result);
  assert.ok(price != null);
  assert.ok(Math.abs(price - 0.00175) / 0.00175 < 1e-6, `unexpected price ${price}`);
  assert.equal(result && typeof result === "object" ? result.reason : null, "uniswap-v3:USDC:3000");
});

// --- What the source asks, and what it does with a missing answer ------------

const bscChain: ChainConfig = { key: "BSC", vm: "EVM", CHAIN: { NAME: "BSC", CHAIN_ID: 56 } };

function usdcPool(over: Partial<MockPool> = {}): MockPool {
  return { addr: POOL, quote: "USDC", fee: 500, sqrtPriceX96: encodeSqrtPriceX96ForPrice(2, 18, 6, true), liquidity: 10n ** 15n, token0: TOKEN, quoteBalance: 1_000n * 10n ** 6n, ...over };
}

/** Counts the batches, and leaves some calls without an answer. */
function watched(rpc: ReturnType<typeof poolRpc>, unanswered: (call: { to: string; data: string }) => boolean = () => false) {
  const seen = { batches: 0, calls: [] as Array<{ to: string; data: string }> };
  return {
    seen,
    rpc: {
      async batch(calls: Array<{ to: string; data: string }>): Promise<Array<string | null>> {
        seen.batches++;
        seen.calls.push(...calls);
        const answers = await rpc.batch(calls);
        return answers.map((answer, i) => (unanswered(calls[i]!) ? null : answer));
      },
    },
  };
}

test("onchain-v3 on BSC: USDC has 18 decimals there, and PancakeSwap a 0.25 % tier", async () => {
  // 2026-12-22: read with 6 decimals, BSC-USD was worth 998 billion dollars, and any dust passed the reserve floor.
  const pool = (usdc: bigint) => usdcPool({ fee: 2500, sqrtPriceX96: encodeSqrtPriceX96ForPrice(2, 18, 18, true), liquidity: 10n ** 21n, quoteBalance: usdc * 10n ** 18n });
  const read = (usdc: bigint) => new OnchainV3PriceSource({ rpc: poolRpc(TOKEN, 18n, [pool(usdc)], bscChain) }).getTokenPriceUsd({ ...token(), chain: bscChain });
  assert.equal(Math.round((priceOf(await read(1_000n)) ?? 0) * 100) / 100, 2);
  assert.equal(priceOf(await read(1n)), null, "one dollar in the pool");
});

test("onchain-v3: a token that comes second in its pool has the right price too", async () => {
  // slot0 read on Ethereum on 2026-12-22, USDC/WETH 0.05 %, ETH at 1,562.26 $ on DefiLlama.
  const eth = sqrtRatioX96ToPrice(2003943477783865617076051537561052n, 18, 6, false) ?? 0;
  assert.ok(Math.abs(eth / 1562.26 - 1) < 0.005, `${eth} $`);
  const second = "0xf222222222222222222222222222222222222222";
  const pool = usdcPool({ sqrtPriceX96: 2003943477783865617076051537561052n, liquidity: 1476667964823655836n, token0: onchainV3SpecForChain(baseChain)!.usdc });
  const price = priceOf(await new OnchainV3PriceSource({ rpc: poolRpc(second, 18n, [pool]) }).getTokenPriceUsd(baseToken(second, "WETH")));
  assert.equal(price, eth);
  for (const first of [true, false]) assert.equal(Math.round(sqrtRatioX96ToPrice(encodeSqrtPriceX96ForPrice(2, 8, 6, first), 8, 6, first)! * 1e6) / 1e6, 2);
});

test("onchain-v3: a pool bought empty has no price, whatever it still holds", async () => {
  // Base, sUSDS/USDC 1 %, 2026-12-22: last possible price (3.4e50 $), no liquidity there, 3,526 USDC in the pool.
  const drained = { sqrtPriceX96: 1461446703485210103287273052203988822378723970341n, quoteBalance: 3_525_978_991n };
  const read = (over: Partial<MockPool>) => new OnchainV3PriceSource({ rpc: poolRpc(TOKEN, 18n, [usdcPool(over)]) }).getTokenPriceUsd(token());
  assert.equal(priceOf(await read({ ...drained, liquidity: 0n })), null);
  // Ethereum, ARB/USDC 1 %, same day: 109 $ held, 33 $ at the price, three times the market's.
  assert.equal(priceOf(await read({ liquidity: 2n * 10n ** 13n, quoteBalance: 109_000_000n })), null);
});

test("onchain-v3: a price counts only if a sale of 50 $ brings it back", async () => {
  // Base, AVNT/USDC 0.3 %, 2026-12-23: 70 $ held, 123 $ at the pool's price, 95 % above the market's.
  // The range ends right there: the exchange gives one millionth of a dollar for 50 $ of the token.
  const narrow = { fee: 3000, sqrtPriceX96: 25446798576276087080808n, liquidity: 381845836629018n, quoteBalance: 70_155_955n, received: 1n };
  const read = (pools: MockPool[], unanswered?: (call: { to: string; data: string }) => boolean, decimals = 18n) => {
    const { rpc, seen } = watched(poolRpc(TOKEN, decimals, pools), unanswered);
    return new OnchainV3PriceSource({ rpc }).getTokenPriceUsd(token()).then((result) => ({ price: priceOf(result), seen }));
  };
  assert.equal((await read([usdcPool(narrow)])).price, null);
  // The next pool answers for the token, however smaller it looks.
  const sound = usdcPool({ addr: WETH_POOL, liquidity: 10n ** 14n });
  assert.equal(Math.round((await read([usdcPool(narrow), sound])).price! * 100) / 100, 2);
  // 45 $ is the least; no answer is a no.
  assert.ok((await read([usdcPool({ received: 45_000_100n })])).price);
  assert.equal((await read([usdcPool({ received: 44_999_000n })])).price, null);
  const { quoter } = onchainV3SpecForChain(baseChain)!.factories[0]!;
  assert.equal((await read([usdcPool()], (call) => call.to === quoter)).price, null);
  // Nothing is asked for a pool that the reserve floor rejects.
  assert.ok(!(await read([usdcPool({ quoteBalance: 1n })])).seen.calls.some((call) => call.to === quoter));
  // A token without decimals is sold by the unit, even when one unit is worth more than 50 $.
  assert.equal(Math.round((await read([usdcPool({ sqrtPriceX96: encodeSqrtPriceX96ForPrice(200, 0, 6, true), liquidity: 10n ** 9n })], undefined, 0n)).price!), 200);
});

test("onchain-v3: the sale is asked in the form the exchange expects", async () => {
  const { rpc, seen } = watched(poolRpc(TOKEN, 18n, [usdcPool({ sqrtPriceX96: 2n ** 96n / 10n ** 6n, liquidity: 10n ** 15n, fee: 3000 })]));
  assert.equal(Math.round(priceOf(await new OnchainV3PriceSource({ rpc }).getTokenPriceUsd(token()))! * 1e6) / 1e6, 1);
  const sale = seen.calls.at(-1)!;
  assert.equal(sale.to, "0x3d4e44eb1374240ce5f1b871ab261cd16335b76a");
  // The amount follows the pool's price; the rest is what viem encodes for QuoterV2.quoteExactInputSingle.
  const amount = sale.data.slice(10 + 128, 10 + 192);
  assert.ok(Math.abs(Number(BigInt(`0x${amount}`)) / 50e18 - 1) < 1e-9);
  assert.equal(sale.data.replace(amount, "<amount>"), [
    "0xc6a5026a",
    "0000000000000000000000001111111111111111111111111111111111111111",
    "000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    "<amount>",
    "0000000000000000000000000000000000000000000000000000000000000bb8",
    "0000000000000000000000000000000000000000000000000000000000000000",
  ].join(""));
});

test("onchain-v3: having found no USDC pool does not hide the WETH ones", async () => {
  const cache = new MemoryPricingCache();
  const pool: MockPool = { addr: WETH_POOL, quote: "WETH", fee: 500, sqrtPriceX96: encodeSqrtPriceX96ForPrice(0.01, 18, 18, true), liquidity: 10n ** 19n, token0: TOKEN, quoteBalance: 10n ** 18n };
  const rpc = poolRpc(TOKEN, 18n, [pool]);
  assert.equal(priceOf(await new OnchainV3PriceSource({ cache, rpc }).getTokenPriceUsd(token())), null);
  const price = priceOf(await new OnchainV3PriceSource({ cache, rpc, nativePriceUsd: () => 3000 }).getTokenPriceUsd(token()));
  assert.equal(Math.round(price ?? 0), 30);
});

test("onchain-v3: an answer that is missing is not a zero", async () => {
  const spec = onchainV3SpecForChain(baseChain)!;
  for (const selector of [spec.selectors.decimals, spec.selectors.token0, spec.selectors.balanceOf]) {
    const { rpc } = watched(poolRpc(TOKEN, 18n, [usdcPool()]), (call) => call.data.startsWith(selector));
    assert.equal(priceOf(await new OnchainV3PriceSource({ rpc }).getTokenPriceUsd(token())), null, `price made up without ${selector}`);
  }
});

test("onchain-v3: WETH pools are not looked up when nothing can price them", async () => {
  const weth = usdcPool({ quote: "WETH", quoteBalance: 10n ** 18n });
  const { rpc, seen } = watched(poolRpc(TOKEN, 18n, [weth]));
  assert.equal(priceOf(await new OnchainV3PriceSource({ rpc }).getTokenPriceUsd(token())), null);
  assert.equal(seen.batches, 1);
  const spec = onchainV3SpecForChain(baseChain)!;
  assert.ok(!seen.calls.some((call) => call.data.includes(spec.weth.slice(2))), "a WETH pool was asked for");
});

test("onchain-v3: a token without a pool is asked once per reading, then not for a while", async () => {
  const { rpc, seen } = watched(poolRpc(TOKEN, 18n, []));
  const cache = new MemoryPricingCache();
  const none = { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null };
  const read = () => priceTokenCascade({
    token: token(), fxRate: 1, cache,
    sources: { defillama: none, dexscreener: none, geckoterminal: none, coingecko: none, jupiter: none, onchainV3: new OnchainV3PriceSource({ cache, rpc }) },
  });
  await read();
  assert.equal(seen.batches, 1, "the same reading asked twice");
  await read();
  assert.equal(seen.batches, 1);
});

test("onchain-v3: a read that failed is asked again by the next reading", async () => {
  let down = true;
  const { rpc, seen } = watched(poolRpc(TOKEN, 18n, [usdcPool()]), () => down);
  const source = new OnchainV3PriceSource({ cache: new MemoryPricingCache(), rpc });
  assert.equal(priceOf(await source.getTokenPriceUsd(token())), null);
  assert.equal(seen.batches, 1);
  down = false;
  assert.equal(Math.round((priceOf(await source.getTokenPriceUsd(token())) ?? 0) * 100) / 100, 2);
});
