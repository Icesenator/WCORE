import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DexScreenerPriceSource } from './dexscreener.js';
import { getChain } from '../../chains/index.js';

const paper = '0x008dd62dd934f3ffdc0986ba5316c78ae51cb1c9';
const spy = '0x117cc2133c37b721f49de2a7a74833232b3b4c0c';
const pair = { chainId: 'robinhood', baseToken: { address: paper, symbol: 'PAPER' }, quoteToken: { address: spy, symbol: 'SPY' }, priceUsd: '0.09547', liquidity: { usd: 70677.71 } };

test('Robinhood PAPER uses observable DEX price from address-verified SPY quote', async () => {
  const chain = getChain('ROBINHOOD_CHAIN')!;
  assert.equal(chain.CHAIN?.DEX_SLUG, 'robinhood');
  const source = new DexScreenerPriceSource((async () => new Response(JSON.stringify([pair]))) as typeof fetch);
  const result = await source.getTokenPriceUsd({ key: paper, contract: paper, chain });
  assert.equal(typeof result === 'object' ? result?.priceUsd : result, 0.09547);
});

test('rejects fake SPY, wrong chain, unrelated contract and empty liquidity', async () => {
  const chain = getChain('ROBINHOOD_CHAIN')!;
  for (const bad of [
    { ...pair, quoteToken: { address: '0x1111111111111111111111111111111111111111', symbol: 'SPY' } },
    { ...pair, chainId: 'ethereum' },
    { ...pair, baseToken: { address: '0x2222222222222222222222222222222222222222', symbol: 'PAPER' } },
    { ...pair, liquidity: { usd: 0 } },
  ]) {
    const source = new DexScreenerPriceSource((async () => new Response(JSON.stringify([bad]))) as typeof fetch);
    assert.equal(await source.getTokenPriceUsd({ key: paper, contract: paper, chain }), null);
  }
});

test('the pool that holds real money sets the price', async () => {
  const chain = getChain('BASE')!;
  const token = '0x1111111111111111111111111111111111111111';
  const usdc = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
  const pool = (priceUsd: number, own: number, counter: number, address = usdc) => ({
    chainId: 'base', baseToken: { address: token, symbol: 'TEST' }, quoteToken: { address, symbol: 'USDC' },
    priceUsd: String(priceUsd), priceNative: String(priceUsd), liquidity: { usd: own * priceUsd + counter, base: own, quote: counter },
  });
  const other = '0x2222222222222222222222222222222222222222'; // calls itself USDC, on no list of ours
  const read = async (...pools: unknown[]) => {
    const source = new DexScreenerPriceSource((async () => new Response(JSON.stringify(pools))) as typeof fetch);
    const result = await source.getTokenPriceUsd({ key: token, contract: token, chain }) as { priceUsd: number; depthUsd?: number } | null;
    return result && [result.priceUsd, result.depthUsd];
  };
  assert.deepEqual(await read(pool(2, 100, 200)), [2, 200]);
  assert.deepEqual(await read(pool(5000, 1000, 1)), null, 'five million of its own token, one dollar in front');
  assert.deepEqual(await read(pool(5000, 1000, 1), pool(2, 100, 200)), [2, 200], 'the other pool is still read');
  assert.deepEqual(await read(pool(2, 100, 200), pool(3, 10, 30)), [2, 200], 'the deepest one wins');
  // The counter asset is only known by its name: the pool may price the token, its depth proves nothing.
  assert.deepEqual(await read(pool(2, 100, 200, other)), [2, undefined]);
  assert.deepEqual(await read(pool(2, 1e4, 2e4), pool(5000, 1e6, 5e9, other)), [2, 2e4], 'a well funded pool is not outbid');
  assert.deepEqual(await read(pool(5000, 1, 30), pool(2, 1e6, 2e6, other)), null, 'small and contradicted: neither is trusted');
  assert.deepEqual(await read(pool(2, 20, 40), pool(2.1, 1e6, 2e6, other)), [2, 40], 'small and confirmed');
  // The token on the quote side: the counter asset is the base.
  const flipped = { chainId: 'base', baseToken: { address: '0x4200000000000000000000000000000000000006', symbol: 'WETH' }, quoteToken: { address: token, symbol: 'TEST' }, priceUsd: '3000', priceNative: '1500', liquidity: { usd: 6000, base: 1, quote: 1500 } };
  assert.deepEqual(await read(flipped), [2, 3000]);
});
