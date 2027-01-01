import { describe, it, expect } from "vitest";
import * as sentinel from "./chain-sentinel";
import {
  VERIFIED_LIFECYCLE_REGISTRY, classifyExposure, aggregateExposure, bindingDeadline, evaluateChain,
  diffAlerts, pendingNotifications, monitorHealthAlert, toPublicAlert, officialSourceCoverage, exposuresFromScans,
  type ChainLifecycleRecord, type ExposureInput,
} from "./chain-sentinel";
import { recoveryGuideFor } from "./chain-sentinel-guides";

const H = 3600000, D = 24 * H;
const NOW = Date.parse("2026-11-07T12:00:00Z");
const official = (id: string) => ({ [id]: { url: `https://official.example/${id}`, publisher: "Official", official: true, retrievedAt: "2026-11-07T00:00:00Z" } });
const unofficial = (id: string) => ({ [id]: { url: `https://news.example/${id}`, publisher: "Aggregator", official: false, retrievedAt: "2026-11-07T00:00:00Z" } });
const native = (over: Partial<ExposureInput> = {}): ExposureInput => ({ chainKey: "x", kind: "NATIVE", asset: "NAT", covered: true, balance: 5, balanceObservedAt: NOW - H, ...over });
// Fixtures SYNTHETIQUES (dates fictives) : elles testent la logique, pas des faits reels.
function rec(over: Partial<ChainLifecycleRecord>): ChainLifecycleRecord {
  return { chainKey: "x", chainId: 1, name: "X", status: "WINDING_DOWN", deadlines: [], sources: official("s1"), recoveryAfterShutdown: "UNKNOWN", lastVerifiedAt: "2026-11-07T00:00:00Z", ...over };
}
const gravity = VERIFIED_LIFECYCLE_REGISTRY.find((r) => r.chainId === 1625)!;

describe("exposition", () => {
  it("prix manquant sans incidence ; cache ancien avec solde 0 = UNKNOWN, jamais SAFE", () => {
    expect(classifyExposure(native({ balance: 0, balanceObservedAt: NOW - 10 * H }), NOW)).toBe("UNKNOWN");
    expect(classifyExposure(native({ balance: 0, balanceObservedAt: NOW - H }), NOW)).toBe("ZERO_ATTESTED");
    expect(classifyExposure(native({ balance: null }), NOW)).toBe("UNKNOWN");
    expect(classifyExposure(native({ balanceObservedAt: null }), NOW)).toBe("UNKNOWN");
    expect(classifyExposure(native({ covered: false }), NOW)).toBe("NOT_COVERED");
    expect(classifyExposure(native({ balance: 3, balanceObservedAt: NOW - 30 * D }), NOW)).toBe("POSITIVE");
  });
  it("agregat : non couvert ou inconnu n est jamais sur", () => {
    expect(aggregateExposure(["ZERO_ATTESTED", "NOT_COVERED"])).toBe("UNKNOWN");
    expect(aggregateExposure(["ZERO_ATTESTED", "ZERO_ATTESTED"])).toBe("ZERO_ATTESTED");
    expect(aggregateExposure(["UNKNOWN", "POSITIVE"])).toBe("POSITIVE");
    expect(aggregateExposure([])).toBe("NOT_COVERED");
  });
});

describe("Gravity Alpha (registre verifie)", () => {
  it("fermeture passee avec G natif positif => P0 RECOVERY_WINDOW_OPEN, sources officielles, 1625 distinct de 127001", () => {
    const a = evaluateChain(gravity, [native({ chainKey: "gravity", asset: "G", balanceObservedAt: Date.parse("2026-11-01T08:44:09Z") })], NOW)!;
    expect(a.code).toBe("RECOVERY_WINDOW_OPEN");
    expect(a.severity).toBe("P0");
    expect(a.chainId).toBe(1625);
    expect(gravity.successorChainId).toBe(127001);
    expect(a.officialSourceUrls.every((u) => u.startsWith("https://help.galxe.com/"))).toBe(true);
    expect(a.countdownMs! < 0).toBe(true);
  });
  it("echeance Stargate (non-G) non contraignante pour une position G seule", () => {
    const bd = bindingDeadline(gravity, [native({ asset: "G" })], Date.parse("2026-10-20T00:00:00Z"))!;
    expect(bd.kind).toBe("BRIDGE_WITHDRAW_LAST");
    const bdUsdc = bindingDeadline(gravity, [native({ asset: "USDC", kind: "ERC20" })], Date.parse("2026-10-20T00:00:00Z"))!;
    expect(bdUsdc.kind).toBe("NON_NATIVE_BRIDGE_LAST");
  });
  // Aide Galxe relue le 23/12/2026 : portail de reclamation ouvert, sans date limite publiee.
  it("reclamation ouverte par le portail officiel, dans les deux langues, sans date limite inventee", () => {
    expect(gravity.recoveryAfterShutdown).toBe("AVAILABLE");
    for (const note of [gravity.recoveryNote, gravity.recoveryNoteEn]) expect(note).toMatch(/app\.galxe\.com\/sunset.*Ethereum/);
    expect(gravity.deadlines.some((d) => d.kind === "CLAIM_END")).toBe(false);
  });
  it("recuperation non etablie : fonds bloques, jamais RECOVERY_WINDOW_OPEN", () => {
    const a = evaluateChain({ ...gravity, recoveryAfterShutdown: "UNKNOWN" }, [native({ chainKey: "gravity", asset: "G", balanceObservedAt: NOW - H })], NOW)!;
    expect(a.code).toBe("FUNDS_STRANDED_AFTER_SHUTDOWN");
    expect(a.severity).toBe("P0");
  });
});

