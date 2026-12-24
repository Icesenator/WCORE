import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { config } from "../lib/wagmi";
import { getFactoryChainIds } from "@wcore/shared";
import { chainList } from "../../../packages/core/src/chains/index";

describe("wagmi config covers GM factory chains", () => {
  test("every GM factory chainId is configured in wagmi", () => {
    const configured = new Set(config.chains.map((chain) => chain.id));
    const missing: number[] = [];
    for (const id of getFactoryChainIds()) {
      if (!configured.has(id)) missing.push(id);
    }
    assert.deepEqual(missing, [], `Missing wagmi chains for GM factories: ${missing.join(", ")}`);
  });

  // The wallet shows this currency when it adds the network, and signs fees in it.
  test("the currency given to the wallet is the one of our registry", () => {
    const wrong: string[] = [];
    for (const chain of config.chains) {
      const own = chainList.find((c) => Number(c.CHAIN?.CHAIN_ID) === chain.id)?.CHAIN;
      if (own && String(own.NATIVE_SYMBOL).toUpperCase() !== chain.nativeCurrency.symbol.toUpperCase()) wrong.push(`${chain.name}: ${chain.nativeCurrency.symbol} instead of ${own.NATIVE_SYMBOL}`);
    }
    assert.deepEqual(wrong, []);
  });

  // The site only uses the first node of a chain: these ones no longer answered on 2026-12-24.
  test("no chain starts with a node known to be dead", () => {
    const dead = /eth\.merkle\.io|rpc\.camp\.raas\.gelato|rpc\.geb\.network|mainnet\.b2-rpc|\/rpc\.0g\.ai|shibarium\.drpc/;
    assert.deepEqual(config.chains.filter((c) => dead.test(c.rpcUrls.default.http[0]!)).map((c) => c.name), []);
  });

});
