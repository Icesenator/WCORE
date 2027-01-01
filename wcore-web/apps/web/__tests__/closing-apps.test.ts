import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ClosingApps } from "../app/sentinel/ClosingApps";
import { CLOSING_APPS, closingDateLabel, visibleClosingApps } from "../lib/closing-apps";
import { safeHttpsUrl } from "../lib/admin-sentinel";

const at = (iso: string) => Date.parse(iso);
const names = (iso: string) => visibleClosingApps(at(iso)).map((x) => x.name);

describe("applications qui ferment", () => {
  test("la plus proche d'abord", () => {
    assert.deepEqual(names("2026-12-25T12:00:00Z"), ["Moola Market", "Velocity", "EnsoFi", "Drake Exchange", "DefiTuna", "Perpl", "Turbos Finance", "Save"]);
  });
  test("avant la date : quoi faire ; après : ce qui reste possible", () => {
    const moola = (iso: string) => visibleClosingApps(at(iso)).find((x) => x.id === "moola")!;
    assert.match(moola("2026-12-26T23:59:00Z").text.fr, /Remboursez/);
    assert.equal(moola("2026-12-26T23:59:00Z").closed, false);
    assert.match(moola("2026-12-27T00:00:00Z").text.fr, /peut maintenant être liquidé/);
    assert.equal(moola("2026-12-27T00:00:00Z").closed, true);
  });
  test("une appli fermée passe après celles qui ferment, puis disparaît au bout de 30 jours", () => {
    assert.equal(names("2026-12-28T00:00:00Z").at(-1), "Moola Market");
    assert.ok(names("2027-01-25T00:00:00Z").includes("Moola Market"));
    assert.ok(!names("2027-01-27T00:00:00Z").includes("Moola Market"));
    assert.deepEqual(names("2027-04-01T00:00:00Z"), []);
  });
  test("chaque fiche : date lisible, source https, textes dans les deux langues, identifiant unique", () => {
    assert.equal(new Set(CLOSING_APPS.map((x) => x.id)).size, CLOSING_APPS.length);
    for (const x of CLOSING_APPS) {
      assert.ok(Number.isFinite(at(x.closesAt)) && Number.isFinite(at(x.verifiedAt)), x.id);
      assert.ok(safeHttpsUrl(x.source.url), x.id);
      for (const t of [x.before, x.after, ...(x.midway ? [x.midway.text] : []), ...(x.later ? [x.later.text] : [])]) assert.ok(t.fr.length > 20 && t.en.length > 20, x.id);
    }
    // Relues avant leur date ; seule Moola l'a été après, pour dire ce qui reste possible.
    assert.deepEqual(CLOSING_APPS.filter((x) => at(x.verifiedAt) >= at(x.closesAt)).map((x) => x.id), ["moola"]);
  });
  test("Velocity : le texte suit les étapes annoncées, et rappelle la réclamation DFX des anciens de Drift", () => {
    const velocity = (iso: string) => visibleClosingApps(at(iso)).find((x) => x.id === "velocity")!.text.fr;
    assert.match(velocity("2027-01-07T12:00:00Z"), /entre le 1er et le 7 janvier 2027/);
    assert.match(velocity("2027-01-08T00:00:00Z"), /auraient dû être renvoyés/);
    for (const day of ["2026-12-30T00:00:00Z", "2027-01-02T00:00:00Z", "2027-01-20T00:00:00Z"]) assert.match(velocity(day), /DFX/);
  });
  test("Moola : fermée, le retrait direct passe par la marche à suivre de l'équipe", () => {
    const moola = visibleClosingApps(at("2027-01-01T12:00:00Z")).find((x) => x.id === "moola")!;
    assert.equal(moola.source.url, "https://github.com/moolamarket/moola-v2#readme");
    assert.match(moola.text.fr, /directement/);
    assert.match(moola.text.en, /directly/);
    assert.ok(!/0x[0-9a-f]{6}/i.test(moola.text.fr + moola.text.en), "aucune adresse recopiée");
  });
  test("Perpl, Save et Turbos : visibles et exacts à chaque date annoncée", () => {
    const app = (id: string, iso: string) => visibleClosingApps(at(iso)).find((x) => x.id === id)!;
    // Le 3 janvier, aucune heure d'extinction n'est annoncée : l'application n'est citée que « tant qu'elle répond », avec la page qui prend le relais.
    assert.match(app("perpl", "2027-01-03T12:00:00Z").text.fr, /app\.perpl\.xyz tant que l'application répond.*3 janvier 2027.*dès qu'elle ne répond plus, sur recovery\.perpl\.xyz/);
    assert.match(app("perpl", "2027-01-03T12:00:00Z").text.en, /app\.perpl\.xyz while the app still answers.*January 3, 2027.*once it no longer does, on recovery\.perpl\.xyz/);
    // L'application est éteinte : plus d'historique à télécharger, seule la page de récupération reste.
    for (const t of Object.values(app("perpl", "2027-01-04T00:00:00Z").text)) { assert.match(t, /recovery\.perpl\.xyz/); assert.doesNotMatch(t, /app\.perpl\.xyz|historique|history/); }
    assert.equal(app("perpl", "2027-01-30T23:59:00Z").closed, false);
    assert.equal(app("perpl", "2027-01-31T00:00:00Z").closed, true);
    assert.match(app("save", "2027-01-11T23:59:00Z").text.fr, /remboursez-les avant le 12 janvier 2027/);
    for (const day of ["2027-01-12T00:00:00Z", "2027-02-12T00:00:00Z"]) {
      assert.equal(app("save", day).closed, false);
      assert.match(app("save", day).text.fr, /1er mars 2027/);
      assert.doesNotMatch(app("save", day).text.fr, /remboursez-les avant/);
      assert.doesNotMatch(app("save", day).text.en, /repay them before/);
      // Un emprunt encore ouvert ce jour-là se rembourse toujours : aucune heure de fermeture n'est annoncée.
      assert.match(app("save", day).text.fr, /12 janvier est arrivée.*remboursez-le sans attendre/);
      assert.match(app("save", day).text.en, /January 12 deadline has been reached.*repay it without waiting/);
    }
    assert.match(app("save", "2027-03-01T00:00:00Z").text.fr, /directement sur la blockchain/);
    assert.equal(app("turbos", "2027-02-25T00:00:00Z").closed, false);
    assert.equal(app("turbos", "2027-02-26T00:00:00Z").closed, true);
  });
  test("jour de fermeture annoncé sans heure : rien n'est dit passé, le site ou l'application reste à essayer", () => {
    for (const x of CLOSING_APPS.filter((y) => y.approximate && y.id !== "moola")) {
      const day = visibleClosingApps(at(x.closesAt) + 12 * 3_600_000).find((y) => y.id === x.id)!.text;
      assert.match(day.fr, /est arrivée\. Si .* répond encore, retirez/, x.id);
      assert.match(day.en, /has been reached\. If .* still answers, withdraw/, x.id);
    }
    assert.match(visibleClosingApps(at("2027-03-01T12:00:00Z")).find((x) => x.id === "save")!.text.en, /directly onchain/);
  });
  test("quand l'équipe annonce le jour de la fermeture, le libellé dit « le », pas « avant le »", () => {
    for (const [id, day] of [["perpl", "2027-01-31"], ["turbos", "2027-02-26"], ["save", "2027-03-01"]] as const) {
      const app = visibleClosingApps(at(day) + 12 * 3_600_000).find((x) => x.id === id)!;
      assert.equal(closingDateLabel(app, "fr"), `le ${day} (heure non annoncée)`);
      assert.equal(closingDateLabel(app, "en"), `on ${day} (time not announced)`);
      // Le jour même, le texte donne encore l'adresse où retirer ; avant, aucun texte ne fait croire que la veille est le dernier jour.
      const site = { perpl: "recovery.perpl.xyz", turbos: "app.turbos.finance", save: "save.finance" }[id];
      for (const text of Object.values(app.text)) assert.ok(text.includes(site), id);
      const early = [app.before, ...(app.midway ? [app.midway.text] : [])];
      const [fr, en] = { perpl: [/avant[^.;]*31 janvier/, /before[^.;]*January 31/], turbos: [/avant[^.;]*26 février/, /before[^.;]*February 26/], save: [/avant[^.;]*1er mars/, /before[^.;]*March 1/] }[id];
      for (const text of early) { assert.doesNotMatch(text.fr, fr!, id); assert.doesNotMatch(text.en, en!, id); }
    }
  });
  test("une date sans heure est une limite, jamais « vers le »", () => {
    const [moola, velocity] = visibleClosingApps(at("2026-12-25T12:00:00Z"));
    assert.equal(closingDateLabel(moola!, "fr"), "avant le 2026-12-27 (heure non annoncée)");
    assert.equal(closingDateLabel(moola!, "en"), "before 2026-12-27 (time not announced)");
    assert.equal(closingDateLabel(velocity!, "fr"), "2026-12-31 00:00 UTC");
  });
  test("rien dans la page préparée d'avance : le compte à rebours y serait figé", () => {
    assert.equal(renderToStaticMarkup(createElement(ClosingApps, { lang: "fr", now: at("2026-12-25T12:00:00Z") })), "");
  });
  test("date passée sans consigne de l'équipe : essayer encore de retirer", () => {
    const shown = visibleClosingApps(at("2026-12-31T15:00:00Z")).filter((x) => ["ensofi", "drake", "defituna"].includes(x.id));
    assert.equal(shown.length, 3);
    for (const x of shown) { assert.match(x.text.fr, /Si l'application répond encore, retirez vos fonds sans attendre/); assert.match(x.text.en, /If the app still answers, withdraw without waiting/); }
  });
  test("la page Sentinel affiche la section", () => {
    const src = readFileSync(new URL("../app/sentinel/SentinelClient.tsx", import.meta.url), "utf8");
    assert.match(src, /<ClosingApps lang=\{lang === "fr" \? "fr" : "en"\} now=\{now\} \/>/);
  });
});
