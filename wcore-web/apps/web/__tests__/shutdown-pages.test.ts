import { test } from "node:test";
import assert from "node:assert/strict";
import { closingChain, closingChains, shutdownSlug, shutdownTitle, shutdownDescription, walletLine } from "../lib/shutdown-pages";
import type { SentinelChainView, SentinelDeadlineView } from "../lib/sentinel-view";

const NOW = Date.parse("2026-12-25T12:00:00Z");
const d = (kind: string, at: string, approximate = false) => ({ kind, at, approximate, sources: [] }) as unknown as SentinelDeadlineView;
const chain = (over: Partial<SentinelChainView> = {}): SentinelChainView => ({
  chainKey: "cyber", chainId: 7560, name: "Cyber", status: "WINDING_DOWN", successorChainId: null, recoveryAfterShutdown: "PLANNED",
  recoveryNote: null, lastVerifiedAt: "2026-12-12T16:00:00Z",
  deadlines: [d("BRIDGE_WITHDRAW_LAST", "2027-01-05T12:00:00Z"), d("NETWORK_SHUTDOWN", "2027-01-11T12:00:00Z")], ...over,
});

test("une page seulement pour les reseaux qui ferment, adresse en tirets", () => {
  const list = [chain(), chain({ chainKey: "iota_evm" }), chain({ chainKey: "base", status: "ACTIVE", deadlines: [] })];
  assert.deepEqual(closingChains(list).map((c) => shutdownSlug(c.chainKey)), ["cyber", "iota-evm"]);
  assert.equal(closingChain(list, "iota-evm")?.chainKey, "iota_evm");
  assert.equal(closingChain(list, "base"), null);
  assert.equal(closingChain(list, "iota_evm"), null);
});

test("titre : la date de retrait, pas celle de l'arret", () => {
  assert.equal(shutdownTitle(chain(), "en", NOW), "Cyber shutdown: how to withdraw before January 5, 2027");
  assert.equal(shutdownTitle(chain(), "fr", NOW), "Fermeture de Cyber : comment retirer avant le 5 janvier 2027");
});

test("titre : sans date de retrait publiee, ne promet pas un retrait jusqu'a l'arret", () => {
  const stop = d("NETWORK_SHUTDOWN", "2027-02-10T00:00:00Z", true);
  const c = chain({ name: "Acala", deadlines: [d("UNSTAKE_LAST", "2027-01-12T00:00:00Z", true), stop] });
  assert.equal(shutdownTitle(c, "en", NOW), "Acala shuts down on February 10, 2027: unstake by January 12, 2027");
  assert.equal(shutdownTitle(c, "fr", NOW), "Fermeture d'Acala le 10 février 2027 : sortir du staking avant le 12 janvier 2027");
  assert.equal(shutdownTitle(c, "en", Date.parse("2027-01-20T00:00:00Z")), "Acala shuts down on February 10, 2027: what to do before then");
  assert.equal(shutdownTitle(chain({ name: "Constellation", deadlines: [stop] }), "en", NOW), "Constellation shuts down on February 10, 2027: what to do before then");
  assert.equal(shutdownTitle(chain({ name: "Constellation", deadlines: [stop] }), "fr", NOW), "Fermeture de Constellation le 10 février 2027 : que faire avant");
});

test("titre apres les dates : retrait passe, puis reseau arrete", () => {
  assert.equal(shutdownTitle(chain(), "en", Date.parse("2027-01-06T00:00:00Z")), "Cyber shutdown on January 11, 2027: the withdrawal deadline has passed");
  const after = Date.parse("2027-02-01T00:00:00Z");
  assert.equal(shutdownTitle(chain(), "en", after), "Cyber has shut down: what is announced for recovering funds");
  assert.equal(shutdownTitle(chain({ recoveryAfterShutdown: "NOT_AVAILABLE" }), "en", after), "Cyber has shut down: what to know");
  assert.equal(shutdownTitle(chain({ status: "RETIRED", recoveryAfterShutdown: "UNKNOWN" }), "fr", NOW), "Cyber a fermé : ce qu'il faut savoir");
});

