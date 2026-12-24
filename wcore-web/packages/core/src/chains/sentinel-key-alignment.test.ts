import test from "node:test";
import assert from "node:assert/strict";
import { VERIFIED_LIFECYCLE_REGISTRY, normalizeChainKey } from "@wcore/shared";
import { chainList } from "./index.js";

// Chain Sentinel croise l'exposition par chainKey : une cle du registre qui ne
// correspond pas a la cle reelle du scan rendrait toute exposition invisible.
test("chaque chaine du registre Sentinel scannee par WCORE a la meme cle normalisee", () => {
  const byId = new Map(chainList.map((c) => [String(c.CHAIN?.CHAIN_ID), c]));
  const mismatches: string[] = [];
  for (const rec of VERIFIED_LIFECYCLE_REGISTRY) {
    const scanned = byId.get(String(rec.chainId));
    if (!scanned) continue; // non scannee par WCORE-web : exposition NOT_COVERED, jamais un zero
    if (normalizeChainKey(scanned.key) !== rec.chainKey) mismatches.push(`${rec.chainId}: ${scanned.key} != ${rec.chainKey}`);
  }
  assert.deepEqual(mismatches, []);
});

test("la couverture des scans pour le registre est explicite", () => {
  const ids = new Set(chainList.map((c) => String(c.CHAIN?.CHAIN_ID)));
  const scanned = VERIFIED_LIFECYCLE_REGISTRY.filter((r) => ids.has(String(r.chainId))).map((r) => r.chainKey).sort();
  // Etat au 2026-12-09 : Cronos zkEVM (388), Blast (81457) et Sophon (50104) ne sont pas scannees par WCORE-web.
  // Zilliqa EVM (32769) ajoutee le 09/12 avec sa fiche (hard fork final du 18/12).
  // Cyber (7560) ajoutee le 12/12 avec sa fiche (fin de Cyber L2).
  // Harmony (1666600000) ajoutee le 22/12 avec sa fiche (arretee depuis le 10/09).
  // Stride (stride-1, identifiant Cosmos en texte), BOB (60808) et Fantom (250) ajoutees le 23/12 avec leur fiche.
  // EDU Chain (41923) ajoutee le 24/12 avec sa fiche (fermee le 23/12).
  // Scroll (534352) et Boba (288) ajoutees le 24/12 avec leur fiche.
  assert.deepEqual(scanned, ["abstract", "bob", "boba", "cyber", "edu_chain", "fantom", "forma", "gravity", "harmony", "iota_evm", "kiteai", "lisk", "neon", "scroll", "stride", "zetachain", "zilliqa_evm", "zklinknova"]);
});
