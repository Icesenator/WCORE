import test from "node:test";
import assert from "node:assert/strict";
import { GM_FACTORIES, RUNTIME_CHAIN_CONFIG_SCHEMA } from "@wcore/shared";
import { chainList, getChain } from "./index.js";
import { priceTokenCascade } from "../pricing/cascade.js";
import { DefiLlamaPriceSource } from "../pricing/sources/defillama.js";
import { DexScreenerPriceSource } from "../pricing/sources/dexscreener.js";
import { GeckoTerminalPriceSource } from "../pricing/sources/geckoterminal.js";
import { MemoryPricingCache, type PricingSourceSet } from "../pricing/types.js";

test("every published chain satisfies the runtime schema", () => {
  const failures = chainList.flatMap((chain) => {
    const result = RUNTIME_CHAIN_CONFIG_SCHEMA.safeParse(chain);
    return result.success
      ? []
      : [`${chain.key}: ${result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`];
  });

  assert.equal(chainList.length, 143, "registry count changed: update the verified roadmaps with the same commit");

  assert.equal(new Set(chainList.map((chain) => chain.key)).size, chainList.length, "chain keys must be unique");
  assert.deepEqual(failures, []);
});

test("runtime schema rejects corrupt published metadata", () => {
  const ethereum = getChain("ETHEREUM");
  assert.ok(ethereum);

  const missingChainId = structuredClone(ethereum);
  delete missingChainId.CHAIN?.CHAIN_ID;
  assert.equal(RUNTIME_CHAIN_CONFIG_SCHEMA.safeParse(missingChainId).success, false);

  const invalidRpc = structuredClone(ethereum);
  invalidRpc.RPC = { ...invalidRpc.RPC, ENDPOINTS: ["not-a-url"] };
  assert.equal(RUNTIME_CHAIN_CONFIG_SCHEMA.safeParse(invalidRpc).success, false);

  const missingNativeSymbol = structuredClone(ethereum);
  missingNativeSymbol.CHAIN = { ...missingNativeSymbol.CHAIN, NATIVE_SYMBOL: "" };
  assert.equal(RUNTIME_CHAIN_CONFIG_SCHEMA.safeParse(missingNativeSymbol).success, false);
});

test("Elysium is Kinetiq's mainnet (99901), with HYPE priced like HyperEVM", () => {
  const chain = getChain("ELYSIUM");

  assert.ok(chain, "ELYSIUM chain should be registered");
  assert.equal(chain.vm, "EVM");
  assert.equal(chain.CHAIN?.NAME, "Elysium");
  assert.equal(chain.CHAIN?.CHAIN_ID, 99901);
  // Never Kinetiq's testnet (99801) nor Vulcan Forged's Elysium (1339, LAVA).
  assert.notEqual(chain.CHAIN?.CHAIN_ID, 99801);
  assert.notEqual(chain.CHAIN?.CHAIN_ID, 1339);
  assert.equal(chain.CHAIN?.NATIVE_SYMBOL, "HYPE");
  assert.equal(chain.CHAIN?.NATIVE_DECIMALS, 18);
  assert.deepEqual(chain.RPC?.ENDPOINTS, ["https://rpc.elysium.kinetiq.xyz"]);
  assert.equal(chain.CHAIN?.NATIVE_LLAMA_ID, getChain("HYPEREVM")?.CHAIN?.NATIVE_LLAMA_ID);
  assert.equal(chain.CHAIN?.NATIVE_GECKO_ID, "hyperliquid");
  assert.equal(chain.CHAIN?.DEX_SLUG, "elysium");
  assert.equal(chain.RPC?.MAX_LOG_RANGE, undefined);
  assert.equal(chain.RPC?.MIN_LOG_SCAN_BLOCKS, 500000);
  assert.ok((chain.RPC?.LOG_CHUNK_BLOCKS as number) > (chain.RPC?.MIN_LOG_SCAN_BLOCKS as number), "one eth_getLogs call per direction: the RPC rate-limits 100 chunked calls");
  assert.equal(chainList.some((c) => c.CHAIN?.CHAIN_ID === 1339 || c.CHAIN?.CHAIN_ID === 99801), false);
});

test("Lisk L2 (1135) stays in the registry so Chain Sentinel can still show held exposure", () => {
  // The network is shut down and the GAS tombstone stops every Sheets scan, but Chain Sentinel
  // reads exposure through this registry: removing Lisk here would turn a held claim
  // (manual claims announced for January 2027) into NOT_COVERED. Same treatment as Gravity.
  assert.equal(getChain("LISK")?.CHAIN?.CHAIN_ID, 1135);
});

