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

test("titre : sans date de retrait propre, la date de l'arret ; l'unstake ne compte pas comme retrait", () => {
  const c = chain({ name: "Acala", deadlines: [d("UNSTAKE_LAST", "2027-01-12T00:00:00Z"), d("NETWORK_SHUTDOWN", "2027-02-10T00:00:00Z", true)] });
  assert.equal(shutdownTitle(c, "en", NOW), "Acala shutdown: how to withdraw before February 10, 2027");
});

test("titre apres les dates : retrait passe, puis reseau arrete", () => {
  assert.equal(shutdownTitle(chain(), "en", Date.parse("2027-01-06T00:00:00Z")), "Cyber shutdown on January 11, 2027: the withdrawal deadline has passed");
  const after = Date.parse("2027-02-01T00:00:00Z");
  assert.equal(shutdownTitle(chain(), "en", after), "Cyber has shut down: how to recover funds");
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
