// Run: pnpm --filter @wcore/shared test
import { test } from "vitest";
import assert from "node:assert/strict";
import { addAdminBlocked, detectScam, SCAM_RULES_VERSION, type GoPlusSignal } from "./scam-detector.js";

test("SCAM_RULES_VERSION includes confirmed honeypot blocking", () => {
  assert.ok(SCAM_RULES_VERSION >= 30, "rules version must be bumped to 30");
});

test("blocks the World Chain Coffee2Coin phantom-price scam", () => {
  const result = detectScam("Coffee2", "Coffee2Coin", 10, 1.74, "0x51c707920d1ee9b308b5754675a0bf856cd25eea");
  assert.equal(result.level, "scam", "Coffee2Coin must be hard-blocked");
});

test("blocks the Ethos - Base SKYAI honeypot dusting contract", () => {
  const result = detectScam("SKYAI", "SKYAI", 82331103, 0, "0xce014b9c1ac69e01792e9db7393075146a1d4055");
  assert.equal(result.isSuspicious, true, "SKYAI must be flagged");
  assert.equal(result.level, "scam");
  assert.ok(result.reasons.some((r) => r.toLowerCase().includes("blocked")), "blocked contract reason expected");
});

test("blocks the two unsolicited Elysium tokens", () => {
  const pepe = detectScam("ep/acc", "Elysium Pepe Acceleration", 110000, 0.003441419274, "0x716DA70796d502b3c9ceb5c4876ba60f511dd8a0");
  const fakeUsdc = detectScam("USDC", "United States Digital Coin", 3, 0.001347795318, "0xd56786d59f898ab020f386bc21fc08bfd576a942");
  for (const result of [pepe, fakeUsdc]) {
    assert.equal(result.level, "scam");
    assert.ok(result.reasons.some((r) => r.toLowerCase().includes("blocked")));
  }
  // Le vrai USDC d'Elysium reste propre.
  assert.equal(detectScam("USDC", "USDC", 0.110556, 0.9015655244, "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65").level, "clean");
});

test("blocks the known zkanalyst ZK impersonator contract", () => {
  const result = detectScam("ZK", "zkanalyst", 1, 0.006870557357, "0x2937489455711b275e854fb8e2238d0b7cc5fa7b");
  assert.equal(result.isSuspicious, true, "zkanalyst must be flagged");
  assert.equal(result.level, "scam");
  assert.ok(result.reasons.some((r) => r.toLowerCase().includes("blocked")), "blocked contract reason expected");
});