describe("registre verifie (sources officielles lues le 2026-11-07)", () => {
  const get = (k: string) => VERIFIED_LIFECYCLE_REGISTRY.find((r) => r.chainKey === k)!;
  const pos = (asset: string) => [native({ asset, balanceObservedAt: NOW - H })];
  it("Abstract : mode limite sans date d'arret => P1 action requise, sans compte a rebours, sources officielles", () => {
    const a = evaluateChain(get("abstract"), pos("ETH"), Date.parse("2026-12-20T14:00:00Z"))!;
    expect(a.code).toBe("ACTION_REQUIRED_BEFORE_DEADLINE");
    expect(a.severity).toBe("P1");
    expect(a.actionByMs).toBeNull();
    expect(a.countdownMs).toBeNull();
    expect(a.officialSourceUrls).toContain("https://migrate.abs.xyz/");
    expect(evaluateChain(get("abstract"), [native({ asset: "ETH", balance: 0, balanceObservedAt: NOW - H })], NOW)!.code).toBe("RETIRED_NO_EXPOSURE");
  });
  it("Abstract sans position connue (page publique) : P1 action requise, identifiant stable, remplace l'alerte d'arret passe", () => {
    const t = Date.parse("2026-12-20T14:00:00Z");
    const a = evaluateChain(get("abstract"), [], t)!;
    expect(a.code).toBe("ACTION_REQUIRED_BEFORE_DEADLINE");
    expect(a.severity).toBe("P1");
    expect(a.officialSourceUrls).toContain("https://x.com/AbstractChain/status/2132610390798590071");
    expect(evaluateChain(get("abstract"), [], t + 3 * 24 * H)!.id).toBe(a.id);
    const old = { ...a, id: "abstract|EXPOSURE_UNKNOWN_AFTER_SHUTDOWN|old", code: "EXPOSURE_UNKNOWN_AFTER_SHUTDOWN" as const };
    const d = diffAlerts([old], [a]);
    expect(d.added.map((x) => x.id)).toEqual([a.id]);
    expect(d.resolved).toEqual([old.id]);
  });
  it("IOTA EVM : retrait seul jusqu'au 31/01/2027 (jour approximatif), source officielle", () => {
    const r = get("iota_evm");
    expect(r.chainId).toBe(8822);
    const a = evaluateChain(r, pos("IOTA"), Date.parse("2026-12-20T17:00:00Z"))!;
    expect(a.code).toBe("ACTION_REQUIRED_BEFORE_DEADLINE");
    expect(a.severity).toBe("P2");
    expect(a.actionByMs).toBe(Date.parse("2027-01-31T00:00:00Z"));
    expect(a.deadlineApproximate).toBe(true);
    expect(a.officialSourceUrls).toEqual(["https://blog.iota.org/iota-evm-sunset/"]);
  });
  it("Harmony : reseau arrete sans date officielle, envoi du ONE partiel => P0 sans echeance ni recuperation promise", () => {
    const r = get("harmony");
    expect(r.chainId).toBe(1666600000);
    expect(r.deadlines).toEqual([]);
    const a = evaluateChain(r, pos("ONE"), Date.parse("2026-12-22T17:30:00Z"))!;
    expect(a.code).toBe("FUNDS_STRANDED_AFTER_SHUTDOWN");
    expect(a.severity).toBe("P0");
    expect(a.actionByMs).toBeNull();
    expect(a.officialSourceUrls).toEqual(["https://github.com/harmony-one/erc20"]);
  });
  it("Stride : chaine Cosmos (identifiant en texte) arretee ; une position restee dessus n'est jamais annoncee recuperable", () => {
    const r = get("stride");
    expect(r.chainId).toBe("stride-1");
    expect(r.status).toBe("RETIRED");
    const now = Date.parse("2026-12-23T04:30:00Z");
    const a = evaluateChain(r, pos("STRD"), now)!;
    expect(a.chainId).toBe("stride-1");
    // L'echange a taux fixe vise les stTokens deja sur Osmosis, pas une position lue sur Stride.
    expect(a.code).toBe("FUNDS_STRANDED_AFTER_SHUTDOWN");
    expect(evaluateChain(r, [], now)!.code).toBe("EXPOSURE_UNKNOWN_AFTER_SHUTDOWN");
    expect(a.severity).toBe("P0");
    expect(a.deadlineKind).toBe("NETWORK_SHUTDOWN");
    expect(a.actionByMs).toBe(Date.parse("2026-11-20T00:00:00Z"));
    expect(a.deadlineApproximate).toBe(true);
    expect(a.officialSourceUrls).toEqual(["https://app.stride.zone/"]);
    // Ce qui n'a pas ete envoye sur Osmosis avant l'arret n'est pas recuperable : la note le dit dans les deux langues.
    expect(r.recoveryNote).toContain("pas récupérable");
    expect(r.recoveryNoteEn).toContain("not recoverable");
  });
  it("BOB : arret annonce au 20/03/2027 sans heure ; apres l'arret, reclamation annoncee mais pas encore ouverte", () => {
    const r = get("bob");
    expect(r.chainId).toBe(60808);
    const at = (iso: string) => evaluateChain(r, pos("ETH"), Date.parse(iso))!;
    const a = at("2026-12-23T04:30:00Z");
    expect(a.code).toBe("ACTION_REQUIRED_BEFORE_DEADLINE");
    expect(a.severity).toBe("P2");
    expect(a.deadlineKind).toBe("WITHDRAW_LAST");
    expect(a.actionByMs).toBe(Date.parse("2027-03-20T00:00:00Z"));
    expect(a.deadlineApproximate).toBe(true);
    expect(a.officialSourceUrls).toEqual(["https://www.gobob.xyz/en/blog/asset-migration-guide"]);
    expect(at("2027-02-25T00:00:00Z").severity).toBe("P1");
    expect(at("2027-03-15T00:00:00Z").severity).toBe("P0");
    expect(at("2027-03-21T00:00:00Z").code).toBe("RECOVERY_PLANNED");
  });
  it("Eclipse : dernier retrait d'ETH le 15/02/2027, arret le 31/03 ; rien ne se recupere ensuite", () => {
    const r = get("eclipse");
    expect(r.chainId).toBe("EAQLJCV2mh23BsK2P9oYpV5CHVLDNHTx"); // reseau SVM, sans numero EVM : reference CAIP-2
    expect(r.status).toBe("WINDING_DOWN");
    expect(r.deadlines.map((d) => [d.kind, d.at])).toEqual([
      ["BRIDGE_WITHDRAW_LAST", "2027-02-15T12:00:00Z"], ["CLAIM_END", "2027-02-28T12:00:00Z"], ["NETWORK_SHUTDOWN", "2027-03-31T12:00:00Z"],
    ]);
    const at = (iso: string, asset = "ETH") => evaluateChain(r, pos(asset), Date.parse(iso))!;
    const a = at("2026-12-23T08:00:00Z");
    expect([a.code, a.severity, a.deadlineKind, a.deadlineApproximate]).toEqual(["ACTION_REQUIRED_BEFORE_DEADLINE", "P2", "BRIDGE_WITHDRAW_LAST", false]);
    expect(a.actionByMs).toBe(Date.parse("2027-02-15T12:00:00Z"));
    expect(a.officialSourceUrls).toEqual(["https://docs.eclipse.xyz/eclipse-mainnet-winddown-notice"]);
    const next = (iso: string, asset = "ETH") => { const x = at(iso, asset); return [x.code, x.severity, x.deadlineKind, x.actionByMs === null ? null : new Date(x.actionByMs).toISOString().slice(0, 10)]; };
    const ACT = "ACTION_REQUIRED_BEFORE_DEADLINE", LOST = "FUNDS_STRANDED_AFTER_SHUTDOWN";
    expect(next("2027-01-20T00:00:00Z")).toEqual([ACT, "P1", "BRIDGE_WITHDRAW_LAST", "2027-02-15"]);
    expect(next("2027-02-15T11:59:59Z")).toEqual([ACT, "P0", "BRIDGE_WITHDRAW_LAST", "2027-02-15"]);
    // Bridge officiel ferme aux nouveaux retraits : les retraits en attente se reclament encore, et d'autres routes existent jusqu'a
    // l'arret. Jamais « fonds bloques » avant celui-ci.
    expect(next("2027-02-15T12:00:00Z")).toEqual([ACT, "P1", "CLAIM_END", "2027-02-28"]);
    expect(next("2027-02-28T11:59:59Z")).toEqual([ACT, "P0", "CLAIM_END", "2027-02-28"]);
    expect(next("2027-02-28T12:00:00Z")).toEqual([ACT, "P2", "NETWORK_SHUTDOWN", "2027-03-31"]);
    expect(next("2027-03-31T11:59:59Z")).toEqual([ACT, "P0", "NETWORK_SHUTDOWN", "2027-03-31"]);
    expect(next("2027-03-31T12:00:00Z")).toEqual([LOST, "P0", "NETWORK_SHUTDOWN", "2027-03-31"]);
    // Un autre jeton ne passe pas par ce bridge : seul l'arret du reseau compte pour lui.
    expect(next("2026-12-23T08:00:00Z", "USDC")).toEqual([ACT, "P2", "NETWORK_SHUTDOWN", "2027-03-31"]);
    expect(next("2027-02-20T00:00:00Z", "USDC")).toEqual([ACT, "P2", "NETWORK_SHUTDOWN", "2027-03-31"]);
    expect(next("2027-03-31T12:00:00Z", "USDC")).toEqual([LOST, "P0", "NETWORK_SHUTDOWN", "2027-03-31"]);
    const g = recoveryGuideFor(r)!;
    expect(g.links.map((l) => g.sources[l.sourceId]!.url)).toContain("https://docs.eclipse.xyz/eclipse-mainnet-winddown-notice");
  });
  const nextStep = (k: string, iso: string, asset: string, kind: ExposureInput["kind"] = "NATIVE") => {
    const x = evaluateChain(get(k), [native({ asset, kind, balanceObservedAt: NOW - H })], Date.parse(iso))!;
    return [x.code, x.severity, x.deadlineKind, x.actionByMs === null ? null : new Date(x.actionByMs).toISOString().slice(0, 10), x.deadlineApproximate];
  };
  const [ACT, LOST, PLANNED] = ["ACTION_REQUIRED_BEFORE_DEADLINE", "FUNDS_STRANDED_AFTER_SHUTDOWN", "RECOVERY_PLANNED"];
  it("Constellation : arret le 17/01/2027 a 00:00 UTC, puis reclamation annoncee sur Base jusqu'au 17/01/2028", () => {
    const r = get("constellation");
    expect([r.chainId, r.status, r.recoveryAfterShutdown]).toEqual(["main2", "WINDING_DOWN", "PLANNED"]);
    expect(r.deadlines.map((d) => [d.kind, d.at, d.approximate === true])).toEqual([
      ["NETWORK_SHUTDOWN", "2027-01-17T00:00:00Z", false], ["CLAIM_END", "2028-01-17T00:00:00Z", true],
    ]);
    expect(nextStep("constellation", "2026-12-23T09:00:00Z", "DAG")).toEqual([ACT, "P1", "NETWORK_SHUTDOWN", "2027-01-17", false]);
    expect(nextStep("constellation", "2027-01-16T23:59:59Z", "DAG")).toEqual([ACT, "P0", "NETWORK_SHUTDOWN", "2027-01-17", false]);
    // Le portail doit ouvrir a l'arret : annonce, donc jamais « fonds bloques », ni « ouvert » avant relecture.
    expect(nextStep("constellation", "2027-01-17T00:00:00Z", "DAG")[0]).toBe(PLANNED);
    expect(nextStep("constellation", "2028-01-16T23:59:59Z", "DAG")[0]).toBe(PLANNED);
    // Reclamations closes : plus rien n'est annonce, meme si la fiche n'a pas ete relue.
    expect(nextStep("constellation", "2028-01-17T12:00:00Z", "DAG")[0]).toBe(PLANNED); // jour annonce sans heure
    expect(nextStep("constellation", "2028-01-18T00:00:00Z", "DAG").slice(0, 2)).toEqual([LOST, "P0"]);
  });
  it("reclamation close : ni ouverte ni annoncee, quel que soit l'etat inscrit dans la fiche", () => {
    const deadlines = [{ kind: "NETWORK_SHUTDOWN" as const, at: "2026-10-01T00:00:00Z", sourceIds: ["s1"] }, { kind: "CLAIM_END" as const, at: "2026-11-07T12:00:00Z", sourceIds: ["s1"] }];
    for (const [recoveryAfterShutdown, before] of [["AVAILABLE", "RECOVERY_WINDOW_OPEN"], ["PLANNED", PLANNED]] as const) {
      const r = rec({ deadlines, recoveryAfterShutdown });
      expect(evaluateChain(r, [native()], NOW - 1000)!.code).toBe(before);
      expect(evaluateChain(r, [native()], NOW)!.code).toBe(LOST);
      expect(evaluateChain(r, [], NOW)!.code).toBe("EXPOSURE_UNKNOWN_AFTER_SHUTDOWN");
    }
  });
  it("Acala et Karura : arret le 10/02/2027 ; le deblocage du LDOT et du LKSM finit bien avant", () => {
    for (const [key, chainId, liquid, unstake] of [["acala", 787, "LDOT", "2027-01-12"], ["karura", 686, "LKSM", "2027-02-02"]] as const) {
      const r = get(key);
      // Un retour « au mieux » vers Asset Hub, sans demande a faire et sans garantie, n'est pas une reclamation annoncee.
      expect([r.chainId, r.status, r.recoveryAfterShutdown]).toEqual([chainId, "WINDING_DOWN", "UNKNOWN"]);
      expect(r.deadlines.map((d) => [d.kind, d.at, d.approximate, d.assets])).toEqual([
        ["UNSTAKE_LAST", `${unstake}T00:00:00Z`, true, [liquid]], ["NETWORK_SHUTDOWN", "2027-02-10T00:00:00Z", true, undefined],
      ]);
      // Le jeton est lui-meme un staking : le detenir suffit. Sans adresse lue (alerte publique), la premiere date compte aussi.
      for (const kind of ["NATIVE", "ERC20", "STAKING"] as const) expect(nextStep(key, "2026-12-23T09:00:00Z", liquid, kind).slice(2)).toEqual(["UNSTAKE_LAST", unstake, true]);
      expect(evaluateChain(r, [], Date.parse("2026-12-23T09:00:00Z"))!.deadlineKind).toBe("UNSTAKE_LAST");
      expect(nextStep(key, "2026-12-23T09:00:00Z", "USDC")).toEqual([ACT, "P2", "NETWORK_SHUTDOWN", "2027-02-10", true]);
      expect(nextStep(key, "2027-02-09T23:59:59Z", "USDC")).toEqual([ACT, "P0", "NETWORK_SHUTDOWN", "2027-02-10", true]);
      expect(nextStep(key, "2027-02-10T23:59:59Z", "USDC")[0]).toBe(ACT);
      expect(nextStep(key, "2027-02-11T00:00:00Z", "USDC")).toEqual([LOST, "P0", "NETWORK_SHUTDOWN", "2027-02-10", true]);
      // Deblocage ferme : l'arret du reseau prend le relais, rien n'est dit bloque avant lui.
      expect(nextStep(key, `${unstake}T00:00:00Z`, liquid, "ERC20").slice(0, 4)).toEqual([ACT, "P1", "NETWORK_SHUTDOWN", "2027-02-10"]);
    }
  });
  it("sortie fermee : fonds bloques, sauf si la source cite d'autres routes encore ouvertes", () => {
    const base = get("eclipse");
    const after = Date.parse("2027-02-15T12:00:00Z");
    const only = { ...base, deadlines: base.deadlines.map((d) => (d.kind === "BRIDGE_WITHDRAW_LAST" ? { ...d, otherExits: undefined } : d)) };
    expect(evaluateChain(only, pos("ETH"), after)!.code).toBe("FUNDS_STRANDED_AFTER_SHUTDOWN");
    expect(evaluateChain(base, pos("ETH"), after)!.code).toBe("ACTION_REQUIRED_BEFORE_DEADLINE");
  });
  it("Fantom : arret du 30/06/2026 reporte sans nouvelle date => P1 action requise, sans echeance inventee", () => {
    const r = get("fantom");
    expect(r.chainId).toBe(250);
    expect(r.deadlines).toEqual([]);
    const a = evaluateChain(r, pos("FTM"), Date.parse("2026-12-23T04:30:00Z"))!;
    expect(a.code).toBe("ACTION_REQUIRED_BEFORE_DEADLINE");
    expect(a.severity).toBe("P1");
    expect(a.actionByMs).toBeNull();
    expect(a.officialSourceUrls).toEqual(["https://www.soniclabs.com/blog/s-supply-statement/", "https://www.soniclabs.com/blog/the-first-1/", "https://www.soniclabs.com/blog/sonics-successful-network-migration-what-this-means-for-fantom-opera/"]);
  });
  it("fermeture sans date : seule une fiche WINDING_DOWN sans echeance garde la sortie ouverte (RETIRED sans echeance = fonds bloques)", () => {
    const base = VERIFIED_LIFECYCLE_REGISTRY.find((r) => r.chainKey === "abstract")!;
    expect(evaluateChain({ ...base, status: "RETIRED" }, pos("ETH"), NOW)!.code).toBe("FUNDS_STRANDED_AFTER_SHUTDOWN");
  });
  it("Cronos zkEVM : retraits jusqu au 03/06/2027 03:00 UTC, aucune recuperation", () => {
    const r = get("cronos_zkevm");
    expect(r.recoveryAfterShutdown).toBe("NOT_AVAILABLE");
    expect(evaluateChain(r, pos("ETH"), NOW)!.actionByMs).toBe(Date.parse("2027-06-03T03:00:00Z"));
  });
  it("Lisk : reseau retire, reclamation manuelle PREVUE => P0 RECOVERY_PLANNED (pas RECOVERY_WINDOW_OPEN)", () => {
    const a = evaluateChain(get("lisk"), pos("ETH"), NOW)!;
    expect(a.code).toBe("RECOVERY_PLANNED");
    expect(a.severity).toBe("P0");
  });
  it("Blast : recuperation ouverte, echeance utile = fin de reclamation 04/11/2027", () => {
    const a = evaluateChain(get("blast"), pos("ETH"), NOW)!;
    expect(a.code).toBe("RECOVERY_WINDOW_OPEN");
    expect(a.deadlineKind).toBe("CLAIM_END");
    expect(a.actionByMs).toBe(Date.parse("2027-11-04T00:00:00Z"));
    expect(a.officialSourceUrls).toEqual(["https://x.com/blast/status/2117993462356197406"]);
  });
  it("Sophon : dates confirmees par le X officiel (19/10, 02/11) => retrait avant le 25/11, P1 a J-17,5", () => {
    const a = evaluateChain(get("sophon"), pos("SOPH"), NOW)!;
    expect(a.code).toBe("ACTION_REQUIRED_BEFORE_DEADLINE");
    expect(a.deadlineKind).toBe("WITHDRAW_LAST");
    expect(a.actionByMs).toBe(Date.parse("2026-11-25T00:00:00Z"));
    expect(a.severity).toBe("P1");
    expect(a.officialSourceUrls).toContain("https://x.com/Sophon/status/2112253258030882831");
  });
  it("Sophon : a J-5 du 25/11 avec un solde positif => P0", () => {
    const at = Date.parse("2026-11-20T00:00:00Z");
    const a = evaluateChain(get("sophon"), [native({ asset: "SOPH", balanceObservedAt: at - H })], at)!;
    expect(a.severity).toBe("P0");
  });
  it("couverture : 5 des 6 chaines ont une echeance de source officielle (Abstract n'a plus de date d'arret annoncee, 20/12)", () => {
    expect(officialSourceCoverage(["sophon", "abstract", "cronos_zkevm", "lisk", "blast", "gravity"]).withOfficialSource).toBe(5);
  });
  it("ZetaChain : arret vers le 09/12/2026, reclamation ouverte apres l'arret", () => {
    const r = get("zetachain");
    expect(r.chainId).toBe(7000);
    // Portails relus le 11/12 : la reclamation est ouverte.
    expect(r.status).toBe("RETIRED");
    expect(r.recoveryAfterShutdown).toBe("AVAILABLE");
    // Blog relu le 18/11 : seul l'arret (instantane a la meme hauteur) est une echeance, jour approximatif sans heure.
    expect(r.deadlines.map((d) => d.kind)).toEqual(["NETWORK_SHUTDOWN"]);
    expect(r.deadlines.every((d) => d.approximate === true)).toBe(true);
    const a = evaluateChain(r, pos("ZETA"), NOW)!;
    expect(a.code).toBe("ACTION_REQUIRED_BEFORE_DEADLINE");
    expect(a.deadlineKind).toBe("NETWORK_SHUTDOWN");
    // L'alerte porte elle-meme l'indication : le bandeau n'a pas besoin de la fiche publique pour cacher l'heure.
    expect(a.deadlineApproximate).toBe(true);
    expect(a.actionByMs).toBe(Date.parse("2026-12-09T00:00:00Z"));
    expect(a.officialSourceUrls).toEqual(["https://www.zetachain.com/blog/zeta-moves-to-solana-dec-9"]);
    // Apres l'arret, la fenetre de reclamation est ouverte, sans fin publiee.
    const after = Date.parse("2026-12-11T00:00:00Z");
    const b = evaluateChain(r, [native({ asset: "ZETA", balanceObservedAt: after - H })], after)!;
    expect(b.code).toBe("RECOVERY_WINDOW_OPEN");
    expect(b.severity).toBe("P0");
  });
  it("Zilliqa : gelee au hard fork du 18/12 a 19:40:52 UTC, reclamation sur Ethereum seulement prevue", () => {
    const r = get("zilliqa_evm");
    expect(r.chainId).toBe(32769);
    expect(r.status).toBe("RETIRED");
    expect(r.recoveryAfterShutdown).toBe("PLANNED");
    const freeze = Date.parse("2026-12-18T19:40:52Z");
    expect(r.deadlines.map((d) => [d.kind, Date.parse(d.at), d.approximate === true])).toEqual([["WITHDRAW_LAST", freeze, false], ["NETWORK_SHUTDOWN", freeze, false]]);
    // Une fois le reseau gele, la note ne demande plus aucun geste sur Zilliqa et renvoie les contrats a une demande au cas par cas.
    expect(r.recoveryNote).not.toMatch(/au plus tard le 17\/12/);
    expect(r.recoveryNote).toMatch(/4 janvier 2027/);
    expect(r.recoveryNoteEn).toMatch(/case by case/);
    const at = (t: number) => evaluateChain(r, [native({ asset: "ZIL", balanceObservedAt: t - H })], t)!;
    expect(at(freeze - 1000).code).toBe("ACTION_REQUIRED_BEFORE_DEADLINE");
    const b = at(freeze);
    expect(b.code).toBe("RECOVERY_PLANNED");
    expect(b.officialSourceUrls).toEqual(["https://www.zilliqa.com/migration.html"]);
  });
  it("Neon EVM : la date conseillee est passee mais le reseau tourne : sortir sans attendre, jamais « fonds bloques »", () => {
    // Relu le 31/12/2026 : l'annonce demande de sortir avant le 31/12, sans dire que la sortie ferme ni dater l'arret du reseau.
    const r = get("neon");
    expect(r.chainId).toBe(245022934);
    expect(r.status).toBe("WINDING_DOWN");
    for (const t of [Date.parse("2026-12-31T12:00:00Z"), Date.parse("2027-01-02T00:00:00Z")]) {
      const a = evaluateChain(r, [native({ asset: "NEON", balanceObservedAt: t - H })], t)!;
      expect(a.code).toBe("ACTION_REQUIRED_BEFORE_DEADLINE");
      expect(a.severity).toBe("P1");
      expect(a.actionByMs).toBeNull();
      expect(a.countdownMs).toBeNull();
      expect(pendingNotifications([a], new Set()).map((x) => x.chainKey)).toEqual(["neon"]);
      expect(a.officialSourceUrls).toEqual(["https://neonevm.org/"]);
    }
    expect(r.recoveryNote).toMatch(/31 décembre 2026/);
    expect(r.recoveryNoteEn).toMatch(/31 December 2026/);
  });
  it("couverture : ZetaChain a une echeance de source officielle", () => {
    expect(officialSourceCoverage(["zetachain"]).withOfficialSource).toBe(1);
  });
  it("Moonbeam : GLMR a migrer vers Base avant le 31/07/2026, echeance passee => P0 FUNDS_STRANDED, source officielle", () => {
    const r = get("moonbeam");
    expect(r.chainId).toBe(1284);
    expect(r.status).toBe("RETIRED");
    expect(r.successorChainId).toBe(8453);
    expect(r.deadlines.map((d) => d.kind)).toEqual(["BRIDGE_WITHDRAW_LAST"]);
    expect(r.recoveryAfterShutdown).toBe("UNKNOWN");
    const a = evaluateChain(r, pos("GLMR"), NOW)!;
    expect(a.code).toBe("FUNDS_STRANDED_AFTER_SHUTDOWN");
    expect(a.severity).toBe("P0");
    expect(a.deadlineKind).toBe("BRIDGE_WITHDRAW_LAST");
    expect(a.deadlineApproximate).toBe(true);
    expect(a.actionByMs).toBe(Date.parse("2026-07-31T00:00:00Z"));
    expect(a.officialSourceUrls).toEqual(["https://moonbeam.network/news/moonbeam-strategic-update-moonbeam-network-relaunches-on-base"]);
  });
  it("Moonriver : MOVR a migrer vers Base avant le 31/07/2026, aucune date non confirmee par la page", () => {
    const r = get("moonriver");
    expect(r.chainId).toBe(1285);
    expect(r.status).toBe("RETIRED");
    expect(r.successorChainId).toBe(8453);
    expect(r.deadlines.map((d) => d.kind)).toEqual(["BRIDGE_WITHDRAW_LAST"]);
    expect(r.recoveryAfterShutdown).toBe("UNKNOWN");
    const a = evaluateChain(r, pos("MOVR"), NOW)!;
    expect(a.code).toBe("FUNDS_STRANDED_AFTER_SHUTDOWN");
    expect(a.severity).toBe("P0");
    expect(a.actionByMs).toBe(Date.parse("2026-07-31T00:00:00Z"));
    expect(a.officialSourceUrls).toEqual(["https://moonbeam.network/news/moonriver-strategic-update-movr-is-migrating-to-base"]);
    expect(r.deadlines.some((d) => d.at.startsWith("2026-09-30"))).toBe(false);
  });
  it("Swellchain : retraits clos le 15/06/2026, arret le 30/06/2026, aucune recuperation officielle, source officielle", () => {
    const r = get("swellchain");
    expect(r.chainId).toBe(1923);
    expect(r.status).toBe("RETIRED");
    expect(r.successorChainId).toBeUndefined();
    expect(r.deadlines.map((d) => d.kind)).toEqual(["BRIDGE_WITHDRAW_LAST", "NETWORK_SHUTDOWN"]);
    expect(r.deadlines.every((d) => d.approximate === true)).toBe(true);
    expect(r.recoveryAfterShutdown).toBe("NOT_AVAILABLE");
    expect(Object.values(r.sources).map((s) => s.url)).toEqual(["https://www.swellnetwork.io/post/sunsetting-swellchain-from-l2-to-faro"]);
    expect(Object.values(r.sources).every((s) => s.official === true && !!s.publisherEn)).toBe(true);
    expect(r.recoveryNoteEn).toBeTruthy();
    const a = evaluateChain(r, pos("ETH"), NOW)!;
    expect(a.severity).toBe("P0");
    expect(a.officialSourceUrls).toEqual(["https://www.swellnetwork.io/post/sunsetting-swellchain-from-l2-to-faro"]);
  });
  it("ZERO Network : arret annonce le 31/07/2026, recuperation non publiee (UNKNOWN), aucun successeur, source officielle", () => {
    const r = get("zero");
    expect(r.chainId).toBe(543210);
    expect(r.status).toBe("RETIRED");
    expect(r.successorChainId).toBeUndefined();
    expect(r.deadlines.map((d) => d.kind)).toEqual(["BRIDGE_WITHDRAW_LAST", "NETWORK_SHUTDOWN"]);
    expect(r.deadlines.every((d) => d.approximate === true && d.at === "2026-07-31T00:00:00Z")).toBe(true);
    expect(r.recoveryAfterShutdown).toBe("UNKNOWN");
    // La page d'aide d'origine a ete remplacee (09/12/2026) : le formulaire pour les fonds restes est sur le site officiel.
    expect(Object.values(r.sources).map((s) => s.url)).toEqual(["https://zero.network/", "https://help.zerion.io/en/articles/15214238-how-to-bridge-your-assets-off-zer%CE%B8-network"]);
    expect(Object.values(r.sources).every((s) => s.official === true && !!s.publisherEn)).toBe(true);
    expect(r.recoveryNoteEn).toBeTruthy();
    const a = evaluateChain(r, pos("ETH"), NOW)!;
    expect(a.severity).toBe("P0");
    expect(a.officialSourceUrls).toContain("https://zero.network/");
  });
  it("Dogechain, Step Network, ShimmerEVM, HYCHAIN : RETIRED, recuperation UNKNOWN, une source officielle relue chacune", () => {
    const expected: Record<string, { chainId: number; kinds: string[]; url: string }> = {
      dogechain: { chainId: 2000, kinds: ["BRIDGE_WITHDRAW_LAST"], url: "https://x.com/DogechainFamily/status/2063978930462175735" },
      step_network: { chainId: 1234, kinds: ["UNSTAKE_LAST"], url: "https://x.com/StepApp_/status/2085038602828783837" },
      shimmer_evm: { chainId: 148, kinds: ["BRIDGE_WITHDRAW_LAST", "NETWORK_SHUTDOWN"], url: "https://shimmer.network/" },
      hychain: { chainId: 2911, kinds: [], url: "https://x.com/hy_fdn/status/1960071791411626000" },
    };
    for (const [k, e] of Object.entries(expected)) {
      const r = get(k);
      expect(r.chainId, k).toBe(e.chainId);
      expect(r.status, k).toBe("RETIRED");
      expect(r.deadlines.map((d) => d.kind), k).toEqual(e.kinds);
      expect(r.deadlines.every((d) => d.approximate === true), k).toBe(true);
      expect(r.recoveryAfterShutdown, k).toBe("UNKNOWN");
      expect(Object.values(r.sources).map((s) => s.url), k).toEqual([e.url]);
      expect(Object.values(r.sources).every((s) => s.official === true && !!s.publisherEn), k).toBe(true);
      expect(r.recoveryNoteEn, k).toBeTruthy();
      const a = evaluateChain(r, pos("ETH"), NOW)!;
      expect(a.severity, k).toBe("P0");
      expect(a.officialSourceUrls, k).toEqual([e.url]);
    }
  });
  it("Kite AI : WINDING_DOWN, bridge ferme le 15/12/2026, source officielle relue", () => {
    const r = get("kiteai");
    expect(r.chainId).toBe(2366);
    expect(r.status).toBe("WINDING_DOWN");
    expect(r.deadlines.map((d) => [d.kind, d.at, d.approximate])).toEqual([["BRIDGE_WITHDRAW_LAST", "2026-12-15T00:00:00Z", true]]);
    expect(r.recoveryAfterShutdown).toBe("UNKNOWN");
    expect(Object.values(r.sources).map((s) => s.url)).toEqual(["https://docs.gokite.ai/changelog/2026/2026-11-18-release"]);
    expect(Object.values(r.sources).every((s) => s.official === true && !!s.publisherEn)).toBe(true);
    expect(evaluateChain(r, pos("KITE"), NOW)).not.toBeNull();
  });
  it("Moonbeam et Moonriver : traduction anglaise de la note et des editeurs fournie", () => {
    for (const k of ["moonbeam", "moonriver"]) {
      const r = get(k);
      expect(r.recoveryNoteEn).toBeTruthy();
      expect(Object.values(r.sources).every((s) => !!s.publisherEn)).toBe(true);
    }
  });
  it("aucune chaine du registre n a d identifiant en double, 1625 et 127001 distincts", () => {
    const ids = VERIFIED_LIFECYCLE_REGISTRY.map((r) => r.chainId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.includes(127001)).toBe(false);
  });
});