test("description : toutes les echeances, jour seul si l'heure n'est pas publiee", () => {
  const c = chain({ name: "Acala", deadlines: [d("NETWORK_SHUTDOWN", "2027-02-10T00:00:00Z", true), d("UNSTAKE_LAST", "2027-01-12T00:00:00Z")] });
  const text = shutdownDescription(c, "en");
  assert.ok(text.indexOf("2027-01-12") < text.indexOf("2027-02-10"), text);
  assert.ok(!text.includes("2027-02-10 00:00"), text);
  assert.match(shutdownDescription(chain(), "en"), /2027-01-05 12:00 UTC/);
});

test("suivi des portefeuilles : n'annonce la lecture que si WCORE lit ce reseau", () => {
  const read = [{ chainId: 7560, disabled: false }, { chainId: 8822, disabled: true }];
  assert.match(walletLine(chain(), read, "en", NOW), /^WCORE reads token balances on Cyber/);
  assert.match(walletLine(chain({ chainId: 8822 }), read, "en", NOW), /^WCORE does not read Cyber/);
  assert.match(walletLine(chain({ chainId: "acala" as never }), read, "en", NOW), /^WCORE does not read Cyber/);
  assert.match(walletLine(chain(), null, "en", NOW), /^WCORE does not read every network/);
});

test("suivi des portefeuilles : un reseau arrete n'est pas presente comme lu", () => {
  const read = [{ chainId: 7560, disabled: false }];
  assert.match(walletLine(chain({ status: "RETIRED" }), read, "en", NOW), /^Cyber has shut down/);
  assert.match(walletLine(chain(), read, "en", Date.parse("2027-02-01T00:00:00Z")), /^Cyber has shut down/);
  assert.match(walletLine(chain(), read, "fr", NOW), /^WCORE lit les soldes/);
});

test("titre en francais : elision devant une voyelle", () => {
  assert.match(shutdownTitle(chain({ name: "Acala" }), "fr", NOW), /^Fermeture d'Acala /);
  assert.match(shutdownTitle(chain({ name: "IOTA EVM" }), "fr", NOW), /^Fermeture d'IOTA EVM /);
});

test("fermeture annoncee sans date : page et titre sans date ; un changement de modele n'en a pas", () => {
  const abstract = chain({ chainKey: "abstract", chainId: 2741, name: "Abstract", deadlines: [] });
  const scroll = chain({ chainKey: "scroll", name: "Scroll", deadlines: [d("WITHDRAW_LAST", "2027-03-01T00:00:00Z")] });
  assert.deepEqual(closingChains([abstract, scroll]).map((c) => c.chainKey), ["abstract"]);
  assert.equal(shutdownTitle(abstract, "en", NOW), "Abstract is shutting down: final date not yet announced");
  assert.equal(shutdownTitle(abstract, "fr", NOW), "Fermeture d'Abstract : date finale pas encore annoncée");
  assert.equal(shutdownDescription(abstract, "en"), "Abstract. Final shutdown date not yet announced. Sources and what to check.");
  assert.match(walletLine(abstract, [{ chainId: 2741 }], "en", NOW), /^WCORE reads token balances on Abstract/);
});

test("titre : une recuperation seulement annoncee n'est pas presentee comme ouverte", () => {
  const c = chain({ status: "RETIRED", recoveryAfterShutdown: "PLANNED" });
  assert.equal(shutdownTitle(c, "en", NOW), "Cyber has shut down: what is announced for recovering funds");
  assert.equal(shutdownTitle(c, "fr", NOW), "Cyber a fermé : ce qui est annoncé pour récupérer ses fonds");
  assert.equal(shutdownTitle(chain({ status: "RETIRED", recoveryAfterShutdown: "AVAILABLE" }), "en", NOW), "Cyber has shut down: how to recover funds");
});

test("titre : retrait jusqu'a l'arret, il faut partir bien avant (un retrait peut prendre des jours)", () => {
  const c = chain({ name: "Boba Network", deadlines: [d("WITHDRAW_LAST", "2027-02-21T00:00:00Z", true), d("NETWORK_SHUTDOWN", "2027-02-21T00:00:00Z", true)] });
  assert.equal(shutdownTitle(c, "en", NOW), "Boba Network shutdown: how to withdraw well before February 21, 2027");
  assert.equal(shutdownTitle(c, "fr", NOW), "Fermeture de Boba Network : comment retirer bien avant le 21 février 2027");
});