test("flags a ZK-ticker impersonator with an unrelated name via the heuristic", () => {
  const result = detectScam("ZK", "Analyst Token", 1, 0.0068, "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  assert.equal(result.isSuspicious, true, "ZK + unrelated name must be suspicious");
  assert.ok(result.score >= 2, `score should reach suspicious, got ${result.score}`);
  assert.ok(result.reasons.some((r) => r.includes("ZK")), "reason should mention the impersonated ticker");
});

test("does not flag the real ZK token (name contains the ticker)", () => {
  const result = detectScam("ZK", "ZKsync", 100, 0.0068, "0x5A7d6b2F92C77FAD6CCaBd7EE9d4c5a17c9fD9b2");
  assert.equal(result.isSuspicious, false, "real ZKsync must stay clean");
});

test("does not flag WIF meme token whose name matches the ticker", () => {
  const result = detectScam("WIF", "dogwifhat", 5000, 2.4, "0x9sadasdasd");
  assert.equal(result.isSuspicious, false, "dogwifhat is the real WIF");
});

test("does not flag stETH whose name mentions the ticker", () => {
  const result = detectScam("STETH", "Lido Staked Ether", 1.5, 3000, "0xae7ab96520de3a18e5e111b5eaab095312d7fe84");
  assert.equal(result.isSuspicious, false, "Lido stETH is legitimate");
});

test("does not flag ARB with a name matching Arbitrum", () => {
  const result = detectScam("ARB", "Arbitrum", 10, 0.9, "0x912ce59144191c1204e64559fe8253a0e49e6548");
  assert.equal(result.isSuspicious, false, "Arbitrum ARB is legitimate");
});

test("flags OP ticker with an unrelated financial name", () => {
  const result = detectScam("OP", "OperaFinance", 1, 0.005, "0x1111111111111111111111111111111111111111");
  assert.equal(result.isSuspicious, true, "OP + unrelated name must be suspicious");
});

test("blocks the World Chain AnimeCoin phantom-price scam", () => {
  const result = detectScam("Anime", "AnimeCoin", 20, 19.05, "0xffb41fbf0935e16e1cbf25a4c8e05e437c1c6f95");
  assert.equal(result.level, "scam", "AnimeCoin must be hard-blocked");
  assert.ok(result.reasons.some((r) => r.toLowerCase().includes("blocked")));
});

test("blocks the World Chain RamenCoin phantom-price scam", () => {
  const result = detectScam("Ramen", "RamenCoin", 10, 13.04, "0xc6f44893a558d9ae0576a2bb6bfa9c1c3f313815");
  assert.equal(result.level, "scam", "RamenCoin must be hard-blocked");
});

test("blocks the World Chain CoffeeCoin phantom-price scam", () => {
  const result = detectScam("Coffee", "CoffeeCoin", 10, 11.33, "0x5ef30ba3a27b92399a46ee86d2b810ee7e9d8abc");
  assert.equal(result.level, "scam", "CoffeeCoin must be hard-blocked");
});

test("flags generic <Noun>Coin with phantom high value via heuristic", () => {
  const result = detectScam("Foo", "FooCoin", 50, 15, "0xbaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  assert.equal(result.isSuspicious, true, "generic noun+Coin with high phantom value must be suspicious");
  assert.ok(result.score >= 4, `score should be scam-level, got ${result.score}`);
});

test("does not flag real tokens with generic names and genuine value", () => {
  const real = [
    ["BONK", "Bonk", 100_000_000, 0.00000005, "0x1151cb3d861920e07a38e03eead12d6657e9f9e1"], // real BONK (Bonk on Solana) - low value per token
    ["LINK", "ChainLink Token", 5, 18, "0x514910771af9ca656af840dff83e8264ecf986ca"], // real LINK
    ["UNI", "Uniswap", 2, 9, "0x1f9840a85d5af5bf1d1762f925bdaddc4201f984"], // real UNI
    ["AAVE", "Aave", 1, 90, "0x7fc66500c84a76ad7e9c93437bfc5ac33e2ddae9"], // real AAVE
  ];
  for (const entry of real as Array<[string, string, number, number, string]>) {
    const [symbol, name, balance, price, contract] = entry;
    const result = detectScam(symbol, name, balance, price, contract);
    assert.equal(result.isSuspicious, false, `${symbol} (${name}) must not be flagged`);
  }
});

test("does not flag genuine project tokens with noun+Token names", () => {
  const real = [
    ["COMP", "Compound", 3, 45, "0xc00e94cb662c3520282e6f5717214004a7f26888"],
    ["MKR", "Maker", 0.5, 1200, "0x9f8f72aa9304c8b593d555f12ef6589cc3a579a2"],
    ["CRV", "Curve DAO Token", 100, 0.35, "0xd533a949740bb3306d119cc777fa900ba034cd52"],
    ["PEPE", "Pepe", 1_000_000, 0.000001, "0x6982508145454ce325ddbe47a25d4ec3d2311933"],
  ];
  for (const entry of real as Array<[string, string, number, number, string]>) {
    const [symbol, name, balance, price, contract] = entry;
    const result = detectScam(symbol, name, balance, price, contract);
    assert.equal(result.isSuspicious, false, `${symbol} (${name}) must not be flagged`);
  }
});

test("does not flag WLD/Worldcoin (real World Chain token)", () => {
  const result = detectScam("WLD", "Worldcoin", 10, 2, "0x1237");
  assert.equal(result.isSuspicious, false, "Worldcoin is legitimate");
  assert.equal(result.level, "clean");
});

test("blocks a GoPlus-confirmed honeypot without relying on a manual blocklist", () => {
  const result = detectScam(
    "Moon",
    "MoonCoin",
    70,
    0.01,
    "0xd418f9fe0052856558b88f3f530130e0dd306a82",
    {
      goPlus: {
        available: true,
        isHoneypot: true,
        isBlacklisted: true,
        canTakeBackOwnership: false,
      },
    },
  );
  assert.equal(result.level, "scam");
  assert.ok(result.reasons.includes("goplus: honeypot"));
});

test("flags a phantom-price dust token via dead screen pool enrichment (SKYAI pattern)", () => {
  const result = detectScam(
    "SKYAI",
    "SKYAI",
    82.33,
    0.0000005,
    "0x00000000000000000000000000000000000d4055",
    { dexLiquidityUsd: 0.05, dexVolume24h: 0, dexBuys24h: 0 },
  );
  assert.equal(result.level, "scam", "dead screen pool must be scam regardless of unit price");
  assert.ok(result.reasons.some((r) => r.includes("dead screen pool")), `reason expected: ${result.reasons.join("; ")}`);
});

test("flags xBTC-style token via GT score + holder concentration despite clean GoPlus", () => {
  const result = detectScam(
    "xBTC", "xBTC", 808680065542, 0.00000001148,
    "0xc99fc7cfa3faf9de133e25bdf5164bc16bee5377",
    {
      goPlus: { available: true, isHoneypot: false, isBlacklisted: false },
      gt: {
        available: true,
        gtScore: 38.8,
        holderCount: 382237,
        holderDistribution: { top_10: 88.7, "11_30": 4.5, "31_50": 4.2, rest: 2.6 },
      },
    },
  );
  assert.equal(result.level, "scam", `GT score+concentration must detect scam: ${result.reasons.join("; ")}`);
  assert.ok(result.reasons.some((r) => r.includes("gt score") || r.includes("top 10 holders")));
});

test("does not flag XCLAW-style legit token via GT score alone (score 53, high top10 = burn)", () => {
  const result = detectScam(
    "XCLAW", "XClaw", 91866741, 0.001621,
    "0xd8b3bf4b2ec7be2bb2d590c378400990abb2bfce",
    {
      goPlus: { available: true, isHoneypot: false },
      gt: {
        available: true,
        gtScore: 53.1,
        holderCount: 11348,
        holderDistribution: { top_10: 99.4, "11_30": 0.07, "31_50": 0.04, rest: 0.5 },
      },
    },
  );
  assert.equal(result.level, "clean", `XCLAW pattern must stay clean: ${result.reasons.join("; ")}`);
});

test("flags vBTC via GT score 38.8 plus 100% top-10 concentration", () => {
  const result = detectScam(
    "vBTC", "vBTC", 3226, 0.000004822,
    "0x992d55321d3e8f5778b11a3789467c4711fe580c",
    {
      goPlus: { available: true, isHoneypot: false, isBlacklisted: false },
      gt: {
        available: true,
        gtScore: 38.80597014925373,
        holderCount: 296160,
        holderDistribution: { top_10: 100, "11_30": 0, "31_50": 0, rest: 0 },
      },
    },
  );
  assert.equal(result.level, "scam", `GT score+100% concentration must detect scam: ${result.reasons.join("; ")}`);
  assert.ok(result.reasons.some((r) => r.includes("top 10 holders")));
});

test("GT score 0 means unrated — never scam on the score alone (World Chain OnePiece: GT honeypot flag still catches it)", () => {
  // OnePiece: GT score 0, honeypot true, no holder distribution.
  const result = detectScam(
    "OnePiece", "OnePieceCoin", 1, null,
    "0x75c2385621efabcafbe3eb18ddd9fae0cc67a426",
    { gt: { available: true, gtScore: 0, isHoneypot: true, holderCount: 0 } },
  );
  assert.equal(result.level, "scam", `GT honeypot flag must catch OnePiece: ${result.reasons.join("; ")}`);
  assert.ok(result.reasons.some((r) => r.includes("gt: flagged as honeypot")));
});

test("GT score 0 with honeypot false is unrated — no score-based scam signal", () => {
  const result = detectScam(
    "NewToken", "NewToken", 1, 0.5,
    "0x00000000000000000000000000000000000abcde",
    { gt: { available: true, gtScore: 0, isHoneypot: false, holderCount: 42 } },
  );
  assert.notEqual(result.level, "scam", `unrated GT must not be scam: ${result.reasons.join("; ")}`);
  assert.ok(!result.reasons.some((r) => r.includes("gt score")), `no gt score reason expected: ${result.reasons.join("; ")}`);
});

test("flags hard-scam GT score < 35 on its own", () => {
  const result = detectScam(
    "SKYAI", "SKYAI", 82331103, 0.0000005,
    "0x00000000000000000000000000000000000d4055",
    { gt: { available: true, gtScore: 31.0, holderCount: 230257, holderDistribution: { top_10: 0, rest: 100 } } },
  );
  assert.equal(result.level, "scam", `GT score 31 must be scam: ${result.reasons.join("; ")}`);
});

test("does not flag a legit low-price micro-cap with real liquidity and buys", () => {
  const result = detectScam(
    "MICRO",
    "Micro Cap Token",
    1000,
    0.02,
    "0x0000000000000000000000000000000000001234",
    { dexLiquidityUsd: 500, dexVolume24h: 120, dexBuys24h: 8 },
  );
  assert.notEqual(result.level, "scam", `legit micro-cap flagged: ${result.reasons.join("; ")}`);
});

test("flags a vanity factory address (0x…4444) with generic name and no price", () => {
  const result = detectScam(
    "AIX",
    "AIX",
    1,
    null,
    "0x5dc5b8cae2055195b9272be45ff136accdb04444",
  );
  assert.equal(result.level, "scam", `vanity factory must be scam: ${result.reasons.join("; ")}`);
  assert.ok(result.reasons.some((r) => r.toLowerCase().includes("vanity")), `vanity reason expected: ${result.reasons.join("; ")}`);
});

test("flags a vanity factory address (0x…3333) with non-latin name and no price", () => {
  const result = detectScam(
    "小狗币",
    "小狗币",
    1,
    null,
    "0xeb0c2729420696ad4e36b9ce56380e3cd3543333",
  );
  assert.equal(result.level, "scam", `vanity + non-latin must be scam: ${result.reasons.join("; ")}`);
});

test("does not flag a legit token that happens to have a vanity address", () => {
  const result = detectScam(
    "LEGIT",
    "Legitimate Project",
    100,
    1.5,
    "0x1234567890abcdef1234567890abcdef12344444",
    { dexLiquidityUsd: 500_000, dexVolume24h: 100_000, dexBuys24h: 200 },
  );
  assert.notEqual(result.level, "scam", `legit vanity flagged: ${result.reasons.join("; ")}`);
});

test("flags a fake stablecoin only when the name is unbranded AND the price is far from parity", () => {
  // Same shape as the Elysium fake, on a contract that is NOT in the blocklist.
  const fake = detectScam("USDC", "United States Digital Coin", 3, 0.001347795318, "0x00000000000000000000000000000000000f4e01");
  assert.equal(fake.level, "scam");
  assert.ok(fake.reasons.some((r) => r.includes("stablecoin USDC impersonation")));

  // A real stablecoin keeps its brand: an aberrant price alone never removes it.
  assert.notEqual(detectScam("USDC", "USD Coin", 3, 0.001, "0x00000000000000000000000000000000000f4e02").level, "scam");
  assert.notEqual(detectScam("USDC", "USDC", 0.11, 0.0013, "0x00000000000000000000000000000000000f4e03").level, "scam");
  assert.equal(detectScam("USDT", "Tether USD", 10, 0.86, "0x00000000000000000000000000000000000f4e04").level, "clean");
  assert.equal(detectScam("DAI", "Dai Stablecoin", 10, 0.86, "0x00000000000000000000000000000000000f4e05").level, "clean");
  assert.equal(detectScam("EURC", "EURC", 10, 1, "0x00000000000000000000000000000000000f4e06").level, "clean");

  // Unbranded name at parity: a warning, never filtered.
  const atPeg = detectScam("USDT", "Some Dollar", 10, 0.87, "0x00000000000000000000000000000000000f4e07");
  assert.equal(atPeg.isSuspicious, false);
  assert.ok(atPeg.reasons.some((r) => r.includes("unrelated name")));

  // Missing metadata is never evidence: an empty or blank name gives no signal at all.
  for (const name of ["", "   ", "-"]) {
    for (const price of [0.1, 0.0013, null, 0.5, 2, 2.01]) {
      const r = detectScam("USDC", name, 10, price, "0x00000000000000000000000000000000000f4e08");
      assert.equal(r.reasons.some((x) => x.includes("stablecoin")), false, `name "${name}" at ${price}`);
    }
  }
  // Bounds: 0.5 and 2 EUR are still parity; just outside them is off-peg.
  assert.notEqual(detectScam("USDC", "Unrelated Dollar", 10, 0.5, "0x00000000000000000000000000000000000f4e09").level, "scam");
  assert.notEqual(detectScam("USDC", "Unrelated Dollar", 10, 2, "0x00000000000000000000000000000000000f4e0a").level, "scam");
  assert.equal(detectScam("USDC", "Unrelated Dollar", 10, 0.49, "0x00000000000000000000000000000000000f4e0b").level, "scam");
  // No price: never off-peg.
  assert.notEqual(detectScam("USDC", "Unrelated Dollar", 10, null, "0x00000000000000000000000000000000000f4e0c").level, "scam");

  assert.ok(SCAM_RULES_VERSION >= 35);
});

test("a cashtag ticker alone is only a warning, never a removal", () => {
  const r = detectScam("$Montra", "Montrav2", 150000, 0.0000226, "0x00000000000000000000000000000000000ca5a1");
  assert.equal(r.level, "warning");
  assert.ok(r.reasons.some((reason) => reason.startsWith("cashtag ticker")));
});

test("a cashtag ticker with a sub-scam GeckoTerminal score is a scam (Elysium $Montra)", () => {
  const r = detectScam("$Montra", "Montrav2", 150000, 0.0000226, "0x00000000000000000000000000000000000ca5a1", {
    gt: { available: true, gtScore: 39.8 },
  } as never);
  assert.equal(r.level, "scam");
  assert.equal(r.score, 4);
});

test("Elysium $Montra is a confirmed scam whatever its GeckoTerminal score", () => {
  for (const gtScore of [39.8, 44.49, 80]) {
    const r = detectScam("$Montra", "Montrav2", 150000, 0.0000372, "0x594159FAC2AE4439162FE3A82678984B0483FFFC", {
      gt: { available: true, gtScore },
    } as never);
    assert.equal(r.level, "scam", `GT ${gtScore}`);
  }
  assert.equal(detectScam("$Montra", "Montrav2", 150000, 0.0000372, "0x594159fac2ae4439162fe3a82678984b0483fffc").level, "scam", "without market data too");
});

test("a cashtag ticker with a healthy GeckoTerminal score stays a warning", () => {
  const r = detectScam("$GOOD", "Good Project", 1000, 0.5, "0x00000000000000000000000000000000000c0de1", {
    gt: { available: true, gtScore: 72 },
  } as never);
  assert.equal(r.level, "warning");
});

test("an ordinary ticker gets no cashtag signal", () => {
  const r = detectScam("MONTRA", "Montrav2", 150000, 0.0000226, "0x00000000000000000000000000000000000ca5a1");
  assert.equal(r.reasons.some((reason) => reason.startsWith("cashtag ticker")), false);
});

test("a known token written as a cashtag gets no cashtag signal ($WIF)", () => {
  const r = detectScam("$WIF", "dogwifhat", 5000, 2.4, "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm");
  assert.equal(r.reasons.some((reason) => reason.startsWith("cashtag ticker")), false);
});

test("Elysium $HYS is a blocked contract, while the same profile elsewhere stays a warning", () => {
  const blocked = detectScam("$HYS", "Hypesium", 150000, 0.000013635057, "0x79A4EAC490AFAD2B6E0296431AE2F7E30A3571AF");
  assert.equal(blocked.level, "scam");
  // A round cashtag holding is not a scam by itself: a real purchase can land on a round quantity.
  for (const price of [0.000013635057, null]) {
    const other = detectScam("$HYS", "Hypesium", 150000, price, "0x00000000000000000000000000000000000ca5a2");
    assert.notEqual(other.level, "scam", `price ${price}`);
  }
  assert.ok(SCAM_RULES_VERSION >= 38);
});

test("Elysium HOLDERS is a blocked contract, a same-name token elsewhere is not", () => {
  const blocked = detectScam("HOLDERS", "World Record Most Holders", 500, 0.000024807349, "0x257DB14CB416846629284864BAEC61F8D8000000");
  assert.equal(blocked.level, "scam");
  const other = detectScam("HOLDERS", "World Record Most Holders", 500, 0.000024807349, "0x00000000000000000000000000000000000ca5a3");
  assert.notEqual(other.level, "scam", "la regle porte sur le contrat, pas sur le nom");
  assert.ok(SCAM_RULES_VERSION >= 40);
});

// Frontieres du palier « suspicious » (lecture adverse des tests du 12/11) : le site retire de son
// total tout jeton dont le score atteint 2 (isSuspicious). Les signaux GoPlus ont des poids exacts
// (drapeaux a 1, detenteur majoritaire a 2, honeypot a 4) : un jeton neutre recoit un score choisi,
// et chaque seuil est teste des deux cotes.
test("suspicious tier boundaries: 1 point warns and stays in the total, 2 and 3 are suspicious, 4 is a scam", () => {
  const scored = (flags: Partial<GoPlusSignal>) => detectScam("QLM", "Quillam", 10, 1.5, "0x00000000000000000000000000000000000000b1", {
    goPlus: { available: true, isHoneypot: false, isBlacklisted: false, canTakeBackOwnership: false, slippageModifiable: false, ownerPercent: 0, ...flags },
  });
  const zero = scored({});
  assert.deepEqual([zero.score, zero.level, zero.isSuspicious], [0, "clean", false], zero.reasons.join("; "));
  const one = scored({ isBlacklisted: true });
  assert.deepEqual([one.score, one.level, one.isSuspicious], [1, "warning", false], "one point stays in the total");
  const two = scored({ isBlacklisted: true, canTakeBackOwnership: true });
  assert.deepEqual([two.score, two.level, two.isSuspicious], [2, "suspicious", true], "two points leave the total");
  const three = scored({ isBlacklisted: true, canTakeBackOwnership: true, slippageModifiable: true });
  assert.deepEqual([three.score, three.level, three.isSuspicious], [3, "suspicious", true]);
  const four = scored({ isBlacklisted: true, canTakeBackOwnership: true, ownerPercent: 60 });
  assert.deepEqual([four.score, four.level, four.isSuspicious], [4, "scam", true]);
  assert.equal(scored({ ownerPercent: 50 }).score, 0, "half of the supply is not a majority");
  assert.equal(scored({ ownerPercent: 50.1 }).score, 2);
});

test("Elysium OVRA virtual-airdrop token is a blocked contract, a same-name token elsewhere is not", () => {
  const blocked = detectScam("OVRA", "OVRA", 5000000, 0.001, "0xEEDED0DC8FED5635AE3088E5524DDF18D85D5F32");
  const other = detectScam("OVRA", "OVRA", 5000000, 0.001, "0x00000000000000000000000000000000000ca5a3");
  assert.equal(blocked.level, "scam");
  assert.notEqual(other.level, "scam", "la regle porte sur le contrat, pas sur le nom");
  assert.ok(SCAM_RULES_VERSION >= 41);
});

test("a Cosmos token without an official price is judged by its name, like any other", () => {
  assert.ok(SCAM_RULES_VERSION >= 43);
  const ibc = "ibc/" + "A".repeat(64), factory = "factory/osmo1abc/ualloy";
  assert.notEqual(detectScam("CLAIM", "Claim airdrop at free-atom.xyz", 5, null, ibc).level, "clean");
  assert.notEqual(detectScam("CLAIM", "Claim airdrop at free-atom.xyz", 5, null, factory).level, "clean");
  // The engine prices official vouchers only; an ordinary name stays clean, whatever its supply or length.
  assert.equal(detectScam("ATOM", "Cosmos Hub", 5, 4, ibc).level, "clean");
  assert.equal(detectScam("STARS", "Stargaze", 5_000_000, null, ibc).level, "clean");
  assert.equal(detectScam("ALLOY", "Alloyed coin network", 5_000_000, null, factory).level, "clean");
});

test("a well-known ticker does not hide a confirmed honeypot", () => {
  assert.ok(SCAM_RULES_VERSION >= 42);
  const fake = "0x00000000000000000000000000000000000000f1";
  assert.equal(detectScam("USDC", "USD Coin", 100, 1, fake, { goPlus: { available: true, isHoneypot: true } }).level, "scam");
  assert.equal(detectScam("WETH", "Wrapped Ether", 1, 1500, fake, { gt: { available: true, isHoneypot: true } } as never).level, "scam");
  // The other contract flags are common on real stablecoins (USDT is flagged for its blacklist and its fee).
  assert.equal(detectScam("USDT", "Tether USD", 100, 1, "0xdac17f958d2ee523a2206206994597c13d831ec7", { goPlus: { available: true, isHoneypot: false, isBlacklisted: true, slippageModifiable: true } }).level, "clean");
});

test("LayerBank's own lSTONE stays when GoPlus calls it a honeypot, a copy of its ticker does not", () => {
  const honeypot = { goPlus: { available: true, isHoneypot: true } };
  const check = (contract: string) => detectScam("lSTONE", "LayerBank STONE", 1, 1_500, contract, honeypot).level;
  assert.equal(check("0xE5C40a3331d4Fb9A26F5e48b494813d977ec0A8E"), "clean");
  assert.equal(check("0x00000000000000000000000000000000000000aa"), "scam");
});

test("a RealT property token is recognised by its contract, with or without a price", () => {
  const symbol = "REALTOKEN-S-11222-E-7-MILE-RD-DETROIT-MI";
  const name = "RealToken 11222 E 7 Mile Rd Detroit MI";
  const official = "0xD358021Be065bDA24fd1B713b4f9377696b04A3B";
  for (const [balance, price] of [[2, null], [2, 45], [0.0001, 45]] as const) {
    assert.equal(detectScam(symbol, name, balance, price, official).level, "clean");
  }
  assert.equal(detectScam("REG", "RealToken Ecosystem Governance", 3, null, "0x0AA1e96D2a46Ec6beB2923dE1E61Addf5F5f1dce").level, "clean");
});

test("a RealT name on any other contract is judged like any token", () => {
  const other = "0x00000000000000000000000000000000000abcde";
  const honeypot = { goPlus: { available: true, isHoneypot: true } };
  for (const [symbol, name] of [["RTY", "RealToken Yield"], ["REALTOKEN-S-1-TEST-ST", "Test Street"]] as const) {
    assert.equal(detectScam(symbol, name, 10, 5, other, honeypot).level, "scam");
    assert.equal(detectScam(symbol, name, 200_000, 5, other).isSuspicious, true);
    assert.equal(detectScam(symbol, name, 200_000, 5).isSuspicious, true);
  }
});

test("a chain's own currency is never a scam: its symbol comes from our registry", () => {
  for (const [symbol, balance, price] of [["xDAI", 50, 0.9], ["KAIA", 200, 0.1], ["ZRO", 250_000, 1.5], ["PLS", 90_000_000, 0.00002], ["xDAI", 5, null]] as const) {
    assert.equal(detectScam(symbol, symbol, balance, price, "native").level, "clean", symbol);
  }
  // The same symbol on a contract is still judged.
  assert.equal(detectScam("ZRO", "ZRO", 250_000, 1.5, "0x00000000000000000000000000000000000abcde").isSuspicious, true);
});

test("a contract of established identity is not judged on its name or its amount", () => {
  assert.ok(SCAM_RULES_VERSION >= 47);
  const cases = [
    ["mUSD", "MetaMask USD", 300, 0.87, "0xacA92E438df0B2401fF60dA7E4337B687a2435DA"], // Linea: "impersonates Meta"
    ["USDT0", "USDT0", 500_000, 0.87, "0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb"], // Plasma: "inflated value"
    ["AERO", "Aerodrome Finance", 1_000, 0.8, "0x940181a94A35A4569E4529A3CDfB74e38FD98631"], // Base: "generic name"
  ] as const;
  for (const [symbol, name, balance, price, contract] of cases) {
    const check = detectScam(symbol, name, balance, price, contract);
    assert.deepEqual([check.level, check.reasons], ["clean", []], symbol);
    assert.equal(detectScam(symbol, name, balance, price, "0x00000000000000000000000000000000000abcde").isSuspicious, true, `${symbol} on another contract`);
    assert.equal(detectScam(symbol, name, balance, price, contract, { goPlus: { available: true, isHoneypot: true } }).level, "scam", `${symbol}: a confirmed honeypot stays one`);
  }
});

test("an established identity does not hide a dead market", () => {
  const dead = { dexLiquidityUsd: 20, dexVolume24h: 0, dexBuys24h: 0 };
  assert.equal(detectScam("AERO", "Aerodrome Finance", 1_000, 0.8, "0x940181a94A35A4569E4529A3CDfB74e38FD98631", dead).level, "scam");
});

test("an administrator's block wins over an established identity", () => {
  const contract = "0x4186bfc76e2e237523cbc30fd220fe055156b41f"; // no other test uses it
  assert.equal(detectScam("rsETH", "KelpDao Restaked ETH", 1, 3_000, contract).level, "clean");
  addAdminBlocked("rsETH", contract);
  assert.equal(detectScam("rsETH", "KelpDao Restaked ETH", 1, 3_000, contract).level, "scam");
});

test("a word, a domain or a famous ticker in the name says nothing against an established identity", () => {
  const cases: Array<[string, string, string]> = [
    ["RADIO", "RadioShack Token", "0x02bfd11499847003de5f0f5aa081c43854d48815"], // Avalanche: "hack"
    ["CDCBTC", "Crypto.com Wrapped BTC", "0x2e53c5586e12a99d4cae366e9fc5c14fe9c6495d"], // Cronos: "unknown domain"
    ["WIF", "World is Flat", "0x5173b8ea6923c2d40267890d45c46a3480954773"], // Robinhood Chain: not dogwifhat, listed as itself
  ];
  for (const [symbol, name, contract] of cases) {
    assert.deepEqual(detectScam(symbol, name, 300, 1, contract).reasons, [], symbol);
    assert.equal(detectScam(symbol, name, 300, 1, "0x4444444444444444444444444444444444444444").isSuspicious, true, `${symbol} copied`);
  }
});

test("a known ticker alone does not excuse the name", () => {
  assert.equal(detectScam("USDC", "Claim your airdrop", 300, 1, "0x4444444444444444444444444444444444444444").isSuspicious, true);
});