describe("scenarios synthetiques", () => {
  it("Abstract-like : echeance future a 20 jours => P1, compte a rebours positif", () => {
    const r = rec({ chainKey: "abstract", deadlines: [{ kind: "WITHDRAW_LAST", at: new Date(NOW + 20 * D).toISOString(), sourceIds: ["s1"] }] });
    const a = evaluateChain(r, [native()], NOW)!;
    expect(a.code).toBe("ACTION_REQUIRED_BEFORE_DEADLINE");
    expect(a.severity).toBe("P1");
    expect(a.countdownMs).toBe(20 * D);
  });
  it("Sophon-like : retrait avant l arret reseau => l echeance contraignante est le retrait", () => {
    const r = rec({ deadlines: [
      { kind: "NETWORK_SHUTDOWN", at: new Date(NOW + 40 * D).toISOString(), sourceIds: ["s1"] },
      { kind: "WITHDRAW_LAST", at: new Date(NOW + 5 * D).toISOString(), sourceIds: ["s1"] }] });
    const a = evaluateChain(r, [native()], NOW)!;
    expect(a.deadlineKind).toBe("WITHDRAW_LAST");
    expect(a.severity).toBe("P0");
  });
  it("Cronos zkEVM-like : retraits fermes, arret futur => fonds deja bloques (P0)", () => {
    const r = rec({ deadlines: [
      { kind: "BRIDGE_WITHDRAW_LAST", at: new Date(NOW - 2 * D).toISOString(), sourceIds: ["s1"] },
      { kind: "NETWORK_SHUTDOWN", at: new Date(NOW + 10 * D).toISOString(), sourceIds: ["s1"] }] });
    expect(evaluateChain(r, [native()], NOW)!.code).toBe("FUNDS_STRANDED_AFTER_SHUTDOWN");
  });
  it("Lisk/Blast-like : reseau retire avec recours officiel => RECOVERY_WINDOW_OPEN P0", () => {
    const r = rec({ status: "RETIRED", recoveryAfterShutdown: "AVAILABLE", deadlines: [{ kind: "NETWORK_SHUTDOWN", at: new Date(NOW - 30 * D).toISOString(), sourceIds: ["s1"] }] });
    const a = evaluateChain(r, [native()], NOW)!;
    expect(a.code).toBe("RECOVERY_WINDOW_OPEN");
    expect(a.severity).toBe("P0");
    expect(evaluateChain(r, [native({ balance: 0, balanceObservedAt: NOW - H })], NOW)!.code).toBe("RETIRED_NO_EXPOSURE");
  });
  it("panne RPC sans annonce : statut ACTIVE => aucune alerte", () => {
    expect(evaluateChain(rec({ status: "ACTIVE", deadlines: [] }), [native()], NOW)).toBeNull();
    expect(evaluateChain(rec({ status: "UNKNOWN" }), [native()], NOW)).toBeNull();
  });
  it("cache perime + solde inconnu apres fermeture => P1 EXPOSURE_UNKNOWN, pas RETIRED_NO_EXPOSURE", () => {
    const r = rec({ status: "RETIRED", deadlines: [{ kind: "NETWORK_SHUTDOWN", at: new Date(NOW - D).toISOString(), sourceIds: ["s1"] }] });
    const a = evaluateChain(r, [native({ balance: 0, balanceObservedAt: NOW - 3 * D })], NOW)!;
    expect(a.code).toBe("EXPOSURE_UNKNOWN_AFTER_SHUTDOWN");
  });
  it("staking avec deblocage de 7 jours : l action doit commencer 7 jours avant le dernier retrait", () => {
    const withdraw = NOW + 10 * D;
    const r = rec({ deadlines: [{ kind: "WITHDRAW_LAST", at: new Date(withdraw).toISOString(), sourceIds: ["s1"] }] });
    const a = evaluateChain(r, [native({ kind: "STAKING", unbondingDays: 7 })], NOW)!;
    expect(a.actionByMs).toBe(withdraw - 7 * D);
    expect(a.severity).toBe("P0");
  });
  it("annonces contradictoires officielles => echeance la plus proche + conflit signale", () => {
    const r = rec({ sources: { ...official("s1"), ...official("s2") }, deadlines: [
      { kind: "WITHDRAW_LAST", at: new Date(NOW + 20 * D).toISOString(), sourceIds: ["s1"] },
      { kind: "WITHDRAW_LAST", at: new Date(NOW + 12 * D).toISOString(), sourceIds: ["s2"] }] });
    const a = evaluateChain(r, [native()], NOW)!;
    expect(a.conflict).toBe(true);
    expect(a.actionByMs).toBe(NOW + 12 * D);
  });
  it("source non officielle seule => UNVERIFIED_ANNOUNCEMENT, jamais P0", () => {
    const r = rec({ sources: unofficial("n1"), deadlines: [{ kind: "WITHDRAW_LAST", at: new Date(NOW + 2 * D).toISOString(), sourceIds: ["n1"] }] });
    const a = evaluateChain(r, [native()], NOW)!;
    expect(a.code).toBe("UNVERIFIED_ANNOUNCEMENT");
    expect(a.severity).toBe("P1");
  });
});

