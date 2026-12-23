import { test } from "node:test";
import assert from "node:assert/strict";
import { getChain } from "../chains/index.js";
import { IBC_CHANNELS, findOfficialIbcVoucher } from "./cosmos-ibc-channels.js";

const ATOM_ON_OSMOSIS = "ibc/27394FB092D2ECCD56123C74F36E4C1F926001CEADA9CA97EA622B25F41E5EB2";

test("the vouchers everybody knows are recognised, with the coin they stand for", () => {
  // Denoms published in the asset lists of these chains.
  const known: Array<[string, string, string, string]> = [
    ["OSMOSIS", ATOM_ON_OSMOSIS, "COSMOS_HUB", "ATOM"],
    ["OSMOSIS", "ibc/498A0751C798A0D9A389AA3691123DADA57DAA4FE165D5C75894505B876BA6E4", "NOBLE", "USDC"],
    ["OSMOSIS", "ibc/D189335C6E4A68B513C10AB227BF1C1D38C746766278BA3EEB4FB14124F1D858", "AXELAR", "axlUSDC"],
    ["OSMOSIS", "ibc/0EF15DF2F02480ADE0BB6E85D9EBB5DAEA2836D3860E9F97F9AADE4F57A31AA0", "TERRA_CLASSIC", "LUNC"],
    ["COSMOS_HUB", "ibc/14F9BC3E44B8A9C1BE1FB08980FAB87034C9905EF17CF2F5008FC085218811CC", "OSMOSIS", "OSMO"],
    ["DYDX", "ibc/8E27BA2D5493AF5636760E354E46004562C46AB7EC0CC4C1CA14E9E20E2545B5", "NOBLE", "USDC"],
  ];
  for (const [chain, denom, home, symbol] of known) {
    const coin = findOfficialIbcVoucher(chain, denom)?.coin;
    assert.deepEqual([coin?.chain.key, coin?.symbol], [home, symbol], `${chain} ${denom.slice(0, 12)}`);
  }
});

test("a voucher is official where the channel is, written the way the chain writes it", () => {
  // The Hub is channel-0 on Osmosis and on Kava, so both give ATOM the same denom. Not on Neutron.
  assert.equal(findOfficialIbcVoucher("KAVA", ATOM_ON_OSMOSIS)?.coin.symbol, "ATOM");
  assert.equal(findOfficialIbcVoucher("NEUTRON", ATOM_ON_OSMOSIS), undefined);
  assert.equal(findOfficialIbcVoucher("ETHEREUM", ATOM_ON_OSMOSIS), undefined);
  assert.equal(findOfficialIbcVoucher("OSMOSIS", ATOM_ON_OSMOSIS.toLowerCase()), undefined);
  assert.equal(findOfficialIbcVoucher("OSMOSIS", "uosmo"), undefined);
});

test("each coin has the scale and the price key it has on its home chain", () => {
  const dydx = findOfficialIbcVoucher("OSMOSIS", "ibc/831F0B1BBB1D08A2B75311892876D71565478C532967545476DF4C2D7492E48C");
  assert.equal(dydx?.decimals, 18);
  assert.equal(dydx?.coin.key, "native@dydx");
  const atom = findOfficialIbcVoucher("OSMOSIS", ATOM_ON_OSMOSIS);
  assert.equal(atom?.decimals, 6);
  assert.equal(atom?.coin.key, "native@cosmos_hub");
});

test("every channel leads to another Cosmos chain, which has one back", () => {
  // Two chains we do not read, and one that has stopped.
  const noWayBack = new Set(["AXELAR", "TERRA_CLASSIC", "STRIDE"]);
  for (const [chain, channels] of Object.entries(IBC_CHANNELS)) {
    assert.equal(getChain(chain)?.vm, "COSMOS", chain);
    const homes = Object.values(channels);
    assert.equal(new Set(homes).size, homes.length, `${chain}: one official channel per home chain`);
    assert.ok(!homes.includes(chain), `${chain}: a chain is not its own home`);
    for (const home of homes) {
      if (noWayBack.has(home)) continue;
      assert.ok(Object.values(IBC_CHANNELS[home] ?? {}).includes(chain), `${home} has no channel back to ${chain}`);
    }
  }
});
