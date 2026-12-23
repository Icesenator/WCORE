// Run: tsx --test apps/api/src/plugins/sentinel-watch.test.ts
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { MemoryCacheStore } from "@wcore/core";
import { runAnnouncementWatch, saveWatchState, keywordSnippets, visibleText, hasNoText, type WatchSource } from "./sentinel-watch.js";
import { runSentinelCheck, SENTINEL_KEYS, type Proposal } from "./sentinel.js";

const NOW = Date.parse("2026-07-01T09:00:00Z");
const SRC: WatchSource[] = [{ chainKey: "moonbeam", url: "https://example.test/news", publisher: "Moonbeam" }];
const page = (items: string[]) => `<html><head><script>var migrate=1</script></head><body><nav>Home</nav>${items.map((i) => `<article>${i}</article>`).join("")}</body></html>`;
const run = async (store: MemoryCacheStore, f: () => Promise<{ status: number; text: string }>, now: number) => { const r = await runAnnouncementWatch(store, f, now, SRC); await saveWatchState(store, r.state); return r; };
const fetchOf = (html: () => string) => async () => ({ status: 200, text: html() });

describe("veille des annonces", () => {
  test("texte visible : ignore scripts et balises", () => {
    assert.equal(visibleText("<script>migrate()</script><p>Hello&nbsp;<b>world</b></p>"), "| Hello world |");
  });

  test("texte visible : un <template> est inerte, sauf s'il porte un composant affiche (shadow root)", () => {
    assert.equal(visibleText(`<p>Hello</p><template id="config">{"seo":"chain shutdown"}</template>`), "| Hello |");
    assert.match(visibleText(`<x-card><template shadowrootmode="open"><p>Chain shutdown</p></template></x-card>`), /Chain shutdown/);
  });

  test("page dessinee par JavaScript : comptee en echec, puis premiere vraie lecture en ligne de base", async () => {
    const store = new MemoryCacheStore();
    let html = `<html><head><title>Aurora</title><script src="/app.js"></script></head><body><div id="root"></div></body></html>`;
    const f = fetchOf(() => html);
    const r = await run(store, f, NOW);
    assert.deepEqual({ checked: r.checked, failed: r.failed }, { checked: 1, failed: 1 });
    html = page(["Migration guide for old users"]);
    assert.equal((await run(store, f, NOW + 3600_000)).proposals.length, 0);
    html = page(["Migration guide for old users", "The network will shut down on August 15"]);
    assert.equal((await run(store, f, NOW + 7200_000)).proposals.length, 1);
  });

  test("passages : mot cle trouve avec son contexte, sans doublon", () => {
    const s = keywordSnippets("Moonbeam network relaunches on Base. All GLMR holders must migrate before July 31. Migrate now.");
    assert.ok(s.length >= 2);
    assert.ok(s.some((x) => /relaunches/i.test(x.snippet)));
  });

  test("premiere lecture = ligne de base : aucune proposition meme si des mots cles sont presents", async () => {
    const store = new MemoryCacheStore();
    const r = await run(store, fetchOf(() => page(["Migration guide for old users"])), NOW);
    assert.deepEqual({ checked: r.checked, failed: r.failed, n: r.proposals.length }, { checked: 1, failed: 0, n: 0 });
  });

  test("anticipation : une annonce de fermeture apparue apres la base cree une proposition a valider", async () => {
    const store = new MemoryCacheStore();
    let items = ["Weekly update: new grants"];
    const f = fetchOf(() => page(items));
    await run(store, f, NOW);
    items = ["Moonbeam strategic update: the network relaunches on Base, GLMR migration closes July 31", ...items];
    const r = await run(store, f, NOW + 3600_000);
    assert.ok(r.proposals.length >= 1);
    const p = r.proposals[0]!;
    assert.equal(p.status, "PENDING_ADMIN_REVIEW");
    assert.equal(p.kind, "ANNOUNCEMENT_KEYWORD");
    assert.equal(p.chainKey, "moonbeam");
    assert.match(p.snippet ?? "", /relaunches on Base/);
    // Pas de nouvelle proposition au passage suivant.
    const again = await run(store, f, NOW + 7200_000);
    assert.equal(again.proposals.length, 0);
  });

  test("echec reseau ou HTTP : compte en echec, aucune proposition, base conservee", async () => {
    const store = new MemoryCacheStore();
    await run(store, fetchOf(() => page(["stable"])), NOW);
    const down = await run(store, async () => { throw new Error("boom"); }, NOW + 1);
    const http = await run(store, async () => ({ status: 503, text: "" }), NOW + 2);
    assert.deepEqual([down.failed, down.proposals.length, http.failed, http.proposals.length], [1, 0, 1, 0]);
  });

  test("integre a la passe Sentinel : la proposition est stockee et comptee", async () => {
    const store = new MemoryCacheStore();
    let items = ["Weekly update"];
    const fetchText = async (url: string) => (url === SRC[0]!.url ? { status: 200, text: page(items) } : { status: 200, text: `stable:${url}` });
    await runSentinelCheck({ store, fetchText, now: () => NOW, watchSources: SRC });
    items = ["The network will sunset on August 15"];
    const r = await runSentinelCheck({ store, fetchText, now: () => NOW + 6 * 3600_000, watchSources: SRC });
    assert.ok((r.health?.proposalsCreated ?? 0) >= 1);
    const props = (await store.get<Proposal[]>(SENTINEL_KEYS.proposals)) || [];
    assert.ok(props.some((p) => p.kind === "ANNOUNCEMENT_KEYWORD" && /sunset/i.test(p.snippet ?? "")));
  });
});

