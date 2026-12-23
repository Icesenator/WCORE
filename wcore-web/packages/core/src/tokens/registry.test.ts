import assert from "node:assert/strict";
import test from "node:test";
import { TOKEN_REGISTRY, WRONG_KNOWN_CONTRACTS } from "./registry.js";

// Contracts read on Base and matched with CoinGecko and DefiLlama on 2026-12-23. BRETT used to point to an address
// without any code (its balance could never be read, so every Base reading was incomplete), and DEGEN to BaseSwap's token.
test("Base: BRETT, DEGEN and BSWAP each point to their own contract", () => {
  const at = (symbol: string) => (TOKEN_REGISTRY.BASE ?? []).filter((t) => t.symbol === symbol).map((t) => t.contract.toLowerCase());
  assert.deepEqual({ BRETT: at("BRETT"), DEGEN: at("DEGEN"), BSWAP: at("BSWAP") }, {
    BRETT: ["0x532f27101965dd16442e59d40670faf5ebb142e4"],
    DEGEN: ["0x4ed4e862860bed51a9570b96d89af5e1b0efefed"],
    BSWAP: ["0x78a087d713be963bf307b18f2ff8122ef9a63ae9"],
  });
});

test("an address declared wrong is written in lower case and is no longer a known token", () => {
  for (const [chain, wrong] of Object.entries(WRONG_KNOWN_CONTRACTS)) {
    const known = (TOKEN_REGISTRY[chain] ?? []).map((t) => t.contract.toLowerCase());
    for (const contract of wrong) {
      assert.match(contract, /^0x[0-9a-f]{40}$/);
      assert.ok(!known.includes(contract), `${chain} ${contract}`);
    }
  }
});
