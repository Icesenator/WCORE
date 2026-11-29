import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { parseMarketCapResponse, type MarketCapRow } from "../app/cmc/market-cap";
import {
  animationDone, bubbleColor, bubbleFill, isDarkLogo, bubbleGlow, bubbleSymbolSize, bubbleKey, formatBubblePrice, bubbleMetric, bubblesSettled, computeRadii, createBubbles, formatChange, frameDue, selectBubbleRows, stepBubbles,
  type Bubble, type BubblePeriod,
} from "../lib/market-bubbles";

const row = (rank: number, cap: number | null, changes?: MarketCapRow["changes"]): MarketCapRow =>
  ({ rank, symbol: `S${rank}`, name: `Asset ${rank}`, priceEur: 1, marketCapEur: cap, ...(changes !== undefined ? { changes } : {}) });

describe("parseMarketCapResponse accepte les variations", () => {
  const base = { ok: true, generatedAt: "2026-11-10T08:00:00.000Z", rows: [] as unknown[] };
  test("lignes avec variations, nulles ou absentes", () => {
    const res = parseMarketCapResponse({ ...base, rows: [
      { rank: 1, symbol: "BTC", name: "Bitcoin", priceEur: 1, marketCapEur: 2, changes: { h1: 0.1, d1: -2, w1: null, m1: 5 } },
      { rank: 2, symbol: "ETH", name: "Ether", priceEur: 1, marketCapEur: 2, changes: null },
      { rank: 3, symbol: "SOL", name: "Solana", priceEur: 1, marketCapEur: 2 },
    ] });
    assert.equal(res.rows.length, 3);
  });
  test("refuse une variation non numérique", () => {
    assert.throws(() => parseMarketCapResponse({ ...base, rows: [{ rank: 1, symbol: "BTC", name: "Bitcoin", priceEur: 1, marketCapEur: 2, changes: { h1: "x", d1: null, w1: null, m1: null } }] }));
  });
});

describe("sélection et mesure", () => {
  test("garde les N premiers rangs ayant une capitalisation positive", () => {
    const rows = [row(3, 10), row(1, 50), row(2, null), row(4, 0), row(5, 5)];
    assert.deepEqual(selectBubbleRows(rows, 2).map((r) => r.rank), [1, 3]);
  });
  test("mode variation : valeur absolue de la période, null si inconnue", () => {
    const r = row(1, 100, { h1: -3, d1: 2, w1: null, m1: 8 });
    assert.equal(bubbleMetric(r, "change", "h1"), 3);
    assert.equal(bubbleMetric(r, "change", "w1"), null);
    assert.equal(bubbleMetric(row(2, 100), "change", "d1"), null);
  });
  test("mode capitalisation", () => {
    assert.equal(bubbleMetric(row(1, 100), "marketcap", "d1"), 100);
  });
});