describe("robustesse (relecture PR 182)", () => {
  test("compteurs, dates relatives et nouvel article voisin : aucune fausse proposition", async () => {
    const store = new MemoryCacheStore();
    let n = 3; let head = "";
    const f = fetchOf(() => page([...(head ? [head] : []), `Migration guide for builders 5 min read ${n} days ago, ${n * 100} views`]));
    await run(store, f, NOW);
    n = 9; head = "Brand new unrelated article about grants";
    const r = await run(store, f, NOW + 3600_000);
    assert.equal(r.proposals.length, 0);
  });

  test("plafond : une page coque lue en base puis refonte ne cree pas un flot de propositions", async () => {
    const store = new MemoryCacheStore();
    let items: string[] = [];
    const f = fetchOf(() => page(items));
    await run(store, f, NOW);
    items = Array.from({ length: 20 }, (_, i) => `Item ${"x".repeat(i + 1)} will be deprecated by vendor ${"y".repeat(i * 7)} and shut down`);
    const r = await run(store, f, NOW + 3600_000);
    assert.ok(r.proposals.length >= 1 && r.proposals.length <= 6);
    assert.ok(r.proposals.some((p) => p.id.includes(":watch:more:")), "le surplus est signale par une synthese");
    const again = await run(store, f, NOW + 7200_000);
    assert.equal(again.proposals.length, 0);
  });

  test("mode strict (flux de versions) : « migrate » et « deprecated » ignores, « sunset » retenu", () => {
    const notes = "v1.2 Notes: this release migrates the database and deprecates the old flag. v1.3: the network will sunset on August 15.";
    assert.ok(keywordSnippets(notes).length >= 2, "mode normal : tous les mots");
    const strict = keywordSnippets(notes, true);
    assert.equal(strict.length, 1);
    assert.match(strict[0]!.snippet, /sunset/);
  });

  test("mode strict : depreciation ou retrait annonce pour le reseau lui-meme retenu ; variantes de tiret et « cease all operations »", () => {
    assert.ok(keywordSnippets("The mainnet will be deprecated on August 15. All users must migrate before then.", true).length >= 1);
    assert.ok(keywordSnippets("The L2 rollup is being retired next month.", true).length >= 1);
    assert.equal(keywordSnippets("This release deprecates the --legacy flag.", true).length, 0);
    assert.equal(keywordSnippets("The team will cease all operations in June.", true).length, 1);
    assert.equal(keywordSnippets("The chain reaches end‑of‑life on May 1.", true).length, 1);
    assert.equal(keywordSnippets("Support ends: end of support for v1.", true).length, 1);
  });

  test("mode strict : l'arret d'un programme n'est pas celui du reseau", () => {
    for (const note of [
      "TSS: drain TSS on graceful shutdown by @x in #16227",
      "fix(node): stop consensus before execution shutdown",
      "client: shut down on SIGTERM and SIGINT",
      "fix(zones): shut down the node when a role teardown is unproven",
      "If the odds of a US government shutdown cross 30%, close every leveraged position.",
      "Players can burn NFTs from games that have shut down",
    ]) assert.equal(keywordSnippets(note, true).length, 0, note);
    for (const note of ["The network will shut down on August 15.", "We are shutting down the rollup next month.", "Shutdown of the Acme mainnet: May 1.",
      // Sans mot du reseau : la chaine est designee par son nom.
      "Fantom Opera will be shut down on August 15.", "We are shutting down Acme.", "Acme will permanently shut down.", "Acme has been shut down.", "Acme shutdown: May 1, 2027",
      "The bridge will close on May 1, 2027."]) {
      assert.equal(keywordSnippets(note, true).length, 1, note);
    }
    assert.equal(keywordSnippets("Acme is shutting down.").length, 1, "hors notes de version, le mot suffit");
  });

  test("fermeture d'un pont et date limite de conversion ou de migration (Fantom, annonce du 20/11/2026)", () => {
    const sonic = "The bridges have been open for nearly two years, and we are working toward closing them. We will announce a final conversion deadline in advance so holders have time to convert.";
    assert.equal(keywordSnippets(sonic).length, 2);
    for (const t of ["The bridge will close on May 1.", "The legacy bridge closes soon.", "Closure of the legacy bridge", "We will close the token bridge in June.", "The redemption deadline is May 1."]) {
      assert.equal(keywordSnippets(t).length, 1, t);
    }
    for (const t of ["Bridge your assets in one click. Closing thoughts on fees.", "Bridge ETH, then close your position.", "The deadline for the hackathon is May 1."]) {
      assert.equal(keywordSnippets(t).length, 0, t);
    }
  });

  test("flux Atom : le contenu HTML echappe est decode, une fermeture coupee par une balise est vue", () => {
    const feed = '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><title>v2</title><content type="html">&lt;p&gt;The network will shut &lt;strong&gt;down&lt;/strong&gt; on May 1.&lt;/p&gt;</content></entry></feed>';
    const s = keywordSnippets(visibleText(feed), true);
    assert.equal(s.length, 1);
    assert.match(s[0]!.snippet, /shut down/);
  });

  test("flux Atom : « &lt; » de texte brut sans balise ne coupe pas la suite ; un lien dans la phrase ne cache pas la depreciation", () => {
    const plain = '<feed><entry><content type="text">Clients running versions &lt; 2.0: the network will shut down on August 15.</content></entry></feed>';
    assert.equal(keywordSnippets(visibleText(plain), true).length, 1);
    const linked = '<feed><entry><content type="html">&lt;p&gt;The mainnet will be &lt;a href="x"&gt;deprecated&lt;/a&gt; on August 15.&lt;/p&gt;</content></entry></feed>';
    assert.ok(keywordSnippets(visibleText(linked), true).length >= 1);
  });

  test("mode strict : « will be deprecated », numero de version entre reseau et verbe, href avec guillemets encodes", () => {
    assert.equal(keywordSnippets("Fantom Opera will be deprecated on August 15.", true).length, 1);
    assert.ok(keywordSnippets("The legacy mainnet (v1.2) will be deprecated on August 15.", true).length >= 1);
    const quoted = '<feed><entry><content type="html">&lt;p&gt;The mainnet will be &lt;a href=&quot;https://example.test/notice&quot;&gt;deprecated&lt;/a&gt; on August 15&lt;/p&gt;</content></entry></feed>';
    assert.ok(keywordSnippets(visibleText(quoted), true).length >= 1);
    assert.equal(keywordSnippets("Bug fixes. The deprecated flag --x is removed in the new build.", true).length, 0);
  });

  test("source stricte : une note de version qui parle de migration ne cree aucune proposition", async () => {
    const store = new MemoryCacheStore();
    const strictSrc: WatchSource[] = [{ chainKey: "x", url: "https://example.test/releases.atom", publisher: "X", strict: true }];
    let items = ["v1.0 bug fixes"];
    const f = fetchOf(() => page(items));
    const go = async (now: number) => { const r = await runAnnouncementWatch(store, f, now, strictSrc); await saveWatchState(store, r.state); return r; };
    await go(NOW);
    items = ["v1.1 migrates the database schema and deprecates the legacy flag", ...items];
    assert.equal((await go(NOW + 3600_000)).proposals.length, 0);
    items = ["v1.2 the network will sunset on August 15", ...items];
    assert.equal((await go(NOW + 7200_000)).proposals.length, 1);
  });

  test("commentaire HTML ignore", () => {
    assert.equal(keywordSnippets(visibleText("<!-- migrate now --><p>Hello</p>")).length, 0);
  });

  test("etat non ecrit tant que l'appelant ne le sauve pas : une annonce n'est jamais perdue", async () => {
    const store = new MemoryCacheStore();
    let items = ["Weekly update"];
    const f = fetchOf(() => page(items));
    await run(store, f, NOW);
    items = ["The network will sunset on August 15"];
    const lost = await runAnnouncementWatch(store, f, NOW + 1, SRC); // persistance des propositions en panne : etat non sauve
    assert.ok(lost.proposals.length >= 1);
    const retry = await run(store, f, NOW + 2);
    assert.ok(retry.proposals.length >= 1);
  });

  test("equite : les sources jamais ou le moins recemment relevees passent en premier", async () => {
    const store = new MemoryCacheStore();
    const many: WatchSource[] = Array.from({ length: 4 }, (_, i) => ({ chainKey: `c${i}`, url: `https://example.test/${i}`, publisher: "x" }));
    const order: string[] = [];
    const f = async (u: string) => { order.push(u); return { status: 200, text: page(["stable"]) }; };
    const r1 = await runAnnouncementWatch(store, f, NOW, many.slice(0, 2));
    await saveWatchState(store, r1.state);
    order.length = 0;
    await runAnnouncementWatch(store, f, NOW + 1000, many);
    assert.ok(order.slice(0, 2).every((u) => u.endsWith("/2") || u.endsWith("/3")), order.join(","));
  });
  test("equite : une source en echec ne garde pas son rang, et une premiere lecture reussie apres echec est une ligne de base", async () => {
    const store = new MemoryCacheStore();
    const two: WatchSource[] = [{ chainKey: "a", url: "https://example.test/a", publisher: "x" }, { chainKey: "b", url: "https://example.test/b", publisher: "x" }];
    const order: string[] = [];
    const down = async (u: string) => { order.push(u); throw new Error("boom"); };
    const r1 = await runAnnouncementWatch(store, down, NOW, [two[0]!]);
    await saveWatchState(store, r1.state);
    order.length = 0;
    const ok = async (u: string) => { order.push(u); return { status: 200, text: page(["The network will sunset soon"]) }; };
    const r2 = await runAnnouncementWatch(store, ok, NOW + 1000, two);
    assert.ok(order[0]!.endsWith("/b"), order.join(","));
    assert.equal(r2.proposals.length, 0, "premiere lecture reussie apres un echec = ligne de base, aucune proposition");
  });});

describe("lecture d'une page en temps borne", () => {
  const N = 150_000;
  for (const [name, html] of [
    ["chevrons seuls", "<".repeat(N)],
    ["commentaires jamais fermes", "<!--".repeat(N / 4)],
    ["scripts jamais fermes", "<script>".repeat(N / 8)],
    ["gabarits sans fin de balise", "<template ".repeat(N / 10)],
    ["paragraphes sans fin de balise", "<p ".repeat(N / 3)],
    ["en-tetes jamais fermes", "<head>".repeat(N / 6)],
    ["flux, CDATA jamais ferme", "<rss>" + "<![CDATA[".repeat(N / 9)],
    ["flux, balises echappees jamais fermees", "<rss>" + "&lt;a".repeat(N / 5)],
  ] as const) {
    test(name, () => {
      const start = performance.now();
      visibleText(html);
      hasNoText(html);
      const ms = performance.now() - start;
      assert.ok(ms < 400, `${Math.round(ms)} ms`);
    });
  }
});
