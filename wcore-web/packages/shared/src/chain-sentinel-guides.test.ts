import { describe, it, expect } from "vitest";
import { VERIFIED_LIFECYCLE_REGISTRY } from "./chain-sentinel";
import { RECOVERY_GUIDES, recoveryGuideFor, recoveryGuideProblems, type RecoveryGuide } from "./chain-sentinel-guides";

describe("guides de recuperation", () => {
  it("chaque guide est bien forme : sources presentes, liens officiels, textes FR et EN", () => {
    for (const [key, g] of Object.entries(RECOVERY_GUIDES)) expect(recoveryGuideProblems(g), key).toEqual([]);
  });

  it("chaque guide vise une fiche du registre embarque et s'y applique (meme etat de recuperation)", () => {
    for (const key of Object.keys(RECOVERY_GUIDES)) {
      const rec = VERIFIED_LIFECYCLE_REGISTRY.find((r) => r.chainKey === key);
      expect(rec, key).toBeDefined();
      expect(recoveryGuideFor(rec!), key).toBe(RECOVERY_GUIDES[key]);
    }
  });

  it("couvre les fiches demandees", () => {
    for (const key of ["abstract", "neon", "cronos_zkevm", "lisk", "blast", "gravity", "bob", "stride", "zilliqa_evm"]) expect(RECOVERY_GUIDES[key], key).toBeDefined();
  });

  it("Gravity Alpha : le guide mene au portail officiel et dit ce qu'il ne couvre pas", () => {
    const g = RECOVERY_GUIDES.gravity!;
    expect(g.links.map((l) => g.sources[l.sourceId]!.url)).toContain("https://app.galxe.com/sunset");
    expect(g.eligibility!.some((i) => /USDT, USDC/.test(i.fr) && /not covered/.test(i.en))).toBe(true);
  });

  it("Zilliqa : le guide dit que rien n'est encore ouvert et ce que la liste ne reprend pas", () => {
    const g = RECOVERY_GUIDES.zilliqa_evm!;
    expect(g.opensAt).toMatchObject({ at: "2027-01-04T00:00:00Z", approximate: true });
    expect(g.links.map((l) => g.sources[l.sourceId]!.url)).toEqual(["https://www.zilliqa.com/migration.html"]);
    expect(g.steps[0]!.fr).toMatch(/pas ouvert/);
    expect(g.eligibility!.some((i) => /Safe, PlunderSwap, WZIL/.test(i.fr) && /case by case/.test(i.en))).toBe(true);
  });

  it("Constellation, Acala et Karura : le guide mene a l'outil officiel et dit ce qui ne sort pas", () => {
    const urls = (key: string) => { const g = RECOVERY_GUIDES[key]!; return g.links.map((l) => g.sources[l.sourceId]!.url); };
    expect(urls("constellation")).toContain("https://bridge.constellationnetwork.io/");
    expect(RECOVERY_GUIDES.constellation!.opensAt).toMatchObject({ at: "2027-01-17T00:00:00Z" });
    for (const [key, coin] of [["acala", "ACA"], ["karura", "KAR"]] as const) {
      expect(urls(key)).toContain("https://wiki.acala.network/withdrawal-guide");
      expect(RECOVERY_GUIDES[key]!.eligibility!.some((i) => i.fr.includes(`${coin} ne peut pas être retiré`) && i.en.includes(`${coin} cannot be withdrawn`))).toBe(true);
    }
  });

  it("Scroll et Boba : le guide mene a l'outil officiel et previent de ce qui ne sort pas ou prend du temps", () => {
    const scroll = RECOVERY_GUIDES.scroll!;
    expect(scroll.links.map((l) => scroll.sources[l.sourceId]!.url)).toEqual(["https://positions.scroll.io/", "https://portal.scroll.io/bridge"]);
    expect(scroll.eligibility!.some((i) => /ETH, USDC, USDT, SCR et USX/.test(i.fr) && /ETH, USDC, USDT, SCR and USX/.test(i.en))).toBe(true);
    const boba = RECOVERY_GUIDES.boba!;
    expect(boba.links[0] && boba.sources[boba.links[0].sourceId]!.url).toBe("https://hub.boba.network/bridge");
    expect(boba.feesAndRisks!.some((i) => /7 jours/.test(i.fr) && /7-day/.test(i.en))).toBe(true);
  });
  it("une fiche dont l'etat de recuperation a change ne recoit pas le guide perime", () => {
    const lisk = VERIFIED_LIFECYCLE_REGISTRY.find((r) => r.chainKey === "lisk")!;
    expect(recoveryGuideFor({ ...lisk, recoveryAfterShutdown: "AVAILABLE" })).toBeNull();
    expect(recoveryGuideFor({ chainKey: "inconnue", recoveryAfterShutdown: "UNKNOWN" })).toBeNull();
    expect(recoveryGuideFor({ chainKey: "constructor", recoveryAfterShutdown: "UNKNOWN" })).toBeNull();
  });

  it("detecte une affirmation sans source, une source inconnue et un lien non officiel", () => {
    const bad: RecoveryGuide = {
      appliesWhen: "UNKNOWN", verifiedAt: "2026-11-25T00:00:00Z",
      links: [{ sourceId: "relay", labelFr: "Relais", labelEn: "Relay" }],
      steps: [{ fr: "Etape", en: "Step", sourceIds: [] }, { fr: "Autre", en: "Other", sourceIds: ["absente"] }],
      sources: { relay: { url: "https://example.org/", publisher: "Relais", official: false, retrievedAt: "2026-11-25T00:00:00Z" } },
    };
    const p = recoveryGuideProblems(bad);
    expect(p).toContain("unsourced: Etape");
    expect(p).toContain("unknown source absente");
    expect(p).toContain("unofficial link relay");
  });

  it("formule au conditionnel ou cite la source : aucune promesse de remboursement", () => {
    const text = JSON.stringify(RECOVERY_GUIDES).toLowerCase();
    for (const banned of ["garanti ", "guaranteed", "vous serez rembours", "will be refunded"]) expect(text.includes(banned), banned).toBe(false);
  });
});
