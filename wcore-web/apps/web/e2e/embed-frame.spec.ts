import { test, expect } from "@playwright/test";

// Pages Bubbles integrables (cadrables par Apps Script) : en-tetes reels du build standalone, aucune navigation
// possible depuis le cadre, aucun appel de session. Voir lib/security-headers.mjs et lib/bare-routes.ts.

const EMBEDS = ["/cmc/crypto/bubbles/embed", "/cmc/stocks/bubbles/embed"];
const POPUPS = ["/cmc/crypto/bubbles/popup", "/cmc/stocks/bubbles/popup"];
const FRAME_ANCESTORS = "frame-ancestors https://script.google.com https://*.googleusercontent.com";

// Instantane de marche VALIDE (parseMarketCapResponse) : de vraies bulles s'affichent, aucun message d'erreur ne decale le canvas.
const SNAPSHOT = {
  ok: true,
  generatedAt: new Date().toISOString(),
  stale: false,
  rows: ["AAA", "BBB", "CCC", "DDD", "EEE", "FFF"].map((s, i) => ({
    rank: i + 1, symbol: s, name: `Asset ${s}`, priceEur: 10 + i, marketCapEur: (6 - i) * 1e9,
    changes: { h1: 0.5 - i * 0.2, d1: 1.2 - i * 0.5, w1: 3 - i, m1: 5 - i * 2 },
  })),
};
// Liste d'AUTORISATION des requetes d'une page embed : le document, les fichiers statiques de l'origine et
// l'instantane de marche (/api/cmc/, simule ici). Toute autre requete, meme vers l'origine, est un ecart.
// Bundles du build, favicon et logos de public/ : rien d'autre, meme avec une extension d'image.
const STATIC_FILE = /^\/(_next\/static\/|(favicon|icon|apple-icon)[\w.-]*\.(ico|svg|png)$|(chains|cex)\/[\w.-]+\.(png|svg|ico|webp|jpe?g)$)/;
const LOCAL_HOSTS = ["127.0.0.1", "localhost"];
const embedRequestAllowed = (raw: string, origin: string, path: string) => {
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol === "data:" || u.protocol === "blob:") return true;
  // L'instantane vient de l'API : meme origine, ou l'API locale du banc d'essai (autre port).
  if (u.pathname.startsWith("/api/cmc/")) return u.origin === origin || LOCAL_HOSTS.includes(u.hostname);
  return u.origin === origin && (u.pathname === path || STATIC_FILE.test(u.pathname));
};

const stubMarket = async (page: import("@playwright/test").Page) =>
  page.route((url) => url.pathname.startsWith("/api/cmc/"), (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(SNAPSHOT) }));

