import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { getPrimaryRpcEndpoint, getRpcEndpoints, getVerifiedEvmRpcEndpoints } from "./endpoints.js";
import { chainList } from "../chains/index.js";
import { WEB_RPC_REPLACEMENTS } from "../chains/web-overrides.js";
import { RpcDispatcher } from "./dispatcher.js";

describe("centralized RPC endpoints", () => {
  test("reads static RPC endpoints from chain configs", () => {
    const endpoints = getRpcEndpoints("ethereum", { includeDynamic: false, useHealth: false });
    assert.ok(endpoints.includes("https://ethereum-rpc.publicnode.com"));
    assert.equal(getPrimaryRpcEndpoint("ETHEREUM"), endpoints[0]);
  });

  test("replaces or drops the endpoints the web scanner no longer uses, in place", () => {
    const of = (chain: string) => getRpcEndpoints(chain, { includeDynamic: false, useHealth: false });
    assert.deepEqual(of("ARBITRUM_ONE"), ["https://arb1.arbitrum.io/rpc", "https://arbitrum.gateway.tenderly.co", "https://arbitrum.drpc.org"]);
    assert.deepEqual(of("BASE"), ["https://mainnet.base.org", "https://base.drpc.org", "https://base-rpc.publicnode.com"]);
    assert.deepEqual(of("ZETACHAIN"), ["https://7000.rpc.thirdweb.com", "https://zeta-chain.drpc.org"]);
    // Stopped nodes, that still answered with the balances of their last day.
    assert.deepEqual(of("SHIDO_NETWORK"), ["https://9008.rpc.thirdweb.com", "https://evm.shidoscan.net"]);
    assert.deepEqual(of("ZKLINKNOVA"), ["https://810180.rpc.thirdweb.com", "https://rpc.zklink.io"]);
    // Dead nodes (no DNS, API key or paid plan required, chain dropped) that left these networks with one working node, or none.
    assert.deepEqual(of("NEON"), ["https://245022934.rpc.thirdweb.com", "https://operator-proxy.neonevm.org"]);
    assert.deepEqual(of("GENSYN"), ["https://rpc-gensyn-mainnet.t.conduit.xyz", "https://gensyn-mainnet.g.alchemy.com/public"]);
    assert.deepEqual(of("ROOTSTOCK"), ["https://public-node.rsk.co", "https://mycrypto.rsk.co"]);
    assert.deepEqual(of("STORY"), ["https://mainnet.storyrpc.io", "https://mainnet.datarpc.io", "https://story-mainnet-evmrpc.mandragora.io"]);
    assert.deepEqual(of("ROBINHOOD_CHAIN"), ["https://rpc.mainnet.chain.robinhood.com", "https://robinhood-rpc.publicnode.com", "https://robinhood.drpc.org"]);
    for (const replacement of Object.values(WEB_RPC_REPLACEMENTS)) {
      if (replacement) assert.equal(chainList.filter((chain) => chain.RPC?.ENDPOINTS?.includes(replacement)).length, 1, replacement);
    }
    // Lisk is left out: none of its nine nodes answers (2026-12-22), it waits for its removal.
    assert.deepEqual(chainList.filter((chain) => chain.key !== "LISK" && chain.RPC?.ENDPOINTS?.some((url) => url.includes("1rpc.io"))), []);
  });

  test("appends the Blockscout RPC as a fallback behind public endpoints", () => {
    const endpoints = getRpcEndpoints("camp", { includeDynamic: false, useHealth: false });
    assert.deepEqual(endpoints, [
      "https://rpc-mainnet.campnetwork.xyz",
      "https://camp.cloud.blockscout.com/api/eth-rpc",
    ]);
    assert.equal(endpoints.at(-1), "https://camp.cloud.blockscout.com/api/eth-rpc");
  });

  test("returns empty array for unknown chains", () => {
    assert.deepEqual(getRpcEndpoints("not_a_chain", { includeDynamic: false }), []);
  });

  test("excludes wrong-network static endpoints and caches identity preflights", async () => {
    const configured = getRpcEndpoints("ETHEREUM", { includeDynamic: false, useHealth: false });
    const validEndpoint = configured.at(-1)!;
    const calls = new Map<string, number>();
    const rpc = {
      async chainId(endpoint: string) {
        calls.set(endpoint, (calls.get(endpoint) ?? 0) + 1);
        return endpoint === validEndpoint ? 1 : 8453;
      },
    };

    const first = await getVerifiedEvmRpcEndpoints("ETHEREUM", {
      includeDynamic: false,
      useHealth: false,
      limit: 1,
      rpc: rpc as never,
    });
    const second = await getVerifiedEvmRpcEndpoints("ETHEREUM", {
      includeDynamic: false,
      useHealth: false,
      limit: 1,
      rpc: rpc as never,
    });

    assert.deepEqual(first, [validEndpoint]);
    assert.deepEqual(second, [validEndpoint]);
    assert.equal([...calls.values()].reduce((sum, count) => sum + count, 0), configured.length);

    const dispatched: string[] = [];
    await new RpcDispatcher(undefined, { minRpcs: 1, maxRpcs: 1 }).run(first, async (endpoint) => {
      dispatched.push(endpoint);
      return "0x0";
    });
    assert.deepEqual(dispatched, [validEndpoint]);
  });
});

