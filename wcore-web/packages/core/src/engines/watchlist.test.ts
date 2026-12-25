// Run: node --import tsx --test packages/core/src/engines/watchlist.test.ts
// 2026-12-24 : sur les chaînes sans explorateur, une lecture ne trouvait que les jetons reçus récemment et paraissait
// complète. 57 adresses sur 90 avaient un jeton connu que rien ne montrait. Une liste est donc interrogée à chaque lecture.
import { test } from "node:test";
import assert from "node:assert/strict";
import { getEvmWalletAssets, getEvmWalletsAssets } from "./evm.js";
import { _blockCache } from "./evm-balances.js";
import { MemoryCacheStore } from "../cache/memory-cache.js";
import { MemoryPricingCache, type PricingSourceSet } from "../pricing/index.js";
import { EvmRpc } from "../rpc/index.js";
import { cacheKey, detectScam } from "@wcore/shared";
import { getChain } from "../chains/index.js";
import { getDiscoveryCacheKey, getKnownTokensForChain, isListedToken } from "../tokens/discovery.js";
import { getWatchlistForChain } from "../tokens/watchlist.js";
import { WATCHLIST_DATA } from "../tokens/watchlist-data.js";
import type { DiscoveredToken } from "../tokens/types.js";
import type { EvmWalletAssets } from "./evm-types.js";

const CHAIN = "SONIC", CHAIN_ID = "0x92", HEAD = 80_000_000;
const OWNER = "0x00000000000000000000000000000000000000a1";
const MULTICALL = "0xca11bde05977b3631167028862be2a173976ca11";
const LIST = getWatchlistForChain(CHAIN);
const HELD = LIST.find((t) => t.symbol === "USDC")!;
const word = (n: bigint | number) => BigInt(n).toString(16).padStart(64, "0");

/** Un jeton hors de nos listes, reçu trop loin pour la recherche dans les blocs. */
const OLD = "0x5555555555555555555555555555555555555555";
const text = (value: string) => `0x${word(32)}${word(value.length)}${Buffer.from(value).toString("hex").padEnd(64, "0")}`;
const META: Record<string, string> = { "0x95d89b41": text("OLD"), "0x06fdde03": text("Old Token"), "0x313ce567": `0x${word(18)}` };

/** Faux nœud : HELD est détenu, tout le reste vaut zéro. `down` : aucun appel groupé ne répond ; `mute` : ce contrat se tait. */
function fakeNode({ down = false, mute = [] as string[], sold = false, head = HEAD, nameless = false, alone = [] as string[], refused = [] as string[], lone = [] as string[] } = {}) {
  const single: string[] = [], urls: string[] = [];
  const balance = (contract: string) => word(contract === OLD && !sold ? 7n * 10n ** 18n : contract === HELD.contract && !sold ? 5n * 10n ** BigInt(HELD.decimals) : 0n);
  const reply = (req: { id: number; method: string; params: Array<{ to: string; data: string }> }, url: string) => {
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id: req.id, result });
    const refusal = { jsonrpc: "2.0", id: req.id, error: { code: 3, message: "execution reverted" } };
    const broken = { jsonrpc: "2.0", id: req.id, error: { code: -32603, message: "internal error" } };
    if (req.method === "eth_chainId") return ok(CHAIN_ID);
    if (req.method === "eth_blockNumber") return ok(`0x${head.toString(16)}`);
    if (req.method === "eth_getBalance") return ok("0x0");
    if (req.method === "eth_getLogs") return ok([]);
    if (req.method !== "eth_call") return refusal;
    const { to, data } = req.params[0]!;
    if (to.toLowerCase() === OLD && META[data]) return nameless ? broken : ok(META[data]);
    if (refused.includes(to.toLowerCase())) return refusal;
    if (lone.includes(to.toLowerCase())) { if (!urls.includes(url)) urls.push(url); return url === urls[0] ? ok(`0x${word(0)}`) : broken; }
    if (to.toLowerCase() !== MULTICALL) { single.push(to.toLowerCase()); return down || mute.includes(to.toLowerCase()) ? broken : ok(`0x${balance(to.toLowerCase())}`); }
    if (down) return broken;
    const at = (i: number) => data.slice(10 + i * 64, 10 + (i + 1) * 64), count = Number(BigInt(`0x${at(2)}`));
    const entries = Array.from({ length: count }, (_, i) => {
      const contract = `0x${at(3 + Number(BigInt(`0x${at(3 + i)}`)) / 32).slice(24)}`;
      return [...mute, ...alone, ...refused, ...lone].includes(contract) ? word(0) + word(64) + word(0) : word(1) + word(64) + word(32) + balance(contract);
    });
    let offset = count * 32;
    const heads = entries.map((entry) => { const head = word(offset); offset += entry.length / 2; return head; });
    return ok(`0x${word(32)}${word(count)}${heads.join("")}${entries.join("")}`);
  };
  const fetchImpl = (async (url: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    return new Response(JSON.stringify(Array.isArray(body) ? body.map((req) => reply(req, url)) : reply(body, url)), { status: 200 });
  }) as unknown as typeof fetch;
  return { rpc: new EvmRpc(fetchImpl), single };
}

