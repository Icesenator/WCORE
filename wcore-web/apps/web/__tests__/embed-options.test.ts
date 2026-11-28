import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { parseEmbedOptions } from "../lib/embed-options";

describe("parseEmbedOptions", () => {
  test("accepte les valeurs de la liste blanche", () => {
    assert.deepEqual(parseEmbedOptions("crypto", { top: "200", period: "w1" }), { count: 200, period: "w1" });
    assert.deepEqual(parseEmbedOptions("stock", { top: "50" }), { count: 50 });
  });
  test("ignore tout le reste (defaut conserve)", () => {
    for (const top of ["0", "75", "1000", "-50", "50.0", "050", "abc", "", "1e2", ["50", "100"], undefined]) {
      assert.equal(parseEmbedOptions("crypto", { top }).count, undefined, String(top));
    }
    for (const period of ["h2", "H1", "d1 ", "", ["d1", "w1"], undefined]) {
      assert.equal(parseEmbedOptions("crypto", { period }).period, undefined, String(period));
    }
  });
  test("la periode horaire n'existe pas pour les actions", () => {
    assert.equal(parseEmbedOptions("stock", { period: "h1" }).period, undefined);
    assert.equal(parseEmbedOptions("crypto", { period: "h1" }).period, "h1");
  });
});