test("Abstract native ETH pricing uses the Ethereum oracle ids", () => {
  const chain = getChain("ABSTRACT");

  assert.ok(chain, "ABSTRACT chain should be registered");
  assert.equal(chain.CHAIN?.NATIVE_SYMBOL, "ETH");
  assert.equal(chain.CHAIN?.NATIVE_LLAMA_ID, "coingecko:ethereum");
  assert.equal(chain.CHAIN?.NATIVE_GECKO_ID, "ethereum");
});

test("native coins whose registry id no longer has a live price use the current one, the rest of the chain unchanged", () => {
  for (const [key, chainId, id] of [["PULSECHAIN", 369, "wrapped-pulse-wpls"], ["SHIDO_NETWORK", 9008, "shido-2"], ["CREDITCOIN", 102030, "creditcoin-2"]] as const) {
    const chain = getChain(key);
    assert.equal(chain?.CHAIN?.NATIVE_LLAMA_ID, `coingecko:${id}`);
    assert.equal(chain?.CHAIN?.NATIVE_GECKO_ID, id);
    assert.equal(chain?.CHAIN?.CHAIN_ID, chainId);
    assert.ok(chain?.RPC?.ENDPOINTS?.length);
  }
});

// DefiLlama ignores a chain name it does not know: every token of these chains came back without a price.
// Names read in its own table (@defillama/sdk, providers.json: chain id -> name) and checked against CoinGecko prices.
test("DefiLlama is asked for a token under its own name for the chain", async () => {
  const contract = "0x1111111111111111111111111111111111111111";
  for (const [key, chainId, name] of [
    ["ARBITRUM_NOVA", 42170, "arbitrum_nova"], ["ARC", 5042, "arc"], ["CYBER", 7560, "cyeth"], ["EDU_CHAIN", 41923, "occ"],
    ["HASHKEY", 177, "hsk"], ["IMMUTABLE", 13371, "imx"], ["IOTA_EVM", 8822, "iotaevm"], ["LIGHTLINK", 1890, "lightlink_phoenix"],
    ["MERLIN", 4200, "merlin"], ["PLUME", 98866, "plume_mainnet"], ["SEI", 1329, "sei"], ["SKALE", 2046399126, "europa"],
    ["STORY", 1514, "sty"], ["ZETACHAIN", 7000, "zeta"], ["ZKLINKNOVA", 810180, "zklink"],
  ] as const) {
    const chain = getChain(key)!;
    assert.equal(chain.CHAIN?.CHAIN_ID, chainId);
    const asked: string[] = [];
    const source = new DefiLlamaPriceSource((async (url: string) => {
      asked.push(decodeURIComponent(String(url).split("/").at(-1)!));
      return new Response("{}");
    }) as typeof fetch);
    await source.getTokenPriceUsd({ key: `${key.toLowerCase()}:${contract}`, contract, chain });
    assert.deepEqual(asked, [`${name}:${contract}`]);
  }
  // DexScreener and GeckoTerminal read DEX_SLUG too, under other names.
  assert.equal(getChain("PLUME")?.CHAIN?.DEX_SLUG, "plume-network");
});

// Read on the chains and in ethereum-lists/chains on 2026-12-23. The registry gave these balances the name or the
// price of another coin: GAS was priced as NEO, 62% too high, and WEMIX was called Moonchain.
test("a native balance carries the name and the price of the coin its chain really uses", async () => {
  for (const [key, chainId, name, symbol, id] of [
    ["AEVO", 2999, "Aevo", "ETH", "ethereum"], ["NEO_X", 47763, "Neo X", "GAS", "gas"], ["GENSYN", 685689, "Gensyn", "ETH", "ethereum"],
    ["EDEN", 714, "Eden", "TIA", "celestia"], ["ZKFAIR", 42766, "zkFair", "USDC", "usd-coin"], ["KITEAI", 2366, "KiteAI", "KITE", "kite-2"],
    ["EDU_CHAIN", 41923, "EDU Chain", "EDU", "edu-coin"], ["ENDURANCE", 648, "Endurance", "ACE", "endurance"], ["BXN", 488, "BXN", "BXN", "bxn"],
    ["MOONCHAIN", 1111, "WEMIX3.0", "WEMIX", "wemix-token"], ["LAYERAI", 2800, "AERE Network", "AERE", null], ["AWAJI", 6497, "Awaji (testnet)", "MIZU", null],
  ] as const) {
    const chain = getChain(key)!;
    assert.deepEqual([chain.CHAIN?.CHAIN_ID, chain.CHAIN?.NAME, chain.CHAIN?.NATIVE_SYMBOL], [chainId, name, symbol]);
    assert.doesNotMatch(String(chain.CHAIN?.NATIVE_NAME), /Moonchain|LayerAI/);
    const asked: Array<string | undefined> = [];
    const native = { getTokenPriceUsd: async () => null, getNativePriceUsd: async (_token: unknown, coin?: string) => { asked.push(coin); return null; } };
    const other = { getTokenPriceUsd: async () => null };
    const sources: PricingSourceSet = { defillama: native, coingecko: native, dexscreener: other, geckoterminal: other, jupiter: other, onchainV3: other };
    await priceTokenCascade({
      token: { key: `native@${key.toLowerCase()}`, isNative: true, symbol, chain },
      fxRate: 1, cache: new MemoryPricingCache(), sources,
    });
    assert.deepEqual(asked, id ? [`coingecko:${id}`, id] : [undefined, undefined], key);
  }
});