let coinGeckoAsked = 0;
const sources: PricingSourceSet = {
  defillama: { getTokenPriceUsd: async () => null, getNativePriceUsd: async () => null },
  dexscreener: { getTokenPriceUsd: async () => null },
  geckoterminal: { getTokenPriceUsd: async () => null },
  coingecko: { getNativePriceUsd: async () => null, getTokenPriceUsd: async () => { coinGeckoAsked++; return 1; } },
  jupiter: { getTokenPriceUsd: async () => null },
  onchainV3: { getTokenPriceUsd: async () => null },
};
type Extra = { heldContracts?: string[]; customTokens?: string[]; strictTokens?: boolean; forceRefresh?: boolean };
const options = (rpc: EvmRpc, cache: MemoryCacheStore, extra: Extra) => {
  _blockCache.clear();
  return { rpc, cache, sources, sharedPriceCache: new MemoryPricingCache(), fxRate: 1, forceRefresh: true, ...extra };
};
const engines: Record<string, (rpc: EvmRpc, cache: MemoryCacheStore, extra?: Extra) => Promise<EvmWalletAssets>> = {
  "une adresse": (rpc, cache, extra = {}) => getEvmWalletAssets(OWNER, CHAIN, options(rpc, cache, extra)),
  "lot": async (rpc, cache, extra = {}) => (await getEvmWalletsAssets([OWNER], CHAIN, options(rpc, cache, extra))).wallets[0]!.assets,
};
const degraded = (assets: EvmWalletAssets) => assets.errors.filter((e) => e.startsWith("[DEGRADED]"));