describe("echeance annoncee au jour, sans heure", () => {
  const day = "2027-03-10T00:00:00Z";
  const code = (over: Partial<ChainLifecycleRecord>, iso: string) => { const t = Date.parse(iso); return evaluateChain(rec(over), [native({ balanceObservedAt: t - H })], t)!.code; };
  const stop = (approximate?: boolean) => ({ deadlines: [{ kind: "NETWORK_SHUTDOWN" as const, at: day, sourceIds: ["s1"], ...(approximate ? { approximate } : {}) }] });
  it("valable toute la journee ; avec une heure publiee, elle passe a l'heure dite", () => {
    expect(code(stop(true), "2027-03-10T12:00:00Z")).toBe("ACTION_REQUIRED_BEFORE_DEADLINE");
    expect(code(stop(true), "2027-03-11T00:00:00Z")).toBe("FUNDS_STRANDED_AFTER_SHUTDOWN");
    expect(code(stop(), day)).toBe("FUNDS_STRANDED_AFTER_SHUTDOWN");
  });
  it("deux sources au meme instant : l'heure publiee par l'une l'emporte", () => {
    const [f] = stop(true).deadlines;
    expect(code({ deadlines: [f!, { kind: "NETWORK_SHUTDOWN", at: day, sourceIds: ["s1"] }] }, day)).toBe("FUNDS_STRANDED_AFTER_SHUTDOWN");
  });
  it("heure publiee plus tard le meme jour : elle remplace la date sans heure, pour un arret comme pour une reclamation", () => {
    const noon = "2027-03-10T12:00:00Z";
    const alert = (over: Partial<ChainLifecycleRecord>, iso: string) => { const t = Date.parse(iso); const a = evaluateChain(rec(over), [native({ balanceObservedAt: t - H })], t)!; return [a.code, a.actionByMs, a.deadlineApproximate]; };
    const halt = { deadlines: [...stop(true).deadlines, { kind: "NETWORK_SHUTDOWN" as const, at: noon, sourceIds: ["s1"] }] };
    expect(alert(halt, "2027-03-10T11:59:59Z")).toEqual(["ACTION_REQUIRED_BEFORE_DEADLINE", Date.parse(noon), false]);
    expect(alert(halt, noon)[0]).toBe("FUNDS_STRANDED_AFTER_SHUTDOWN");
    const end = { kind: "CLAIM_END" as const, at: day, sourceIds: ["s1"], approximate: true };
    const claim = { recoveryAfterShutdown: "AVAILABLE" as const, deadlines: [{ kind: "NETWORK_SHUTDOWN" as const, at: "2027-01-10T00:00:00Z", sourceIds: ["s1"] }, end, { ...end, at: noon, approximate: undefined }] };
    expect(alert(claim, "2027-03-10T11:59:59Z")).toEqual(["RECOVERY_WINDOW_OPEN", Date.parse(noon), false]);
    expect(alert(claim, noon)[0]).toBe("FUNDS_STRANDED_AFTER_SHUTDOWN");
    // Une heure donnee pour un seul actif ne vaut pas pour les autres.
    const one = { deadlines: [...stop(true).deadlines, { kind: "NETWORK_SHUTDOWN" as const, at: noon, sourceIds: ["s1"], assets: ["XYZ"] }] };
    expect(alert(one, "2027-03-10T13:00:00Z")[0]).toBe("ACTION_REQUIRED_BEFORE_DEADLINE");
  });
  it("un deblocage a lancer N jours avant reste date au jour calcule, sans journee de plus", () => {
    const at = (iso: string) => { const t = Date.parse(iso); return evaluateChain(rec({ deadlines: [{ kind: "WITHDRAW_LAST", at: day, sourceIds: ["s1"], approximate: true }] }), [native({ kind: "STAKING", unbondingDays: 7, balanceObservedAt: t - H })], t)!.code; };
    expect(at("2027-03-02T23:59:59Z")).toBe("ACTION_REQUIRED_BEFORE_DEADLINE");
    expect(at("2027-03-03T12:00:00Z")).toBe("FUNDS_STRANDED_AFTER_SHUTDOWN");
  });
  it("fin de reclamation : l'heure publiee par l'une des deux sources l'emporte aussi", () => {
    const end = { kind: "CLAIM_END" as const, at: day, sourceIds: ["s1"] };
    const claim = { recoveryAfterShutdown: "AVAILABLE" as const, deadlines: [{ kind: "NETWORK_SHUTDOWN" as const, at: "2027-01-10T00:00:00Z", sourceIds: ["s1"] }, { ...end, approximate: true }, end] };
    expect(code(claim, "2027-03-09T23:59:59Z")).toBe("RECOVERY_WINDOW_OPEN");
    expect(code(claim, day)).toBe("FUNDS_STRANDED_AFTER_SHUTDOWN");
  });
  it("le dernier jour d'une reclamation reste ouvert", () => {
    const claim = { recoveryAfterShutdown: "AVAILABLE" as const, deadlines: [{ kind: "NETWORK_SHUTDOWN" as const, at: "2027-01-10T00:00:00Z", sourceIds: ["s1"] }, { kind: "CLAIM_END" as const, at: day, sourceIds: ["s1"], approximate: true }] };
    expect(code(claim, "2027-03-10T12:00:00Z")).toBe("RECOVERY_WINDOW_OPEN");
    expect(code(claim, "2027-03-11T00:00:00Z")).toBe("FUNDS_STRANDED_AFTER_SHUTDOWN");
  });
});

