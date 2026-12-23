import { test } from "node:test";
import assert from "node:assert/strict";
import { liquiditySuffix, withLiquiditySuffix, positionToTokenLike } from "./positions.js";
import { getDeFiPositionMetadata } from "./registry.js";
import { TOKEN_REGISTRY } from "../tokens/registry.js";

test("liquiditySuffix maps internal status to visible Sheet suffix", () => {
  assert.equal(liquiditySuffix("flex"), "[Flex]");
  assert.equal(liquiditySuffix("lock"), "[Lock]");
  assert.equal(liquiditySuffix("unknown"), "[Unknown]");
  assert.equal(liquiditySuffix(undefined), "");
});

test("withLiquiditySuffix does not suffix normal wallet tokens", () => {
  assert.equal(withLiquiditySuffix("WalletConnect Token", { type: "wallet_token" }), "WalletConnect Token");
});

test("withLiquiditySuffix appends suffix for DeFi positions and avoids duplicates", () => {
  assert.equal(withLiquiditySuffix("WCT Stake Weight", { type: "staking_locked", liquidityStatus: "lock" }), "WCT Stake Weight [Lock]");
  assert.equal(withLiquiditySuffix("WCT Stake Weight [Lock]", { type: "staking_locked", liquidityStatus: "lock" }), "WCT Stake Weight [Lock]");
});

test("positionToTokenLike preserves negative debt values", () => {
  const token = positionToTokenLike({
    id: "optimism:compound-v3:weth-borrow",
    chain: "OPTIMISM",
    protocol: "compound-v3",
    type: "lending_debt",
    label: "Comp WETH Borrow",
    name: "Compound V3 cWETHv3 Borrowed",
    contract: "0xe36a30d249f7761327fd973001a32010b521b6fd",
    balance: -0.006,
    decimals: 18,
    priceEur: 1400,
    valueEur: -8.4,
    liquidityStatus: "flex",
    source: "registry+rpc",
    confidence: "high",
  });

  assert.equal(token.symbol, "Comp WETH Borrow");
  assert.equal(token.name, "Compound V3 cWETHv3 Borrowed [Flex]");
  assert.equal(token.balance, -0.006);
  assert.equal(token.valueEur, -8.4);
});

// v0.3.x: Compound V3 cToken discovery — each collateral has its own cToken
// contract (no Comet proxy suffix needed). The cToken address is the unique
// key in Portefeuille Crypto Details SUMPRODUCT lookup.
test("positionToTokenLike preserves cToken contract for lending_collateral (Compound V3 cToken)", () => {
  const CTOKEN_WRSETH = "0x1111111111111111111111111111111111111111";
  const token = positionToTokenLike({
    id: "optimism:compound-v3:wrseth-collateral",
    chain: "OPTIMISM",
    protocol: "compound-v3",
    type: "lending_collateral",
    label: "Comp wrsETH",
    name: "Compound V3 cWETHv3 Collateral",
    contract: CTOKEN_WRSETH,
    balance: 0.5,
    decimals: 18,
    priceEur: 1500,
    valueEur: 750,
    liquidityStatus: "flex",
    source: "discovery",
    confidence: "high",
  });

  assert.equal(token.contract, CTOKEN_WRSETH, "cToken contract preserved as-is");
});

test("positionToTokenLike preserves cToken contract for lending_debt (Compound V3 Comet proxy)", () => {
  const COMET = "0xe36a30d249f7761327fd973001a32010b521b6fd";
  const token = positionToTokenLike({
    id: "optimism:compound-v3:weth-borrow",
    chain: "OPTIMISM",
    protocol: "compound-v3",
    type: "lending_debt",
    label: "Comp WETH Borrow",
    name: "Compound V3 cWETHv3 Borrowed",
    contract: COMET,
    balance: -0.006,
    decimals: 18,
    priceEur: 1400,
    valueEur: -8.4,
    liquidityStatus: "flex",
    source: "discovery",
    confidence: "high",
  });

  assert.equal(token.contract, COMET, "Comet contract preserved as-is for borrow (1 borrow per market)");
});