// BitYuan answers eth_chainId with 2999 too, and Chainlist lists it under that number: its balances were shown as ETH.
test("every Cosmos chain still running can be read from several nodes, none of them withdrawn", () => {
  // publicnode stopped serving Neutron, Noble and Stride: they answer 404 to everything. Neutron had no other node.
  const withdrawn = ["https://neutron-rest.publicnode.com", "https://noble-rest.publicnode.com", "https://cosmoshub-api.lavenderfive.com"];
  const running = chainList.filter((chain) => chain.vm === "COSMOS" && chain.key !== "STRIDE");
  assert.equal(running.length, 9);
  for (const chain of running) {
    const urls = chain.API?.REST_URLS ?? [];
    assert.ok(new Set(urls.map((url) => new URL(url).host)).size >= 3, `${chain.key}: ${urls.join(", ")}`);
    assert.deepEqual(urls.filter((url) => withdrawn.includes(url)), [], chain.key);
    assert.ok(chain.API?.RPC_URL || chain.API?.REST_URL, `${chain.key} keeps the rest of its API settings`);
  }
});

test("Aevo is read on its own node, never on BitYuan", () => {
  assert.deepEqual(getChain("AEVO")?.RPC?.ENDPOINTS, ["https://rpc-aevo-mainnet-prod-0.t.conduit.xyz"]);
});

// GeckoTerminal's own list of networks, 2026-12-23. Four of our names were not in it; "sei-network" and "hyperliquid"
// are, but for the other half of these chains, where none of the EVM contracts exist.
test("GeckoTerminal is asked for each chain under its own name", async () => {
  const contract = "0x00000000000000000000000000000000000000aa";
  for (const [key, network] of [
    ["ETHEREUM_CLASSIC", "ethereum_classic"], ["HYPEREVM", "hyperevm"], ["LIGHTLINK", "lightlink-phoenix"], ["SEI", "sei-evm"],
    ["SHIDO_NETWORK", "shido-network"], ["SKALE", "skale-europa"], ["ARC", "arc"], ["FLOW", "flow-evm"],
  ] as const) {
    const asked = new Set<string>();
    const source = new GeckoTerminalPriceSource(undefined, (async (url: string) => {
      asked.add(String(url).split("/networks/")[1]!.split("/")[0]!);
      return new Response("{}", { status: 404 });
    }) as typeof fetch);
    await source.getTokenPriceUsd({ key: `${key.toLowerCase()}:${contract}`, contract, chain: getChain(key)! });
    assert.deepEqual([...asked], [network], key);
  }
});

test("DexScreener is asked for the tokens of Arc", async () => {
  const contract = "0x00000000000000000000000000000000000000aa";
  const asked: string[] = [];
  const source = new DexScreenerPriceSource((async (url: string) => { asked.push(String(url)); return new Response("[]"); }) as typeof fetch);
  await source.getTokenPriceUsd({ key: `arc:${contract}`, contract, chain: getChain("ARC")! });
  assert.deepEqual(asked, [`https://api.dexscreener.com/tokens/v1/arc/${contract}`]);
});

test("tokens of WEMIX3.0 are priced on WEMIX3.0", () => {
  const { LLAMA_CHAIN_SLUG, GT_NETWORK } = getChain("MOONCHAIN")!.CHAIN!;
  assert.deepEqual([LLAMA_CHAIN_SLUG, GT_NETWORK], ["wemix", "wemix"]);
});

test("Robinhood Chain is registered with verified mainnet metadata", () => {
  const chain = getChain("ROBINHOOD_CHAIN");

  assert.ok(chain, "ROBINHOOD_CHAIN should be registered");
  assert.equal(chain.vm, "EVM");
  assert.equal(chain.CHAIN?.NAME, "Robinhood Chain");
  assert.equal(chain.CHAIN?.CHAIN_ID, 4663);
  assert.equal(chain.CHAIN?.NATIVE_SYMBOL, "ETH");
  assert.equal(chain.CHAIN?.NATIVE_LLAMA_ID, "coingecko:ethereum");
  assert.equal(chain.CHAIN?.NATIVE_GECKO_ID, "ethereum");
  assert.equal(chain.RPC?.ENDPOINTS?.[0], "https://rpc.mainnet.chain.robinhood.com");
});

