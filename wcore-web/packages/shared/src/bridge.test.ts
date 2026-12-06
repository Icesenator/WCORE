import { describe, expect, it } from "vitest";
import { buildOutboundLinks, parseBridgeAmount, type BridgeChain } from "./bridge";
import { GASZIP_CHAIN_IDS, GASZIP_VERIFIED_AT, OFFICIAL_BRIDGES } from "./bridge-links";

const c = (o: Partial<BridgeChain>): BridgeChain => ({ key: "X", chainId: 1, name: "X", lifi: false, relaySlug: null, gaszip: false, officialBridge: null, ...o });

describe("bridge", () => {
  it("parses exact decimal amounts only", () => {
    expect(parseBridgeAmount("0.05", 18)).toBe("50000000000000000");
    expect(parseBridgeAmount("12", 6)).toBe("12000000");
    for (const bad of ["0", "0.0", "-1", "1e3", "1,5", "", " ", ".", "1.1234567"]) expect(parseBridgeAmount(bad, 6)).toBeNull();
  });

  it("orders outbound links", () => {
    const off = { url: "https://bridge.example", source: "https://docs.example", verifiedAt: "2026-12-05" };
    const from = c({ chainId: 42161, lifi: true, relaySlug: "arbitrum", gaszip: true });
    const to = c({ chainId: 137, lifi: true, relaySlug: "polygon", gaszip: true, officialBridge: off });
    const links = buildOutboundLinks(from, to);
    expect(links.map((l) => l.kind)).toEqual(["jumper", "relay", "official", "gaszip"]);
    expect(links[0]!.url).toBe("https://jumper.xyz/?fromChain=42161&toChain=137");
    expect(links[1]!.url).toBe("https://relay.link/bridge/polygon?fromChainId=42161");
    expect(links[3]!.label).toBe("Gas.zip (native gas only)");
  });

  it("returns nothing when no way is known", () => {
    expect(buildOutboundLinks(c({ lifi: true }), c({ chainId: 2 }))).toEqual([]);
  });

  it("keeps every official bridge sourced and dated", () => {
    expect(OFFICIAL_BRIDGES[4114]).toBeDefined();
    for (const b of Object.values(OFFICIAL_BRIDGES)) {
      expect(b.url).toMatch(/^https:\/\//);
      expect(b.source).toMatch(/^https:\/\//);
      expect(b.verifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it("carries a dated Gas.zip snapshot", () => {
    expect(GASZIP_CHAIN_IDS.has(8453)).toBe(true);
    expect(GASZIP_VERIFIED_AT).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