for (const [name, read] of Object.entries(engines)) {
  test(`${name} : un jeton de la liste reçu il y a longtemps est lu, les autres ne laissent aucune trace`, async () => {
    const cache = new MemoryCacheStore(), node = fakeNode();
    const assets = await read(node.rpc, cache);
    assert.deepEqual(assets.tokens.map((t) => [t.contract, t.balance]), [[HELD.contract, 5]]);
    assert.deepEqual(degraded(assets), []);
    assert.deepEqual(node.single, [], "aucun jeton n'est demandé seul");
    const kept = (await cache.get<DiscoveredToken[]>(getDiscoveryCacheKey(OWNER, CHAIN))) ?? [];
    assert.ok(!kept.some((t) => t.source === "watchlist"), "une correction de la liste vaut dès la lecture suivante");
    const other = LIST.find((t) => t.contract !== HELD.contract)!;
    assert.equal(await cache.get(`token:${CHAIN.toLowerCase()}:${other.contract}:${OWNER}`), undefined, "aucun solde nul n'est écrit");
  });

  test(`${name} : être dans la liste ne garantit pas le prix`, async () => {
    coinGeckoAsked = 0;
    const assets = await read(fakeNode().rpc, new MemoryCacheStore());
    assert.equal(assets.tokens[0]!.priceEur, null, "pas de 1 $ accordé au seul nom « USDC »");
    assert.equal(coinGeckoAsked, 0, "pas de prix cherché par symbole");
  });

  test(`${name} : si le nœud ne répond pas, une seule erreur le dit`, async () => {
    const node = fakeNode({ down: true });
    const assets = await read(node.rpc, new MemoryCacheStore());
    assert.deepEqual(degraded(assets), [`[DEGRADED] token list balance unavailable: ${LIST.length} known tokens left unread`]);
    assert.deepEqual(node.single, []);
  });

  test(`${name} : un jeton de la liste resté muet est relu seul, puis nommé`, async () => {
    const mute = LIST.find((t) => t.contract !== HELD.contract)!;
    const assets = await read(fakeNode({ mute: [mute.contract] }).rpc, new MemoryCacheStore());
    assert.deepEqual(assets.tokens.map((t) => t.contract), [HELD.contract]);
    assert.equal(degraded(assets).length, 1);
    assert.match(degraded(assets)[0]!, new RegExp(`^\\[DEGRADED\\] ${mute.symbol.replace(/[^\w]/g, ".")} balance unavailable`));
  });

  test(`${name} : si la recherche de jetons échoue, la liste et les jetons déjà connus restent lus`, async () => {
    const known: DiscoveredToken = { contract: "0x4444444444444444444444444444444444444444", symbol: "OLD", name: "Old Token", decimals: 18, source: "logs" };
    const key = getDiscoveryCacheKey(OWNER, CHAIN);
    class BrokenSearch extends MemoryCacheStore {
      override get<T>(asked: string): Promise<T | undefined> {
        if (asked === `${key}:retry`) throw new Error("cache down");
        return super.get<T>(asked);
      }
    }
    const cache = new BrokenSearch(), node = fakeNode();
    await cache.set(key, [known], 86_400_000);
    await cache.set(`${key}:block`, HEAD - 500, 86_400_000);
    const assets = await read(node.rpc, cache);
    assert.deepEqual(assets.tokens.map((t) => t.contract), [HELD.contract]);
    assert.ok(assets.errors.includes("discovery failed; using cached tokens"));
    assert.deepEqual((await cache.get<DiscoveredToken[]>(key))!.map((t) => t.contract), [known.contract], "rien n'est oublié");
    assert.equal(await cache.get(`${key}:block`), HEAD - 500, "les blocs non cherchés le seront à la lecture suivante");
  });

  test(`${name} : un jeton de la liste vendu depuis la dernière lecture n'est plus compté`, async () => {
    // Le moteur ressert ses derniers soldes quand il ne trouve aucun jeton : la vente, trop ancienne pour les blocs
    // cherchés, passait alors inaperçue.
    const cache = new MemoryCacheStore(), usual = { forceRefresh: false };
    assert.equal((await read(fakeNode().rpc, cache, usual)).tokens.length, 1);
    await new Promise((resolve) => setTimeout(resolve, 20)); // écritures en arrière-plan
    const after = await read(fakeNode({ sold: true, head: HEAD + 200_000 }).rpc, cache, usual);
    assert.deepEqual(after.tokens, []);
    assert.ok(!after.errors.some((e) => e.startsWith("[BAL_CACHE]")));
  });

  test(`${name} : une lecture limitée à des jetons choisis n'interroge pas la liste`, async () => {
    const other = LIST.find((t) => t.contract !== HELD.contract)!;
    const assets = await read(fakeNode().rpc, new MemoryCacheStore(), { customTokens: [other.contract], strictTokens: true });
    assert.deepEqual(assets.tokens, []);
  });
}

// 2026-12-25 : le classeur supprime une ligne absente d'une lecture complète. Il dit lesquelles il montre : chacune est relue.
const readHeld = (node: ReturnType<typeof fakeNode>, heldContracts: string[], extra: Extra = {}, cache = new MemoryCacheStore()) => engines["une adresse"]!(node.rpc, cache, { heldContracts, ...extra });

test("un jeton déjà montré, que rien d'autre ne trouve, est relu à chaque lecture", async () => {
  const assets = await readHeld(fakeNode(), [OLD.toUpperCase().replace("0X", "0x"), HELD.contract, "native", OLD]);
  assert.deepEqual(assets.tokens.map((t) => [t.symbol, t.balance]).sort(), [["OLD", 7], ["USDC", 5]]);
  assert.deepEqual(degraded(assets), []);
});

test("un jeton déjà montré puis vendu disparaît, sans erreur", async () => {
  const assets = await readHeld(fakeNode({ sold: true }), [OLD]);
  assert.deepEqual([assets.tokens, degraded(assets)], [[], []]);
});

test("un jeton déjà montré dont le solde ou la fiche reste muet rend la lecture incomplète", async () => {
  for (const node of [fakeNode({ mute: [OLD] }), fakeNode({ nameless: true })]) {
    const assets = await readHeld(node, [OLD]);
    assert.ok(!assets.tokens.some((t) => t.contract === OLD));
    assert.ok(assets.errors.includes("[DEGRADED] held token balance unavailable: 1 contracts left unread"), assets.errors.join(" | "));
  }
});

test("un portefeuille dit vide par une lecture précédente est relu si le classeur montre des jetons", async () => {
  const cache = new MemoryCacheStore(), usual = { forceRefresh: false };
  await cache.set(cacheKey("emptyWallet", { chainKey: CHAIN.toLowerCase(), address: OWNER }), { chain: "sonic", chainName: "Sonic", nativeSymbol: "S" }, 600_000);
  assert.ok((await engines["une adresse"]!(fakeNode({ sold: true }).rpc, cache, usual)).errors.some((e) => e.startsWith("[CACHED_EMPTY]")), "le vide est bien gardé");
  assert.ok((await readHeld(fakeNode(), [OLD], usual, cache)).tokens.some((t) => t.contract === OLD));
});