test("positionToTokenLike preserves contract for wallet_token (no transformation)", () => {
  const token = positionToTokenLike({
    id: "ethereum:wallet:usdc",
    chain: "ETHEREUM",
    type: "wallet_token",
    label: "USDC",
    name: "USD Coin",
    contract: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
    balance: 100,
    decimals: 6,
    priceEur: 0.92,
    valueEur: 92,
    source: "registry",
    confidence: "high",
  });

  assert.equal(token.contract, "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
});

test("positionToTokenLike preserves contract for staking_locked (WCT-style, distinct contract)", () => {
  const token = positionToTokenLike({
    id: "optimism:walletconnect-staking:wct-stake",
    chain: "OPTIMISM",
    protocol: "walletconnect-staking",
    type: "staking_locked",
    label: "WCT Stake",
    name: "WCT Stake",
    contract: "0x521b4c065bbdbe3e20b3727340730936912dfa46",
    balance: 1000,
    decimals: 18,
    priceEur: 0.5,
    valueEur: 500,
    liquidityStatus: "lock",
    source: "registry+rpc",
    confidence: "high",
  });

  assert.equal(token.contract, "0x521b4c065bbdbe3e20b3727340730936912dfa46");
});

test("registry identifies WCT stake and claimable liquidity", () => {
  const stake = getDeFiPositionMetadata("OPTIMISM", "0x521b4c065bbdbe3e20b3727340730936912dfa46", "WCT Stake");
  const claimable = getDeFiPositionMetadata("OPTIMISM", "0xf368f535e329c6d08dff0d4b2da961c4e7f3fcaf", "WCT Claimable");

  assert.equal(stake?.type, "staking_locked");
  assert.equal(stake?.liquidityStatus, "lock");
  assert.equal(claimable?.type, "claimable");
  assert.equal(claimable?.liquidityStatus, "flex");
});

test("registry returns undefined for normal tokens", () => {
  assert.equal(getDeFiPositionMetadata("OPTIMISM", "0xef4461891dfb3ac8572ccf7c794664a8dd927945", "WCT"), undefined);
});

test("registry flags Superlend Etherlink aTokens as lending collateral [Flex]", () => {
  const slUsdc = getDeFiPositionMetadata("ETHERLINK", "0xd03bfdf9b26db1e6764724d914d7c3d18106a9fb", "slUSDC");
  const slmBasis = getDeFiPositionMetadata("ETHERLINK", "0x660adef5993167acdb490df287f4db6cc226ffeb", "slmBASIS");

  assert.ok(slUsdc, "slUSDC should be a known DeFi position");
  assert.equal(slUsdc?.type, "lending_collateral");
  assert.equal(slUsdc?.liquidityStatus, "flex");
  assert.equal(slUsdc?.pricing?.mode, "direct");

  assert.ok(slmBasis, "slmBASIS should be a known DeFi position");
  assert.equal(slmBasis?.type, "lending_collateral");
  assert.equal(slmBasis?.liquidityStatus, "flex");
  assert.equal(slmBasis?.pricing?.mode, "direct");
});

test("registry flags EraLend eUSDC as lending collateral [Flex]", () => {
  const eUsdc = getDeFiPositionMetadata("ZKSYNC_ERA", "0x90973213e2a230227bd7ccafb30391f4a52439ee", "eUSDC");

  assert.ok(eUsdc, "eUSDC should be a known DeFi position");
  assert.equal(eUsdc?.type, "lending_collateral");
  assert.equal(eUsdc?.liquidityStatus, "flex");
  assert.equal(eUsdc?.pricing?.mode, "direct");
});

test("registry flags ZetaEarn stZETA as liquid staking [Flex]", () => {
  const stZeta = getDeFiPositionMetadata("ZETACHAIN", "0x45334a5b0a01ce6c260f2b570ec941c680ea62c0", "STZETA");

  assert.ok(stZeta, "STZETA should be a known DeFi position");
  assert.equal(stZeta?.type, "liquid_staking");
  assert.equal(stZeta?.liquidityStatus, "flex");
  assert.equal(stZeta?.pricing?.mode, "direct");
});

test("ZetaEarn stZETA renders with [Flex] suffix", () => {
  const meta = getDeFiPositionMetadata("ZETACHAIN", "0x45334a5b0a01ce6c260f2b570ec941c680ea62c0", "STZETA");
  const suffixed = withLiquiditySuffix("ZetaEarn Staked ZETA", { type: meta?.type, liquidityStatus: meta?.liquidityStatus });

  assert.equal(suffixed, "ZetaEarn Staked ZETA [Flex]");
});

test("Superlend aTokens keep their direct price under withLiquiditySuffix", () => {
  const meta = getDeFiPositionMetadata("ETHERLINK", "0x660adef5993167acdb490df287f4db6cc226ffeb", "slmBASIS");
  const suffixed = withLiquiditySuffix("Superlend Midas Basis Trading Token", { type: meta?.type, liquidityStatus: meta?.liquidityStatus });

  assert.equal(suffixed, "Superlend Midas Basis Trading Token [Flex]");
  assert.equal(meta?.pricing?.mode, "direct");
});

test("token registry keeps static DeFi metadata while Compound remains dynamic", () => {
  const optimism = TOKEN_REGISTRY.OPTIMISM ?? [];
  const stake = optimism.find((token) => token.symbol === "WCT Stake");
  const borrow = optimism.find((token) => token.symbol === "Comp WETH Borrow");

  assert.equal(stake?.defi?.type, "staking_locked");
  assert.equal(stake?.defi?.liquidityStatus, "lock");
  assert.equal(borrow, undefined);
});

// 2026-12-23 : un sKAITO vaut 1,204 KAITO (convertToAssets), et l'écart grandit. Le copier sur KAITO le sous-évaluait.
test("sKAITO, a vault whose rate grows, is priced on its own and not as one KAITO", () => {
  const meta = getDeFiPositionMetadata("BASE", "0x548d3b444da39686d1a6f1544781d154e7cd1ef7", "sKAITO");
  assert.equal(meta?.pricing?.mode, "direct");
  assert.equal(meta?.liquidityStatus, "flex");
  assert.equal(getDeFiPositionMetadata("BASE", "0x8a337e3f2b63e869b085354ce28dd5902a5db038", "SDAYS")?.pricing?.mode, "mirror_underlying");
});
