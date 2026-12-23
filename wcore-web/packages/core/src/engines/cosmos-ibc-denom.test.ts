import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { getCosmosWalletAssets } from "./cosmos.js";
import { MemoryCacheStore } from "../cache/index.js";
import { MemoryPricingCache, type PricingSourceSet } from "../pricing/index.js";

const ADDRESS = "cosmos1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqxuuq9rsa";
/** The denom a chain gives to a token received through `path`: the digest of that path. */
const voucher = (path: string) => `ibc/${createHash("sha256").update(path).digest("hex").toUpperCase()}`;

/** Came through a channel nobody vouches for: only the node can tell what it is. */
const IBC_DENOM = voucher("transfer/channel-999/untrn");
const HASH = IBC_DENOM.slice(4);

const NEW_ROUTE = `/ibc/apps/transfer/v1/denoms/${HASH}`;
const LEGACY_ROUTE = `/ibc/apps/transfer/v1/denom_traces/${HASH}`;

function json(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

/**
 * Serves the wallet with a single IBC balance and lets each test decide how the two
 * denom lookup routes behave.
 */
function makeFetch(routes: { newRoute?: () => Response; legacy?: () => Response }) {
  const seen: string[] = [];
  const fetchImpl = (async (url: string) => {
    const u = String(url);
    seen.push(u);
    if (u.includes("/cosmos/bank/v1beta1/balances/")) {
      return json({ balances: [{ denom: IBC_DENOM, amount: "1000000" }] });
    }
    if (u.includes(NEW_ROUTE)) {
      return routes.newRoute ? routes.newRoute() : json({}, 501);
    }
    if (u.includes(LEGACY_ROUTE)) {
      return routes.legacy ? routes.legacy() : json({}, 404);
    }
    // Staking, rewards, unbonding and anything else: empty but successful.
    return json({});
  }) as unknown as typeof fetch;
  return { fetchImpl, seen };
}

async function scan(routes: Parameters<typeof makeFetch>[0], sources?: PricingSourceSet) {
  const { fetchImpl, seen } = makeFetch(routes);
  const assets = await getCosmosWalletAssets(ADDRESS, "COSMOS_HUB", { fetchImpl, fxRate: 1, sources, sharedPriceCache: new MemoryPricingCache() });
  return { assets, seen };
}

test("an IBC denom resolves through the current denoms route", async () => {
  // Cosmos Hub runs IBC-Go v10: the retired route answers 501 there.
  const { assets } = await scan({
    newRoute: () => json({ denom: { base: "untrn", trace: [{ port_id: "transfer", channel_id: "channel-569" }] } }),
  });

  const token = assets.tokens.find((t) => t.denom === IBC_DENOM);
  assert.ok(token, "the IBC token must be reported");
  assert.equal(token.decimals, 6, "untrn is a micro-denom, so 6 decimals");
  assert.equal(token.balance, 1, "1000000 untrn is 1 NTRN");
  assert.equal(token.symbol, "NTRN");
});

test("an IBC denom still resolves on chains that only expose denom_traces", async () => {
  // Injective and Terra answer 501 on the new route; querying only it left every IBC
  // token on those chains unpriced.
  const { assets, seen } = await scan({
    newRoute: () => json({}, 501),
    legacy: () => json({ denom_trace: { path: "transfer/channel-1", base_denom: "uosmo" } }),
  });

  assert.ok(seen.some((u) => u.includes(LEGACY_ROUTE)), "the legacy route must be tried after a 501");
  const token = assets.tokens.find((t) => t.denom === IBC_DENOM);
  assert.ok(token, "the IBC token must be reported");
  assert.equal(token.decimals, 6);
});

test("an unresolvable IBC denom is reported, never guessed", async () => {
  const { assets } = await scan({
    newRoute: () => json({}, 501),
    legacy: () => json({}, 404),
  });

  const token = assets.tokens.find((t) => t.denom === IBC_DENOM);
  assert.equal(token, undefined, "a denom of unknown scale must not be valued");
  assert.ok(
    assets.errors.some((e) => e.includes("decimals_unknown")),
    "the caller must see why the token was skipped",
  );
});

test("a base denom of unknown scale is not assumed to be six decimals", async () => {
  // factory/, erc20/ and cw20: denoms carry no scale convention; guessing 6 can be
  // twelve orders of magnitude off.
  const { assets } = await scan({
    newRoute: () => json({ denom: { base: "factory/neutron1abc/astro" } }),
  });

  const token = assets.tokens.find((t) => t.denom === IBC_DENOM);
  assert.equal(token, undefined, "a non micro-denom base must stay unvalued");
  assert.ok(assets.errors.some((e) => e.includes("factory/neutron1abc/astro")));
});

test("a liquid-staking derivative inherits the scale of the denomination it wraps", async () => {
  const { assets } = await scan({
    newRoute: () => json({ denom: { base: "stuatom" } }),
  });

  const token = assets.tokens.find((t) => t.denom === IBC_DENOM);
  assert.ok(token, "stuatom wraps uatom and shares its scale");
  assert.equal(token.decimals, 6);
});

test("an atto-scaled derivative is not read as a micro denomination", async () => {
  // staevmos wraps aevmos, which is 18. Treating every st denomination as 6 would be
  // twelve orders of magnitude off.
  const { assets } = await scan({
    newRoute: () => json({ denom: { base: "staevmos" } }),
  });

  const token = assets.tokens.find((t) => t.denom === IBC_DENOM);
  assert.equal(token, undefined, "an unproven scale must never be assumed");
  assert.ok(assets.errors.some((e) => e.includes("staevmos")));
});
test("a resolved IBC denomination is not looked up again on the next scan", async () => {
  const cache = new MemoryCacheStore();
  let lookups = 0;
  const routes = {
    newRoute: () => { lookups++; return json({ denom: { base: "untrn" } }); },
  };

  const first = await (async () => {
    const { fetchImpl } = makeFetch(routes);
    return getCosmosWalletAssets(ADDRESS, "COSMOS_HUB", { fetchImpl, fxRate: 1, cache });
  })();
  assert.ok(first.tokens.find((t) => t.denom === IBC_DENOM), "precondition: resolved once");
  assert.equal(lookups, 1);
  await new Promise((r) => setTimeout(r, 300)); // the cache write is fire-and-forget

  const { fetchImpl } = makeFetch(routes);
  const second = await getCosmosWalletAssets(ADDRESS, "COSMOS_HUB", { fetchImpl, fxRate: 1, cache });

  // A hash is the digest of its trace, so re-resolving it made every scan depend on that
  // endpoint answering right then, for a mapping that cannot change.
  assert.equal(lookups, 1, "the second scan must reuse the cached denomination");
  const token = second.tokens.find((t) => t.denom === IBC_DENOM);
  assert.ok(token, "the token must still be reported from cache");
  assert.equal(token.decimals, 6);
});

// ── Origin of a voucher ────────────────────────────────────────────────

const OSMO_ADDRESS = "osmo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqpq8k7k";

/** Prices by DefiLlama identifier only. `asked` records every request, whatever the source. */
function pricesById(prices: Record<string, number>) {
  const asked: string[] = [];
  const byId = (source: string) => async (token: { contract?: string | null }, id?: string) => {
    asked.push(`${source} ${id ?? token.contract}`);
    return source === "defillama" && id && prices[id] != null ? prices[id]! : null;
  };
  const sources = {
    defillama: { getNativePriceUsd: byId("defillama"), getTokenPriceUsd: byId("defillama") },
    dexscreener: { getTokenPriceUsd: byId("dexscreener") },
    geckoterminal: { getTokenPriceUsd: byId("geckoterminal") },
    coingecko: { getNativePriceUsd: byId("coingecko"), getTokenPriceUsd: byId("coingecko") },
    jupiter: { getTokenPriceUsd: byId("jupiter") },
    onchainV3: { getTokenPriceUsd: byId("onchain") },
  } as unknown as PricingSourceSet;
  return { sources, asked };
}

/** Reads a wallet holding `denoms` (1 000 000 units each); `bases` is what the node says of a hash. */
async function readWallet(
  chain: string,
  denoms: string[],
  opts: { prices?: Record<string, number>; bases?: Record<string, string>; priceCache?: MemoryPricingCache } = {},
) {
  const lookups: string[] = [];
  const fetchImpl = (async (url: string) => {
    if (url.includes("/bank/v1beta1/balances/")) return json({ balances: denoms.map((denom) => ({ denom, amount: "1000000" })) });
    if (!url.includes("/ibc/apps/transfer/")) return json({ delegation_responses: [], unbonding_responses: [], total: [] });
    lookups.push(url);
    const base = opts.bases?.[`ibc/${url.split("/").pop()}`];
    return base ? json({ denom: { base }, denom_trace: { base_denom: base } }) : json({}, 501);
  }) as unknown as typeof fetch;
  const { sources, asked } = pricesById(opts.prices ?? {});
  const assets = await getCosmosWalletAssets(OSMO_ADDRESS, chain, { fetchImpl, fxRate: 1, sources, sharedPriceCache: opts.priceCache ?? new MemoryPricingCache() });
  const token = (denom: string) => assets.tokens.find((t) => t.denom === denom);
  return { assets, token, lookups, asked };
}

test("a voucher that came through an official channel is recognised by its hash, no node being asked", async () => {
  const ntrn = voucher("transfer/channel-569/untrn");
  assert.equal(ntrn, "ibc/0025F8A87464A471E66B234C4F93AEC5B4DA3D42D7986451A059273426290DD5");

  const { token, lookups } = await readWallet("COSMOS_HUB", [ntrn], { prices: { "coingecko:neutron-3": 0.5 } });

  assert.equal(token(ntrn)?.symbol, "NTRN");
  assert.equal(token(ntrn)?.decimals, 6);
  assert.equal(token(ntrn)?.balance, 1);
  assert.equal(token(ntrn)?.priceEur, 0.5, "it is worth the coin of its home chain");
  assert.deepEqual(lookups, []);
});

test("the dollar of Noble keeps its peg", async () => {
  const usdc = voucher("transfer/channel-750/uusdc");

  const { token } = await readWallet("OSMOSIS", [usdc]);

  assert.equal(token(usdc)?.symbol, "USDC");
  assert.equal(token(usdc)?.priceEur, 1);
});

test("a voucher that only bears the name of a known coin has a balance and no price", async () => {
  const atom = voucher("transfer/channel-999/uatom");
  const usdc = voucher("transfer/channel-999/uusdc");

  const { assets, token, asked } = await readWallet("OSMOSIS", [atom, usdc], {
    bases: { [atom]: "uatom", [usdc]: "uusdc" },
    prices: { "coingecko:cosmos": 5, "coingecko:usd-coin": 1 },
  });

  assert.equal(token(atom)?.symbol, "ATOM");
  assert.equal(token(atom)?.balance, 1);
  assert.equal(token(atom)?.priceEur, null);
  assert.equal(token(usdc)?.balance, 1);
  assert.equal(token(usdc)?.priceEur, null);
  assert.equal(assets.totalValueEur, 0);
  assert.deepEqual(asked.filter((request) => !request.endsWith("coingecko:osmosis") && !request.endsWith(" osmosis")), [], "no source is asked about them");
  assert.deepEqual(assets.errors.filter((e) => /^(?:ATOM|USDC) price/.test(e)), [], "nothing failed: there is no price to wait for");
});

test("another channel to the same chain is not the official one", async () => {
  // Hub channel-436 carries 2 000 billion "KAVA"; the official channel is 277.
  const fake = voucher("transfer/channel-436/ukava");
  const real = voucher("transfer/channel-277/ukava");

  const { token } = await readWallet("COSMOS_HUB", [fake, real], { bases: { [fake]: "ukava" }, prices: { "coingecko:kava": 0.05 } });

  assert.equal(token(fake)?.priceEur, null);
  assert.equal(token(real)?.priceEur, 0.05);
});

test("the coins of Terra Classic are not those of Terra", async () => {
  // Same denom, another chain: read by its name, the old LUNA was worth 700 times its price.
  const lunc = voucher("transfer/channel-72/uluna");
  const ustc = voucher("transfer/channel-72/uusd");
  const luna = voucher("transfer/channel-251/uluna");

  const { token } = await readWallet("OSMOSIS", [lunc, ustc, luna], {
    bases: { [lunc]: "uluna", [ustc]: "uusd", [luna]: "uluna" },
    prices: { "coingecko:terra-luna": 0.0000365, "coingecko:terrausd": 0.00305, "coingecko:terra-luna-2": 0.03 },
  });

  assert.deepEqual([token(lunc)?.symbol, token(lunc)?.priceEur], ["LUNC", 0.0000365]);
  assert.deepEqual([token(ustc)?.symbol, token(ustc)?.priceEur], ["USTC", 0.00305]);
  assert.deepEqual([token(luna)?.symbol, token(luna)?.priceEur], ["LUNA", 0.03]);
});

test("the dollars of Axelar have their own name and price", async () => {
  const usdc = voucher("transfer/channel-208/uusdc");
  const usdt = voucher("transfer/channel-208/uusdt");

  const { token } = await readWallet("OSMOSIS", [usdc, usdt], {
    bases: { [usdc]: "uusdc", [usdt]: "uusdt" },
    prices: { "coingecko:axlusdc": 0.9995, "coingecko:axelar-usdt": 0.999 },
  });

  assert.deepEqual([token(usdc)?.symbol, token(usdc)?.priceEur], ["axlUSDC", 0.9995]);
  assert.deepEqual([token(usdt)?.symbol, token(usdt)?.priceEur], ["axlUSDT", 0.999]);
});

test("a price remembered under the voucher, from the time it was found by name, is not served", async () => {
  const lunc = voucher("transfer/channel-72/uluna");
  const atom = voucher("transfer/channel-999/uatom");
  const priceCache = new MemoryPricingCache();
  for (const denom of [lunc, atom]) {
    priceCache.setPrice(`osmosis:${denom}`.toLowerCase(), { priceEur: 0.03, ts: Date.now(), source: "coingecko", symbol: "LUNA" });
    priceCache.setPrice(`osmosis:${denom}`, { priceEur: 0.03, ts: Date.now(), source: "coingecko", symbol: "LUNA" });
  }

  const { token } = await readWallet("OSMOSIS", [lunc, atom], { bases: { [lunc]: "uluna", [atom]: "uatom" }, priceCache });

  assert.equal(token(lunc)?.priceEur, null);
  assert.equal(token(atom)?.priceEur, null);
});

test("a bare denom named after the coin of another chain is not that coin", async () => {
  const { token } = await readWallet("OSMOSIS", ["uatom"], { prices: { "coingecko:cosmos": 5 } });

  assert.equal(token("uatom")?.balance, 1);
  assert.equal(token("uatom")?.priceEur, null);
});

test("the lookup route a chain refuses is not asked again for every voucher", async () => {
  // Seven of our nine chains refuse the current route on all their nodes.
  const denoms = Array.from({ length: 30 }, (_, i) => voucher(`transfer/channel-999/u${"abcdefghijklmnopqrstuvwxyzabcd"[i]}${i < 26 ? "x" : "y"}`));
  let refused = 0;
  const fetchImpl = (async (url: string) => {
    if (url.includes("/bank/v1beta1/balances/")) return json({ balances: denoms.map((denom) => ({ denom, amount: "1000000" })) });
    if (url.includes("/transfer/v1/denoms/")) { refused += 1; return json({}, 501); }
    if (url.includes("/transfer/v1/denom_traces/")) return json({ denom_trace: { base_denom: "ufoo" } });
    return json({ delegation_responses: [], unbonding_responses: [], total: [] });
  }) as unknown as typeof fetch;
  const { sources } = pricesById({});
  const read = () => getCosmosWalletAssets(OSMO_ADDRESS, "INJECTIVE", { fetchImpl, fxRate: 1, sources, sharedPriceCache: new MemoryPricingCache() });

  assert.equal((await read()).tokens.length, 30);
  const first = refused;
  assert.equal((await read()).tokens.length, 30);

  assert.ok(first > 0, "precondition: the current route is asked first");
  assert.equal(refused, first, "the second read goes straight to the route that answers");
});