const UNREAD = "[DEGRADED] held token balance unavailable: 1 contracts left unread";
const known: DiscoveredToken = { contract: OLD, symbol: "OLD", name: "Old Token", decimals: 18, source: "logs" };

test("un jeton déjà montré et déjà connu, que les nœuds refusent ou qu'un seul dit à zéro, rend la lecture incomplète", async () => {
  for (const node of [{ refused: [OLD] }, { lone: [OLD] }]) {
    const cache = new MemoryCacheStore();
    await cache.set(getDiscoveryCacheKey(OWNER, CHAIN), [known], 86_400_000);
    for (const pass of [1, 2]) {
      const assets = await readHeld(fakeNode(node), [OLD], {}, cache);
      assert.ok(assets.errors.includes(UNREAD), `${Object.keys(node)[0]}, lecture ${pass} : ${assets.errors.join(" | ")}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(!(await readHeld(fakeNode(node), [], {}, cache)).errors.includes(UNREAD), "seulement s'il est montré");
  }
});

test("un jeton déjà montré qui ne répond que seul est lu ; un seul nœud ne prouve pas un zéro", async () => {
  const alone = await readHeld(fakeNode({ alone: [OLD] }), [OLD]);
  assert.deepEqual([alone.tokens.find((t) => t.contract === OLD)?.balance, degraded(alone)], [7, []]);
  assert.deepEqual(degraded(await readHeld(fakeNode({ lone: [OLD] }), [OLD])), [UNREAD]);
});

test("beaucoup de jetons déjà montrés restés muets font une seule erreur, sans demande un par un", async () => {
  const many = Array.from({ length: 11 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, "7")}`), node = fakeNode({ mute: many });
  assert.deepEqual(degraded(await readHeld(node, many)), ["[DEGRADED] held token balance unavailable: 11 contracts left unread"]);
  assert.deepEqual(node.single, []);
});

test("le raccourci « pas d'activité » ne cache ni un jeton déjà montré, ni son silence", async () => {
  const cache = new MemoryCacheStore(), usual = { forceRefresh: false };
  await engines["une adresse"]!(fakeNode({ sold: true }).rpc, cache, usual);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok((await readHeld(fakeNode(), [OLD], usual, cache)).tokens.some((t) => t.contract === OLD));
  assert.ok((await readHeld(fakeNode({ sold: true, mute: [OLD] }), [OLD], usual, cache)).errors.includes(UNREAD));
});

test("une lecture limitée à des jetons choisis ne relit pas les autres", async () => {
  const assets = await readHeld(fakeNode(), [OLD], { customTokens: [HELD.contract], strictTokens: true });
  assert.deepEqual(assets.tokens.map((t) => t.contract), [HELD.contract]);
});

test("la liste ne donne aucun des droits du registre et n'en répète rien", async () => {
  for (const chainKey of Object.keys(WATCHLIST_DATA)) {
    const list = getWatchlistForChain(chainKey);
    const known = new Set((await getKnownTokensForChain(chainKey)).map((t) => t.contract.toLowerCase()));
    const aliases = new Set((getChain(chainKey)!.FLAGS?.EXCLUDE_CONTRACTS ?? []).map((c) => String(c).toLowerCase()));
    assert.equal(new Set(list.map((t) => t.contract)).size, list.length, `${chainKey} : doublon`);
    assert.ok(list.length > 0 && list.length <= 400, chainKey);
    for (const token of list) {
      assert.match(token.contract, /^0x[0-9a-f]{40}$/);
      assert.equal(token.source, "watchlist");
      assert.ok(token.symbol && token.name && Number.isInteger(token.decimals) && token.decimals >= 0 && token.decimals <= 36, `${chainKey} ${token.contract}`);
      assert.ok(![token.symbol, token.name].some((text) => token.contract.startsWith(text.toLowerCase())), `${chainKey} ${token.contract} : nom non lu`);
      assert.ok(!isListedToken(chainKey, token.contract), `${chainKey} ${token.symbol} : déjà au registre`);
      assert.ok(!known.has(token.contract) && !aliases.has(token.contract), `${chainKey} ${token.symbol}`);
      assert.ok(!detectScam("", "", 1, 1, token.contract).reasons.includes("blocked contract"), `${chainKey} ${token.symbol} : écarté à la main`);
    }
  }
});