test.describe("Bubbles embed : en-tetes de cadrage", () => {
  for (const p of EMBEDS) {
    test(`${p} est cadrable par Apps Script seulement, sans X-Frame-Options`, async ({ request }) => {
      const res = await request.get(p);
      expect(res.status()).toBe(200);
      expect(res.headers()["x-frame-options"]).toBeUndefined();
      expect(res.headers()["content-security-policy"]).toContain(FRAME_ANCESTORS);
      expect(res.headers()["content-security-policy"]).not.toContain("frame-ancestors 'none'");
      // UNE SEULE directive frame-ancestors, exactement les deux hotes autorises (pas de seconde CSP qui s'intersecte).
      const csp = res.headers()["content-security-policy"] ?? "";
      expect(csp.match(/frame-ancestors/g)?.length).toBe(1);
      expect(csp).toContain("frame-ancestors https://script.google.com https://*.googleusercontent.com;");
      // HTML BRUT, avant toute hydratation : aucun lien (la garde est dans des composants clients, le serveur doit deja
      // rendre la page nue), aucun menu.
      const html = await res.text();
      expect(/<a[\s>]/i.test(html), "aucun <a> dans le HTML initial").toBe(false);
      expect(/<(nav|aside)[\s>]/i.test(html), "aucun menu dans le HTML initial").toBe(false);
    });
  }

  for (const p of POPUPS) {
    test(`${p} reste interdite au cadrage`, async ({ request }) => {
      const res = await request.get(p);
      expect(res.status()).toBe(200);
      expect(res.headers()["x-frame-options"]).toBe("DENY");
      expect(res.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
    });
  }

  test("une page ordinaire reste interdite au cadrage", async ({ request }) => {
    const res = await request.get("/");
    expect(res.headers()["x-frame-options"]).toBe("DENY");
    expect(res.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
  });

  test("un prefixe ou un suffixe d'une route embed n'est pas cadrable", async ({ request }) => {
    for (const p of ["/cmc/crypto/bubbles/embedx", "/cmc/crypto/bubbles/embed/extra", "/x/cmc/crypto/bubbles/embed"]) {
      const res = await request.get(p, { maxRedirects: 0 });
      expect(res.headers()["x-frame-options"], p).toBe("DENY");
    }
  });

  test("une variante de casse est une 404 interdite au cadrage (casse respectee)", async ({ request }) => {
    for (const p of ["/CMC/crypto/bubbles/EMBED", "/cmc/stocks/Bubbles/embed"]) {
      const res = await request.get(p, { maxRedirects: 0 });
      expect(res.status(), p).toBe(404);
      expect(res.headers()["x-frame-options"], p).toBe("DENY");
      expect(res.headers()["content-security-policy"], p).toContain("frame-ancestors 'none'");
    }
  });

  test("le slash final redirige (308) vers la route canonique", async ({ request }) => {
    const res = await request.get("/cmc/crypto/bubbles/embed/", { maxRedirects: 0 });
    expect(res.status()).toBe(308);
    expect(new URL(res.headers()["location"] ?? "", "http://localhost:3000").pathname).toBe("/cmc/crypto/bubbles/embed");
  });
});

test.describe("Bubbles embed : options d'URL (valeurs initiales)", () => {
  const pressed = (html: string, group: string, label: string) =>
    new RegExp(`aria-label="${group}"[\\s\\S]*?<button[^>]*aria-pressed="true"[^>]*>${label}<`).test(html);

  test("?top et ?period valides sont appliques des le HTML initial", async ({ request }) => {
    const html = await (await request.get("/cmc/crypto/bubbles/embed?top=200&period=w1")).text();
    expect(pressed(html, "Top", "200")).toBe(true);
    expect(pressed(html, "Period", "Week")).toBe(true);
    const stocks = await (await request.get("/cmc/stocks/bubbles/embed?top=50")).text();
    expect(pressed(stocks, "Top", "50")).toBe(true);
  });

  test("valeurs invalides ou repetees : defauts conserves", async ({ request }) => {
    for (const q of ["?top=75", "?top=050", "?top=100&top=500", "?top=%3Cscript%3E", "?period=h2"]) {
      const html = await (await request.get(`/cmc/crypto/bubbles/embed${q}`)).text();
      expect(pressed(html, "Top", "100"), q).toBe(true);
      expect(pressed(html, "Period", "Day"), q).toBe(true);
    }
    const stocks = await (await request.get("/cmc/stocks/bubbles/embed?period=h1")).text();
    expect(pressed(stocks, "Period", "Day")).toBe(true);
  });

  test("les en-tetes de cadrage restent identiques avec une requete", async ({ request }) => {
    for (const q of ["?top=500", "?top=%3Cscript%3E&period=../x", "?top=1&top=2&frame-ancestors=*"]) {
      for (const p of EMBEDS) {
        const res = await request.get(`${p}${q}`);
        expect(res.status(), `${p}${q}`).toBe(200);
        expect(res.headers()["x-frame-options"], `${p}${q}`).toBeUndefined();
        const csp = res.headers()["content-security-policy"] ?? "";
        expect(csp.match(/frame-ancestors/g)?.length, `${p}${q}`).toBe(1);
        expect(csp).toContain("frame-ancestors https://script.google.com https://*.googleusercontent.com;");
      }
    }
  });
});

test.describe("Bubbles embed : aucune navigation ni appel de session depuis le cadre", () => {
  for (const p of EMBEDS) {
    test(`${p} : pas de menu, pas de lien, pas d'appel de session`, async ({ page, baseURL }) => {
      const origin = new URL(baseURL ?? "http://localhost:3000").origin;
      const offList: string[] = [];
      page.on("request", (req) => { if (!embedRequestAllowed(req.url(), origin, p)) offList.push(req.url()); });
      const sessionCalls: string[] = [];
      page.on("request", (req) => {
        // Session de compte, ou service de connexion de portefeuille (WalletConnect) : rien de tout cela dans un cadre tiers.
        if (/\/api\/(auth|me|notifications|profile|wallets|scan)\b|walletconnect\.(com|org)/.test(req.url())) sessionCalls.push(req.url());
      });
      // Instantane valide : de VRAIES bulles sont affichees pendant la verification (aucun lien dans cet etat non plus).
      await stubMarket(page);
      await page.addInitScript(() => localStorage.setItem("wcore_address", "0x1234567890123456789012345678901234567890"));

      // Le module Wagmi est importe statiquement par le fournisseur (il n'est pas monte ici) : on verifie qu'il
      // n'en resulte AUCUNE connexion reseau, WebSocket comprise, vers un service de portefeuille.
      const sockets: string[] = [];
      const hosts = new Set<string>();
      page.on("websocket", (ws) => sockets.push(ws.url()));
      page.on("request", (req) => { try { hosts.add(new URL(req.url()).host); } catch { /* data: etc. */ } });

      await page.goto(p);
      await expect(page.locator("main")).toBeVisible();
      await page.waitForLoadState("networkidle");
      await page.waitForTimeout(2500); // laisse le temps a une initialisation differee de se manifester
      expect(await page.locator("a[href]").count()).toBe(0);
      expect(await page.locator("nav, aside").count()).toBe(0);
      expect(sessionCalls).toEqual([]);
      expect(offList, "requetes hors de la liste d'autorisation").toEqual([]);
      expect(sockets).toEqual([]);
      expect([...hosts].filter((h) => /walletconnect|reown|coinbase|cb-w|wc\.org/i.test(h))).toEqual([]);
    });
  }

  test("une variante de casse renvoie une 404 sans aucun lien", async ({ page }) => {
    await page.goto("/CMC/crypto/bubbles/EMBED");
    await expect(page.getByText("Page not found")).toBeVisible();
    expect(await page.locator("a[href]").count()).toBe(0);
  });
});

test.describe("Bubbles : panneau de commandes", () => {
  for (const p of EMBEDS) {
    test(`${p} : HTML SERVEUR deja replie (bouton Controls present, en-tete masque), sans flash avant hydratation`, async ({ request }) => {
      const html = await (await request.get(p)).text();
      expect(html).toContain('title="Show the controls"');
      expect(/gap-1\.5 hidden/.test(html), "en-tete des commandes masque dans le HTML initial").toBe(true);
    });
  }
  for (const p of POPUPS) {
    test(`${p} : HTML SERVEUR avec commandes ouvertes (inchange)`, async ({ request }) => {
      const html = await (await request.get(p)).text();
      expect(html).not.toContain('title="Show the controls"');
      expect(/gap-1\.5 flex"/.test(html), "en-tete des commandes affiche dans le HTML initial").toBe(true);
    });
  }

  for (const p of EMBEDS) {
    test(`${p} : commandes REPLIEES au chargement, le canvas occupe la hauteur libre, Controls les rouvre`, async ({ page }) => {
      await stubMarket(page); // instantane valide : de vraies bulles, aucun message d'erreur qui decale le canvas
      await page.goto(p);
      await expect(page.locator("main")).toBeVisible();
      await expect(page.getByRole("button", { name: "Collapse" })).toBeHidden();
      const controls = page.getByRole("button", { name: "Controls" });
      await expect(controls).toBeVisible();
      // Le canvas (480 px dans le HTML initial) se redimensionne apres hydratation pour occuper la hauteur libre.
      const canvas = page.locator("canvas").first();
      await expect.poll(async () => (await canvas.boundingBox())?.height ?? 0).toBeGreaterThan(600);
      const before = (await canvas.boundingBox())?.height ?? 0;
      await controls.click();
      await expect(page.getByRole("button", { name: "Collapse" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Controls" })).toBeHidden();
      // A l'ouverture, le canvas se reduit de la hauteur de la rangee de commandes.
      await expect.poll(async () => (await canvas.boundingBox())?.height ?? 0).toBeLessThan(before);
    });
  }

  for (const p of POPUPS) {
    test(`${p} : commandes toujours OUVERTES au chargement (inchange)`, async ({ page }) => {
      await stubMarket(page);
      await page.goto(p);
      await expect(page.locator("main")).toBeVisible();
      await expect(page.getByRole("button", { name: "Collapse" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Controls" })).toBeHidden();
    });
  }
});