test("Arc is registered with native USDC and the ERC-20 interface excluded", () => {
  const chain = getChain("ARC");

  assert.ok(chain, "ARC chain should be registered");
  assert.equal(chain.vm, "EVM");
  assert.equal(chain.CHAIN?.NAME, "Arc");
  assert.equal(chain.CHAIN?.CHAIN_ID, 5042);
  // USDC is the native gas token on Arc (18 decimals), not ETH.
  assert.equal(chain.CHAIN?.NATIVE_SYMBOL, "USDC");
  assert.equal(chain.CHAIN?.NATIVE_DECIMALS, 18);
  assert.equal(chain.CHAIN?.NATIVE_LLAMA_ID, "coingecko:usd-coin");
  assert.equal(chain.CHAIN?.NATIVE_GECKO_ID, "usd-coin");
  // The 6-dec ERC-20 USDC interface shares the native balance and the EIP-7708
  // system emitter logs native transfers: both would double-count USDC.
  assert.deepEqual(chain.FLAGS?.EXCLUDE_CONTRACTS, [
    "0x3600000000000000000000000000000000000000",
    "0xfffffffffffffffffffffffffffffffffffffffe",
  ]);
});

test("Somnia keeps the chainId its RPC endpoints actually serve", () => {
  const chain = getChain("SOMNIA");

  assert.ok(chain, "SOMNIA chain should be registered");
  // Every configured endpoint answers eth_chainId with 0x13a7. The config held
  // 50311 twice in the project history, which silently failed each chainId
  // consensus check while the chain itself was live.
  assert.equal(chain.CHAIN?.CHAIN_ID, 5031);
});

test("chains retired on 2026-09-30 stay out of the registry", () => {
  // Dead networks, recorded in wcore-gsheet/docs/chains-retirees.md. This replaced
  // a check of the DEGEN endpoints, which no longer exist since its sunset.
  for (const key of ["BOTANIX", "DEGEN", "DUCKCHAIN", "SUPERPOSITION", "RACE"]) {
    assert.equal(getChain(key), undefined, `${key} is retired and must not be scanned`);
  }
});

test("retired Degen, Superposition and Superseed remain absent from the active registry and GM factories", () => {
  for (const key of ["DEGEN", "SUPERPOSITION", "SUPERSEED"]) {
    assert.equal(getChain(key), undefined, `${key} must not be restored to make GM eligible`);
    assert.equal(GM_FACTORIES[key.toLowerCase()], undefined, `${key} must not advertise an active factory`);
  }
});

test("ABSTRACT keeps its verified mainnet identity while it remains tracked", () => {
  // Verified 2026-10-12 from the primary source (@AbstractChain post 2107554632675340420 and
  // docs.abs.xyz, which renders its own "shutting down" banner): the Abstract L2 winds down on
  // 2026-12-15. Ticket P2-CHAIN-ABSTRACT-WINDDOWN blocks NEW GM deployments (see
  // apps/web/lib/gm-winddown.ts) while keeping the chain tracked so users can still see the
  // assets they must migrate.
  //
  // This guard deliberately does NOT force the chain to stay active: retirement is an
  // evidence-driven decision, so a future removal of ABSTRACT from the registry is allowed
  // and must then be covered by a "remains absent" test, like retired Degen/Superposition.
  const chain = getChain("ABSTRACT");
  if (chain) assert.equal(chain.CHAIN?.CHAIN_ID, 2741, "verified Abstract mainnet chain id (0xAB5)");
});

test("all active GM chains have native pricing oracle ids", () => {
  const missing = Object.keys(GM_FACTORIES)
    .sort()
    .filter((key) => {
      const chain = getChain(key.toUpperCase());
      return !chain || chain.FLAGS?.DISABLE_CHAIN === true || !chain.CHAIN?.NATIVE_SYMBOL || !chain.CHAIN.NATIVE_LLAMA_ID || !chain.CHAIN.NATIVE_GECKO_ID;
    });

  assert.deepEqual(missing, []);
});

test("HyperEVM : stHYPE et wstHYPE sont un même solde, un seul est lu", () => {
  // 2026-12-24 : vingt détenteurs sur vingt avaient les deux, au même rapport. Les additionner doublait leur valeur.
  assert.deepEqual(getChain("HYPEREVM")!.FLAGS?.EXCLUDE_CONTRACTS, ["0x94e8396e0869c9f2200760af0621afd240e1cf38"]);
});