describe("tailles et couleurs", () => {
  test("les rayons croissent avec la valeur et remplissent une part bornée de la surface", () => {
    const radii = computeRadii([1, 4, 16, null], 1000, 600, { fill: 0.5, minRadius: 8 });
    assert.ok(radii[0]! < radii[1]! && radii[1]! < radii[2]!);
    assert.equal(radii[3], 8, "une valeur inconnue prend le rayon minimal");
    const area = radii.reduce((s, r) => s + Math.PI * r * r, 0);
    assert.ok(area <= 1000 * 600 * 0.55, `surface ${area}`);
  });
  test("rayon maximal borné pour qu'une bulle géante ne remplisse pas l'écran", () => {
    const radii = computeRadii([1e12, 1, 1], 1000, 600, { fill: 0.5, minRadius: 8, maxRadiusRatio: 0.2 });
    assert.ok(radii[0]! <= 600 * 0.2 + 1e-9);
  });
  test("vert en hausse, rouge en baisse, gris inconnu ; intensité croissante", () => {
    assert.match(bubbleColor(5), /^rgba\(22, 163, 74,/);
    assert.match(bubbleColor(-5), /^rgba\(220, 38, 38,/);
    assert.match(bubbleColor(null), /^rgba\(113, 113, 122,/);
    const alpha = (c: string) => Number(c.match(/,\s*([0-9.]+)\)$/)![1]);
    assert.ok(alpha(bubbleColor(20)) > alpha(bubbleColor(1)));
  });
  test("formatChange : signe et unité, tiret si inconnu", () => {
    assert.equal(formatChange(3.456), "+3.5%");
    assert.equal(formatChange(-0.04), "-0.0%");
    assert.equal(formatChange(null), "—");
  });
});

describe("lisibilité", () => {
  test("intérieur sombre quelle que soit la variation, halo plus fort pour une grosse variation", () => {
    const lum = (c: string) => { const [r, g, b] = c.match(/\d+/g)!.map(Number); return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!; };
    for (const ch of [-30, -1, 0, 1, 30, null]) assert.ok(lum(bubbleGlow(ch).core) < 40, `cœur sombre pour ${ch}`);
    assert.ok(bubbleGlow(20).glow > bubbleGlow(1).glow);
    assert.ok(bubbleGlow(-20).glow > bubbleGlow(-1).glow);
    assert.match(bubbleGlow(5).rim, /^rgba\(34, 197, 94,/);
    assert.match(bubbleGlow(-5).rim, /^rgba\(239, 68, 68,/);
  });
  test("le symbole grandit avec la bulle bien au-delà de l'ancien plafond de 26 px", () => {
    assert.equal(bubbleSymbolSize(10), 9);
    assert.ok(bubbleSymbolSize(120) > 50);
    assert.ok(bubbleSymbolSize(400) <= 72);
  });
});

describe("simulation", () => {
  const two = (): Bubble[] => [
    { id: "a", x: 100, y: 100, vx: 0, vy: 0, r: 30 },
    { id: "b", x: 110, y: 100, vx: 0, vy: 0, r: 30 },
  ];
  test("deux bulles qui se chevauchent s'écartent", () => {
    const b = two();
    for (let i = 0; i < 60; i++) stepBubbles(b, 400, 300);
    const d = Math.hypot(b[0]!.x - b[1]!.x, b[0]!.y - b[1]!.y);
    assert.ok(d >= 59, `distance ${d}`);
  });
  test("sans dérive, 100 bulles serrées finissent immobiles : l'animation peut s'arrêter", () => {
    const radii = computeRadii(Array.from({ length: 100 }, (_, i) => 100 - i), 900, 600, { fill: 0.64, minRadius: 10 });
    const rows = Array.from({ length: 100 }, (_, i) => row(i + 1, 1000 - i));
    let seed = 1;
    const b = createBubbles(rows, radii, 900, 600, [], () => ((seed = (seed * 16807) % 2147483647) / 2147483647));
    for (let i = 0; i < 240; i++) stepBubbles(b, 900, 600, { time: i * 33 });
    assert.equal(bubblesSettled(b), false, "pendant la dérive les bulles bougent");
    let steps = 0;
    while (!bubblesSettled(b) && steps < 600) { stepBubbles(b, 900, 600); steps++; }
    assert.ok(bubblesSettled(b), `immobiles après ${steps} pas`);
    assert.ok(steps < 600);
  });
  test("fenêtre trop petite pour 500 bulles : le mouvement ne s'éteint pas, l'arrêt borné fige quand même l'image", () => {
    const radii = computeRadii(Array.from({ length: 500 }, (_, i) => 500 - i), 320, 200, { fill: 0.68, minRadius: 6 });
    let seed = 1;
    const b = createBubbles(Array.from({ length: 500 }, (_, i) => row(i + 1, 1000 - i)), radii, 320, 200, [], () => ((seed = (seed * 16807) % 2147483647) / 2147483647));
    const driftUntil = 6000, settleBy = driftUntil + 4000;
    let t = 0, stoppedAt = -1;
    for (; t < 20000; t += 33) {
      stepBubbles(b, 320, 200, t < driftUntil ? { time: t } : {});
      if (animationDone({ now: t, driftUntil, settleBy, dragging: false, settled: t >= driftUntil && bubblesSettled(b) })) { stoppedAt = t; break; }
    }
    assert.ok(stoppedAt >= driftUntil && stoppedAt <= settleBy + 33, `arrêt à ${stoppedAt} ms`);
  });
  test("500 bulles : la séparation par grille ne laisse pas de chevauchement notable", () => {
    const radii = computeRadii(Array.from({ length: 500 }, (_, i) => 500 - i), 1600, 900, { fill: 0.68, minRadius: 6 });
    let seed = 7;
    const b = createBubbles(Array.from({ length: 500 }, (_, i) => row(i + 1, 1000 - i)), radii, 1600, 900, [], () => ((seed = (seed * 16807) % 2147483647) / 2147483647));
    for (let i = 0; i < 300; i++) stepBubbles(b, 1600, 900);
    let worst = 0;
    for (let i = 0; i < b.length; i++) for (let j = i + 1; j < b.length; j++) {
      const o = b[i]!.r + b[j]!.r - Math.hypot(b[i]!.x - b[j]!.x, b[i]!.y - b[j]!.y);
      if (o > worst) worst = o;
    }
    assert.ok(worst < 1.5, `chevauchement maximal ${worst.toFixed(2)} px`);
  });
  test("jamais d'arrêt pendant un glisser ou la dérive", () => {
    assert.equal(animationDone({ now: 99999, driftUntil: 0, settleBy: 0, dragging: true, settled: true }), false);
    assert.equal(animationDone({ now: 100, driftUntil: 6000, settleBy: 10000, dragging: false, settled: true }), false);
    assert.equal(animationDone({ now: 7000, driftUntil: 6000, settleBy: 10000, dragging: false, settled: true }), true);
  });
  test("cadence plafonnée à 30 images/s", () => {
    assert.equal(frameDue(1000, 1000 - 16.7, 30), false);
    assert.equal(frameDue(1000, 1000 - 33.3, 30), true);
    let drawn = 0, last = -Infinity;
    for (let t = 0; t < 1000; t += 1000 / 144) if (frameDue(t, last, 30)) { drawn++; last = t; }
    assert.ok(drawn <= 31 && drawn >= 25, `${drawn} images en 1 s sur un écran 144 Hz`);
  });
  test("les bulles restent dans le cadre", () => {
    const b: Bubble[] = [{ id: "a", x: -50, y: 900, vx: -40, vy: 40, r: 20 }];
    for (let i = 0; i < 30; i++) stepBubbles(b, 400, 300);
    assert.ok(b[0]!.x >= 20 && b[0]!.x <= 380 && b[0]!.y >= 20 && b[0]!.y <= 280);
  });
  test("createBubbles conserve la position d'une bulle déjà présente (pas de saut au rafraîchissement)", () => {
    const prev: Bubble[] = [{ id: bubbleKey(row(1, 100)), x: 42, y: 24, vx: 0, vy: 0, r: 10 }];
    const next = createBubbles([row(1, 100), row(2, 50)], [30, 20], 400, 300, prev, () => 0.5);
    assert.equal(next[0]!.x, 42);
    assert.equal(next[0]!.r, 30);
    assert.equal(next.length, 2);
  });
  test("périodes acceptées", () => {
    const periods: BubblePeriod[] = ["h1", "d1", "w1", "m1"];
    assert.equal(periods.length, 4);
  });
});

test("isStablecoinRow hides pegged stablecoins only", async () => {
  const { isStablecoinRow } = await import("../lib/market-bubbles");
  const row = (symbol: string, priceEur: number | null) => ({ rank: 1, symbol, name: symbol, priceEur, marketCapEur: 1 }) as never;
  assert.equal(isStablecoinRow(row("USDT", 0.86)), true);
  assert.equal(isStablecoinRow(row("eurc", 1)), true);
  assert.equal(isStablecoinRow(row("USDC", 0.0013)), false, "un homonyme loin de la parité reste visible");
  assert.equal(isStablecoinRow(row("XAUT", 3500)), false);
  assert.equal(isStablecoinRow(row("BTC", 60000)), false);
});

test("sharpLogoUrl asks for a larger logo only when the bubble needs it", async () => {
  const { sharpLogoUrl } = await import("../lib/market-bubbles");
  const cmc = "https://s2.coinmarketcap.com/static/img/coins/64x64/1.png";
  const stock = "https://companiesmarketcap.com/img/company-logos/64/AAPL.png";
  assert.equal(sharpLogoUrl(cmc, 40), cmc);
  assert.equal(sharpLogoUrl(cmc, 100), "https://s2.coinmarketcap.com/static/img/coins/128x128/1.png");
  assert.equal(sharpLogoUrl(cmc, 180), "https://s2.coinmarketcap.com/static/img/coins/200x200/1.png");
  assert.equal(sharpLogoUrl(stock, 100), "https://companiesmarketcap.com/img/company-logos/128/AAPL.png");
  assert.equal(sharpLogoUrl(stock, 300), "https://companiesmarketcap.com/img/company-logos/256/AAPL.png");
  assert.equal(sharpLogoUrl("https://example.org/logo.png", 300), "https://example.org/logo.png");
});

test("two assets sharing a symbol get distinct bubbles", async () => {
  const { bubbleKey, createBubbles } = await import("../lib/market-bubbles");
  const btc = { rank: 1, symbol: "BTC", name: "Bitcoin", priceEur: 60000, marketCapEur: 1e12, logoUrl: "https://s2.coinmarketcap.com/static/img/coins/64x64/1.png" } as never;
  const fake = { rank: 900, symbol: "BTC", name: "Bitcoin", priceEur: 0.01, marketCapEur: 1e6, logoUrl: "https://s2.coinmarketcap.com/static/img/coins/64x64/31337.png" } as never;
  const noLogo = { rank: 901, symbol: "BTC", name: "BTC Clone", priceEur: 1, marketCapEur: 1e5 } as never;
  const keys = [btc, fake, noLogo].map(bubbleKey);
  assert.equal(new Set(keys).size, 3);
  const bubbles = createBubbles([btc, fake, noLogo], [10, 10, 10], 400, 300, [], () => 0.5);
  assert.deepEqual(bubbles.map((b) => b.id), keys);
  // Une bulle deja affichee garde sa place au rafraichissement.
  bubbles[0]!.x = 123;
  assert.equal(createBubbles([btc], [10], 400, 300, bubbles)[0]!.x, 123);
});

test("freshnessNote gives a full date and reports a stale snapshot even after a successful reload", async () => {
  const { freshnessNote } = await import("../lib/market-bubbles");
  const fresh = freshnessNote("2026-11-10T21:18:00.000Z", false, false);
  assert.match(fresh.when, /Nov/, "the day is always shown, not just the time");
  assert.deepEqual(fresh.warnings, []);
  assert.deepEqual(freshnessNote("2026-11-10T21:18:00.000Z", true, false).warnings, ["stale data"]);
  assert.deepEqual(freshnessNote("2026-11-10T21:18:00.000Z", true, true).warnings, ["stale data", "reload failed"]);
  assert.equal(freshnessNote("not a date", false, false).when, "unknown time");
});

describe("formatBubblePrice", () => {
  test("les décimales suivent l'ordre de grandeur", () => {
    assert.equal(formatBubblePrice(58438.56), "€58,439");
    assert.equal(formatBubblePrice(2312.4), "€2,312");
    assert.equal(formatBubblePrice(148.2), "€148.20");
    assert.equal(formatBubblePrice(1), "€1.00");
    assert.equal(formatBubblePrice(0.0845), "€0.0845");
    assert.equal(formatBubblePrice(0.000012), "€0.000012");
    assert.equal(formatBubblePrice(0.0000004), "<€0.000001");
  });
  test("rien pour un prix absent, nul, négatif ou non fini", () => {
    for (const v of [null, undefined, 0, -3, NaN, Infinity]) assert.equal(formatBubblePrice(v as never), null);
  });
  test("reste court : jamais plus de 12 caractères pour un prix usuel", () => {
    for (const v of [0.5, 3.1415, 99.99, 999.5, 12345.67, 987654.3]) assert.ok((formatBubblePrice(v) ?? "").length <= 12, String(v));
  });
});

describe("bubbleFill : le cadre est mieux exploite sans chevauchement", () => {
  // Deux jeux de valeurs comme ceux du client : capitalisation^0,6 (loi de Zipf) et |variation| (queue exponentielle).
  // Budget de physique du client a l'affichage : 240 pas. Cadres entre le plancher du client et une grande popup.
  const cap = (n: number) => Array.from({ length: n }, (_, i) => (1e12 * Math.pow(i + 1, -1.1)) ** 0.6);
  const chg = (n: number, rnd: () => number) => Array.from({ length: n }, () => -Math.log(1 - rnd()) * 3 + 0.05);
  const place = (values: number[], w: number, h: number, rnd: () => number) => {
    const n = values.length;
    const radii = computeRadii(values, w, h, { fill: bubbleFill(n), minRadius: n > 200 ? 6 : 10 });
    const bubbles = createBubbles(values.map((_, i) => row(i + 1, 1)), radii, w, h, [], rnd);
    for (let i = 0; i < 240; i++) stepBubbles(bubbles, w, h, { passes: 3 });
    let overlap = 0;
    for (let i = 0; i < bubbles.length; i++) for (let j = i + 1; j < bubbles.length; j++) {
      const d = Math.hypot(bubbles[i]!.x - bubbles[j]!.x, bubbles[i]!.y - bubbles[j]!.y);
      overlap += Math.max(0, bubbles[i]!.r + bubbles[j]!.r - d);
    }
    return { overlap, coverage: bubbles.reduce((s, b) => s + Math.PI * b.r * b.r, 0) / (w * h) };
  };
  const lcg = () => { let seed = 11; return () => (seed = (seed * 16807) % 2147483647) / 2147483647; };
  for (const [w, h] of [[320, 380], [530, 500], [1600, 950]] as const) {
    for (const n of [50, 100, 200, 500]) {
      for (const mode of ["cap", "chg"] as const) {
        test(`${w}x${h}, ${n} bulles, ${mode} : couverture >= 64 % et chevauchement cumule < 12 px`, () => {
          const rnd = lcg();
          const { overlap, coverage } = place(mode === "cap" ? cap(n) : chg(n, rnd), w, h, rnd);
          assert.ok(coverage >= 0.64, `couverture ${(coverage * 100).toFixed(0)} %`);
          assert.ok(overlap < 12, `chevauchement cumule ${overlap.toFixed(1)} px`);
        });
      }
    }
  }
  test("la cible verrouillee par tranche de nombre de bulles", () => {
    for (const n of [1, 50, 99]) assert.equal(bubbleFill(n), 0.72, String(n));
    for (const n of [100, 150, 200]) assert.equal(bubbleFill(n), 0.8, String(n));
    for (const n of [201, 500, 5000]) assert.equal(bubbleFill(n), 0.76, String(n));
  });
});
describe("isDarkLogo : seuls les logos sombres recoivent un contour", () => {
  // Grille 24x24 uniforme d'une couleur donnee (alpha 255), ou partiellement transparente.
  const grid = (r: number, g: number, b: number, opaqueShare = 1) =>
    Array.from({ length: 24 * 24 }, (_, i) => (i < 24 * 24 * opaqueShare ? [r, g, b, 255] : [0, 0, 0, 0])).flat();
  test("noir, bleu marine, gris tres sombre : sombres", () => {
    assert.equal(isDarkLogo(grid(0, 0, 0)), true);
    assert.equal(isDarkLogo(grid(15, 30, 90)), true);
    assert.equal(isDarkLogo(grid(40, 40, 40, 0.3)), true);
  });
  test("couleurs vives, blanc, orange : pas sombres", () => {
    assert.equal(isDarkLogo(grid(247, 147, 26)), false); // orange bitcoin
    assert.equal(isDarkLogo(grid(220, 40, 40)), false);
    assert.equal(isDarkLogo(grid(60, 120, 255)), false);
    assert.equal(isDarkLogo(grid(255, 255, 255)), false);
  });
  test("logo vide ou presque transparent : pas juge sombre", () => {
    assert.equal(isDarkLogo(grid(0, 0, 0, 0)), false);
    assert.equal(isDarkLogo(grid(0, 0, 0, 0.01)), false);
    assert.equal(isDarkLogo([]), false);
  });
  test("une marque noire sur fond transparent (peu de pixels mais visibles) est sombre", () => {
    assert.equal(isDarkLogo(grid(0, 0, 0, 0.2)), true);
  });
});
