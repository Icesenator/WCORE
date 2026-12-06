import test from "node:test";
import assert from "node:assert/strict";
import { config } from "../lib/wagmi";

// The wallet builds its "add network" prompt from the chain definition, so a dead first
// RPC there makes the switch fail (-32603). These two pointed at hosts that no longer resolve.
const DEAD_HOSTS = ["rpc.mezo.org", "rpc.doma.finance"];

test("Mezo and Doma no longer advertise a dead RPC to the wallet", () => {
  for (const id of [31612, 97477]) {
    const chain = config.chains.find((c) => c.id === id);
    assert.ok(chain, `chain ${id} declared`);
    const rpcUrls = chain.rpcUrls as Record<string, { http: readonly string[] }>;
    const urls = Object.values(rpcUrls).flatMap((r) => r.http);
    for (const u of urls) {
      assert.ok(!DEAD_HOSTS.some((h) => u.includes(h)), `${chain.name}: ${u}`);
    }
  }
});