describe("deduplication, notifications, surveillance", () => {
  const r = rec({ deadlines: [{ kind: "WITHDRAW_LAST", at: new Date(NOW + 3 * D).toISOString(), sourceIds: ["s1"] }] });
  it("meme alerte = inchangee ; date officielle mise a jour = DEADLINE_CHANGED, pas un doublon", () => {
    const a1 = evaluateChain(r, [native()], NOW)!;
    expect(diffAlerts([a1], [a1]).unchanged).toHaveLength(1);
    const r2 = { ...r, deadlines: [{ kind: "WITHDRAW_LAST" as const, at: new Date(NOW + 2 * D).toISOString(), sourceIds: ["s1"] }] };
    const a2 = evaluateChain(r2, [native()], NOW)!;
    const d = diffAlerts([a1], [a2]);
    expect(d.deadlineChanged).toHaveLength(1);
    expect(d.added).toHaveLength(0);
    expect(d.resolved).toHaveLength(0);
  });
  it("P0 non acquittee reste a notifier ; acquittee non", () => {
    const a = evaluateChain(r, [native()], NOW)!;
    expect(pendingNotifications([a], new Set())).toHaveLength(1);
    expect(pendingNotifications([a], new Set([a.id]))).toHaveLength(0);
  });
  it("surveillance jamais executee => P0 ; en retard => P1 ; a l heure => rien", () => {
    expect(monitorHealthAlert(null, NOW, H)!.severity).toBe("P0");
    expect(monitorHealthAlert(NOW - 3 * H, NOW, H)!.severity).toBe("P1");
    expect(monitorHealthAlert(NOW - H, NOW, H)).toBeNull();
  });
  it("alerte publique : aucune exposition, aucun detail de position", () => {
    const a = evaluateChain(gravity, [native({ asset: "G" })], NOW)!;
    const p = toPublicAlert(a) as Record<string, unknown>;
    expect(p.exposure).toBe("AUTH_REQUIRED");
    expect("privateDetail" in p).toBe(false);
    expect(JSON.stringify(p)).not.toMatch(/0x[0-9a-fA-F]{40}|balance/);
  });
  it("aucune operation wallet exposee par le module", () => {
    const names = Object.keys(sentinel).join(" ");
    expect(names).not.toMatch(/sign|send|transfer|bridge[A-Z]|swap|unstake[A-Z]|withdraw[A-Z]/);
  });
  it("couverture des sources officielles mesuree", () => {
    const c = officialSourceCoverage(["gravity", "base", "ethereum", "cronos_zkevm"]);
    expect(c).toEqual({ monitored: 4, withOfficialSource: 2, ratio: 0.5 });
  });
});