describe("nodes left behind by their chain", () => {
  const HOUR = 3_600_000;
  let instance = 0;
  /** A fresh module instance per case: no cache and no memory of the chain from another one. */
  const open = async (chain: string, chainId: number) => {
    const mod = (await import(`./endpoints.js?left-behind=${instance++}`)) as typeof import("./endpoints.js");
    const nodes = mod.getRpcEndpoints(chain, { includeDynamic: false, useHealth: false });
    const asked: string[] = [];
    /**
     * Ranks of the nodes kept. By rank: hours since the node's latest block (null: not given, Infinity: no answer
     * yet); chain ID when not the right one (null: silent).
     */
    const kept = async (ages: Array<number | null>, ids: Array<number | null> = []): Promise<number[]> => {
      const rpc = {
        async chainId(url: string) {
          const id = ids[nodes.indexOf(url)];
          if (id === null) throw new Error("timeout");
          return id ?? chainId;
        },
        async call(url: string, method: string) {
          asked.push(method);
          const age = ages[nodes.indexOf(url)];
          if (age == null) throw new Error("timeout");
          if (age === Infinity) return new Promise(() => {});
          return { timestamp: `0x${Math.floor((Date.now() - age * HOUR) / 1000).toString(16)}` };
        },
      };
      const verified = await mod.getVerifiedEvmRpcEndpoints(chain, { includeDynamic: false, useHealth: false, rpc: rpc as never });
      return verified.map((url) => nodes.indexOf(url));
    };
    return { kept, asked };
  };

  test("a stopped node is left out: it answers, with the balances of its last day (Shido, 55 h)", async () => {
    const { kept, asked } = await open("BASE", 8453);
    assert.deepEqual(await kept([55, 0, 0.5]), [1, 2]);
    assert.deepEqual(await kept([55, 0, 0.5]), [1, 2]);
    assert.deepEqual(asked, Array(3).fill("eth_getBlockByNumber"), "asked once per node, not at every scan");
  });

  test("a halted chain keeps its nodes (ZetaChain), and so does a quiet one (AppChain, 43 h without a block)", async () => {
    assert.deepEqual(await (await open("ZETACHAIN", 7000)).kept([307, 307]), [0, 1]);
    assert.deepEqual(await (await open("BASE", 8453)).kept([43, 43, 43.5]), [0, 1, 2]);
  });

  test("the node of another network does not make the right one look late (Gravity Alpha)", async () => {
    assert.deepEqual(await (await open("GRAVITY", 1625)).kept([0, null, null, 1172], [127001, null, null]), [3]);
  });

  test("a node that does not give its latest block, or gives one in the future, proves nothing", async (t) => {
    assert.deepEqual(await (await open("BASE", 8453)).kept([null, 0, null]), [0, 1, 2]);
    assert.deepEqual(await (await open("BASE", 8453)).kept([-48, 0, 0]), [0, 1, 2]);
    // Its clock says nothing about the others either: neither on a busy chain, nor on a quiet one, nor ten minutes later.
    assert.deepEqual(await (await open("BASE", 8453)).kept([-59 / 60, 2 / 60, 2 / 60]), [0, 1, 2]);
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const quiet = await open("BASE", 8453);
    assert.deepEqual(await quiet.kept([-59 / 60, 43, 43.5]), [0, 1, 2]);
    t.mock.timers.tick(11 * 60_000);
    await quiet.kept([null, 43.2, 43.7]);
    await new Promise(setImmediate);
    assert.deepEqual(await quiet.kept([null, 43.2, 43.7]), [0, 1, 2]);
  });

  test("a block a few seconds ahead of our clock is an ordinary one: the stopped node is still found", async () => {
    assert.deepEqual(await (await open("BASE", 8453)).kept([-10 / 3600, 55, -10 / 3600]), [0, 2]);
  });

  test("a stopped node does not come back when the others fall silent: no balance rather than an old one", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const { kept } = await open("BASE", 8453);
    assert.deepEqual(await kept([55, 0, 0]), [1, 2]);
    for (let round = 0; round < 2; round += 1) {
      t.mock.timers.tick(11 * 60_000);
      assert.deepEqual(await kept([55, null, null], [8453, null, null]), []);
      await new Promise(setImmediate);
    }
  });

  test("a node that stops, or starts again, is seen within ten minutes, and only the first scan waits for it", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const { kept } = await open("BASE", 8453);
    assert.deepEqual(await kept([0, 0, 0]), [0, 1, 2]);
    for (const [ages, expected] of [[[2, 0, 0], [1, 2]], [[0, 0, 0], [0, 1, 2]]] as const) {
      t.mock.timers.tick(11 * 60_000);
      await kept([...ages]);
      await new Promise(setImmediate);
      assert.deepEqual(await kept([...ages]), expected);
    }
    t.mock.timers.tick(11 * 60_000);
    assert.deepEqual(await kept([Infinity, Infinity, Infinity]), [0, 1, 2], "a silent node does not hold the scan");
  });
});

describe("nodes taken from the public list", () => {
  let instance = 0;
  /** What is verified for `chain` when the public list offers these nodes, all answering for the right chain. */
  const verifiedWith = async (chain: string, chainId: number, listed: string[], ages: Record<string, number> = {}) => {
    const mod = (await import(`./endpoints.js?listed=${instance++}`)) as typeof import("./endpoints.js");
    const asked: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      asked.push(String(input));
      return Response.json(String(input).includes("chainid.network") ? [{ chainId, name: chain, rpc: listed }] : { result: `0x${chainId.toString(16)}` });
    }) as typeof fetch;
    const chainlist = await import("../chainlist.js");
    try {
      chainlist.resetChainlistForTests();
      await mod.refreshDynamicRpcEndpoints(chain);
    } finally { globalThis.fetch = real; chainlist.resetChainlistForTests(); }
    const rpc = { async chainId() { return chainId; }, async call(url: string) { return { timestamp: `0x${Math.floor(Date.now() / 1000 - (ages[url] ?? 0) * 3600).toString(16)}` }; } };
    return { nodes: await mod.getVerifiedEvmRpcEndpoints(chain, { useHealth: false, rpc: rpc as never }), configured: mod.getStaticRpcEndpoints(chain), asked };
  };
  const listed = ["https://a.example", "https://b.example", "https://c.example", "https://d.example"];

  test("they are never more than the configured ones: they make no majority on their own", async () => {
    const { nodes, configured } = await verifiedWith("VANA", 1480, listed);
    assert.equal(configured.length, 1);
    assert.deepEqual(nodes, [...configured, listed[0]]);
  });

  test("a private or bare host is never asked", async () => {
    const { asked } = await verifiedWith("VANA", 1480, ["https://localhost:8545", "https://10.0.0.5", "https://[::1]/", "https://api.railway.internal", "https://redis", "https://user:pw@e.example", "https://a.example"]);
    assert.deepEqual(asked.filter((url) => !url.includes("chainid.network")), ["https://a.example"]);
  });

  test("a listed node alone does not make the configured ones look late", async () => {
    const mod = await import("./endpoints.js");
    const configured = mod.getStaticRpcEndpoints("ZETACHAIN");
    const { nodes } = await verifiedWith("ZETACHAIN", 7000, listed.slice(0, 1), Object.fromEntries(configured.map((url) => [url, 307])));
    assert.deepEqual(nodes.filter((url) => configured.includes(url)), configured);
  });
});