describe("adaptateur scans -> expositions", () => {
  const scan = (chain: Record<string, unknown>) => ({ address: "x", requestedChains: [], chains: [chain], totals: {}, generatedAt: "2026-11-07T11:00:00Z", metrics: {} }) as never;
  const tok = (symbol: string, balance: number) => ({ contract: "c", symbol, name: symbol, decimals: 18, balance, priceEur: null, priceSource: null, valueEur: null, flags: [] });
  it("scan sain : natif positif => POSITIVE ; staking NOT_COVERED ; agregat jamais SAFE sans staking couvert", () => {
    const ex = exposuresFromScans([scan({ chainKey: "Abstract", native: tok("ETH", 0.5), tokens: [], errors: [], degraded: false, cachedAt: "2026-11-07T11:30:00Z" })], ["abstract"]);
    expect(ex.map((e) => e.kind)).toEqual(["NATIVE", "STAKING"]);
    expect(classifyExposure(ex[0]!, NOW)).toBe("POSITIVE");
    expect(aggregateExposure(ex.map((e) => classifyExposure(e, NOW)))).toBe("POSITIVE");
  });
  it("scan degrade avec solde 0 : jamais ZERO_ATTESTED", () => {
    const ex = exposuresFromScans([scan({ chainKey: "lisk", native: tok("ETH", 0), tokens: [], errors: [{}], degraded: true, cachedAt: "2026-11-07T11:30:00Z" })], ["lisk"]);
    expect(classifyExposure(ex[0]!, NOW)).toBe("UNKNOWN");
  });
  it("scan sain solde 0 recent mais staking non couvert => agregat UNKNOWN (pas de faux SAFE)", () => {
    const ex = exposuresFromScans([scan({ chainKey: "blast", native: tok("ETH", 0), tokens: [], errors: [], degraded: false, cachedAt: "2026-11-07T11:30:00Z" })], ["blast"]);
    expect(aggregateExposure(ex.map((e) => classifyExposure(e, NOW)))).toBe("UNKNOWN");
  });
  it("chaine non demandee ignoree", () => {
    expect(exposuresFromScans([scan({ chainKey: "base", native: tok("ETH", 1), tokens: [], errors: [], degraded: false, cachedAt: null })], ["abstract"])).toEqual([]);
  });
  it("IOTA EVM : un scan IOTA_EVM est rattache a la fiche iota_evm (deux echeances au 31/01/2027, recuperation inconnue)", () => {
    const r = VERIFIED_LIFECYCLE_REGISTRY.find((x) => x.chainKey === "iota_evm")!;
    expect(r.deadlines.map((d) => [d.kind, d.at, d.approximate])).toEqual([["WITHDRAW_LAST", "2027-01-31T00:00:00Z", true], ["NETWORK_SHUTDOWN", "2027-01-31T00:00:00Z", true]]);
    expect(r.recoveryAfterShutdown).toBe("UNKNOWN");
    const ex = exposuresFromScans([scan({ chainKey: "IOTA_EVM", native: tok("IOTA", 12), tokens: [], errors: [], degraded: false, cachedAt: "2026-12-20T16:00:00Z" })], ["iota_evm"]);
    expect(new Set(ex.map((e) => e.chainKey))).toEqual(new Set(["iota_evm"]));
    const a = evaluateChain(r, ex, Date.parse("2026-12-20T17:00:00Z"))!;
    expect(a.exposure).toBe("POSITIVE");
    expect(a.code).toBe("ACTION_REQUIRED_BEFORE_DEADLINE");
  });
  it("Scroll : positions a fermer avant le 01/01/2027, sans jamais dire les fonds bloques ensuite (le bridge reste ouvert)", () => {
    const r = VERIFIED_LIFECYCLE_REGISTRY.find((x) => x.chainKey === "scroll")!;
    expect(r.deadlines.map((d) => [d.kind, d.at, d.approximate])).toEqual([["DEFI_EXIT_LAST", "2027-01-01T00:00:00Z", true]]);
    const at = (now: string) => {
      const ex = exposuresFromScans([scan({ chainKey: "SCROLL", native: tok("ETH", 1), tokens: [], errors: [], degraded: false, cachedAt: now })], ["scroll"]);
      const a = evaluateChain(r, ex, Date.parse(now))!;
      return [a.exposure, a.code, a.severity, a.deadlineKind];
    };
    expect(at("2026-12-24T09:00:00Z")).toEqual(["POSITIVE", "ACTION_REQUIRED_BEFORE_DEADLINE", "P1", "DEFI_EXIT_LAST"]);
    expect(at("2026-12-26T09:00:00Z")[2]).toBe("P0");
    expect(at("2027-01-02T09:00:00Z")[1]).toBe("RECOVERY_WINDOW_OPEN");
  });
  it("HPP Mainnet : staking au 31/01/2027, retraits a lancer avant le 19/02, arret le 28/02 a 14:59 UTC, puis renvoi sur Base", () => {
    const r = VERIFIED_LIFECYCLE_REGISTRY.find((x) => x.chainKey === "hpp")!;
    expect(r.chainId).toBe(190415);
    expect(r.deadlines.map((d) => [d.kind, d.at, d.approximate, d.assets])).toEqual([
      ["UNSTAKE_LAST", "2027-01-31T15:00:00Z", undefined, ["HPP"]], ["BRIDGE_WITHDRAW_LAST", "2027-02-19T00:00:00Z", true, ["HPP", "ETH", "USDC.e"]], ["NETWORK_SHUTDOWN", "2027-02-28T14:59:00Z", undefined, undefined],
    ]);
    const at = (iso: string, asset = "ETH") => { const t = Date.parse(iso); const a = evaluateChain(r, [native({ asset, balanceObservedAt: t - H })], t)!; return [a.code, a.severity, a.deadlineKind]; };
    expect(at("2026-12-31T12:00:00Z")).toEqual(["ACTION_REQUIRED_BEFORE_DEADLINE", "P2", "BRIDGE_WITHDRAW_LAST"]);
    expect(at("2027-02-15T12:00:00Z").slice(0, 2)).toEqual(["ACTION_REQUIRED_BEFORE_DEADLINE", "P0"]);
    // Le 19/02 est une date conseillee pour lancer un retrait : le reseau tourne et les retraits se reclament jusqu'a l'arret.
    for (const t of ["2027-02-19T00:00:00Z", "2027-02-21T14:58:59Z", "2027-02-22T12:00:00Z", "2027-02-28T14:58:59Z"]) {
      expect(at(t), t).toEqual(["ACTION_REQUIRED_BEFORE_DEADLINE", "P0", "NETWORK_SHUTDOWN"]);
    }
    // Le CHIP ne passe pas par le pont : la date conseillee ne le concerne pas, seuls les sept derniers jours comptent.
    expect(at("2027-02-19T00:00:00Z", "CHIP")).toEqual(["ACTION_REQUIRED_BEFORE_DEADLINE", "P1", "NETWORK_SHUTDOWN"]);
    expect(at("2027-02-22T12:00:00Z", "CHIP")[1]).toBe("P0");
    // Soldes restants renvoyes par l'equipe sur Base sous un mois : jamais « fonds bloques ».
    expect(at("2027-03-01T12:00:00Z").slice(0, 2)).toEqual(["RECOVERY_PLANNED", "P0"]);
    expect(officialSourceCoverage(["hpp"]).withOfficialSource).toBe(1);
  });
  it("zkLink Nova : retraits rouverts vers quatre reseaux, retrait et arret au 25/01/2027", () => {
    const r = VERIFIED_LIFECYCLE_REGISTRY.find((x) => x.chainKey === "zklinknova")!;
    expect([r.chainId, r.status, r.recoveryAfterShutdown]).toEqual([810180, "WINDING_DOWN", "UNKNOWN"]);
    expect(r.deadlines.map((d) => [d.kind, d.at, d.approximate, d.assets])).toEqual([
      ["WITHDRAW_LAST", "2027-01-25T00:00:00Z", true, undefined], ["NETWORK_SHUTDOWN", "2027-01-25T00:00:00Z", true, undefined],
    ]);
    const at = (iso: string) => { const t = Date.parse(iso); const a = evaluateChain(r, [native({ asset: "ETH", balanceObservedAt: t - H })], t)!; return [a.code, a.severity]; };
    // Les retraits sont ouverts : agir avant la date, jamais « fonds bloqués » tant que le réseau tourne.
    expect(at("2027-01-01T12:00:00Z")).toEqual(["ACTION_REQUIRED_BEFORE_DEADLINE", "P1"]);
    expect(at("2027-01-17T23:59:59Z")).toEqual(["ACTION_REQUIRED_BEFORE_DEADLINE", "P1"]);
    expect(at("2027-01-18T00:00:00Z")).toEqual(["ACTION_REQUIRED_BEFORE_DEADLINE", "P0"]);
    // Jour annonce sans heure : la sortie peut encore etre ouverte toute la journee.
    for (const t of ["2027-01-25T00:00:00Z", "2027-01-25T12:00:00Z", "2027-01-25T23:59:59Z"]) expect(at(t), t).toEqual(["ACTION_REQUIRED_BEFORE_DEADLINE", "P0"]);
    expect(at("2027-01-26T00:00:00Z")).toEqual(["FUNDS_STRANDED_AFTER_SHUTDOWN", "P0"]);
    // Les actifs sortis par les ponts compromis restent suspendus : la note ne promet pas que tout peut sortir.
    for (const note of [r.recoveryNote!, r.recoveryNoteEn!]) for (const name of ["Linea", "Arbitrum", "Manta", "zkSync Era", "Ethereum", "Optimism", "Mantle", "Base"]) expect(note).toContain(name);
  });
  it("Boba : retrait et arret au 21/02/2027, BOBA en staking a sortir avant", () => {
    const r = VERIFIED_LIFECYCLE_REGISTRY.find((x) => x.chainKey === "boba")!;
    expect(r.chainId).toBe(288);
    expect(r.deadlines.map((d) => [d.kind, d.at, d.approximate, d.assets])).toEqual([
      ["UNSTAKE_LAST", "2027-02-21T00:00:00Z", true, ["BOBA"]], ["WITHDRAW_LAST", "2027-02-21T00:00:00Z", true, undefined], ["NETWORK_SHUTDOWN", "2027-02-21T00:00:00Z", true, undefined],
    ]);
    const ex = exposuresFromScans([scan({ chainKey: "BOBA", native: tok("ETH", 1), tokens: [], errors: [], degraded: false, cachedAt: "2026-12-24T08:00:00Z" })], ["boba"]);
    const a = evaluateChain(r, ex, Date.parse("2026-12-24T09:00:00Z"))!;
    expect([a.exposure, a.code, a.severity]).toEqual(["POSITIVE", "ACTION_REQUIRED_BEFORE_DEADLINE", "P2"]);
  });
  it("EDU Chain : date limite passee, un solde connu est dit bloque et une lecture impossible reste inconnue", () => {
    const r = VERIFIED_LIFECYCLE_REGISTRY.find((x) => x.chainKey === "edu_chain")!;
    expect([r.chainId, r.status, r.recoveryAfterShutdown]).toEqual([41923, "RETIRED", "NOT_AVAILABLE"]);
    expect(r.deadlines.map((d) => [d.kind, d.at, d.approximate])).toEqual([["WITHDRAW_LAST", "2026-12-23T00:00:00Z", true]]);
    const now = "2026-12-24T09:00:00Z";
    const code = (over: object) => evaluateChain(r, exposuresFromScans([scan({ chainKey: "EDU_CHAIN", tokens: [], cachedAt: now, native: tok("EDU", 0), errors: [], degraded: false, ...over })], ["edu_chain"]), Date.parse(now))!.code;
    expect(code({ native: tok("EDU", 5) })).toBe("FUNDS_STRANDED_AFTER_SHUTDOWN");
    expect(code({ errors: ["RPC disabled"], degraded: true })).toBe("EXPOSURE_UNKNOWN_AFTER_SHUTDOWN");
  });
});
