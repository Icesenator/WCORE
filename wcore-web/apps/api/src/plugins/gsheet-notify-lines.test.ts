import { test } from "node:test";
import assert from "node:assert/strict";
import { composeNotifyText, handleNotify, notifyBodySchema } from "./gsheet-notify.js";
import { handleTradeAck, handleTradeAckTake, ackToken, type AckEntry, type AckStore } from "./gsheet-trade-ack.js";

const TOPIC = "test-topic-abcdef123";
const BASE_BODY = {
  event: "strat_rebalance", category: "crypto", occurrence: "AY1-1794470000000",
  sell: { symbol: "AAVE", eur: 21 }, buy: { symbol: "CRO", eur: 1235 },
};

test("the text names the Recap lines proposed for the rebalancing", () => {
  const t = composeNotifyText({ ...BASE_BODY, sellLines: ["CEX - OKX"], sellEnough: true, buyLines: ["CEX - OKX", "Ledger - Cronos"] } as never);
  assert.equal(t, "WCORE : rééquilibrage Crypto à faire : alléger AAVE, renforcer CRO : trade de 21 €. Vendre depuis : CEX - OKX (suffit seule). Renforcer sur : CEX - OKX, Ledger - Cronos.");
  // "suffit seule" is the first line's only; the others are named as alternatives, never lumped together.
  const several = composeNotifyText({ ...BASE_BODY, sellLines: ["CEX - OKX", "Ledger - Base"], sellEnough: true, buyLines: [] } as never);
  assert.match(several, /Vendre depuis : CEX - OKX \(suffit seule\), ou Ledger - Base\. /);
  const partial = composeNotifyText({ ...BASE_BODY, sellLines: ["CEX - OKX", "Ledger - Base"], buyLines: ["CEX - OKX"] } as never);
  assert.match(partial, /Vendre depuis : CEX - OKX, Ledger - Base\. Renforcer sur : CEX - OKX\.$/);
});

test("no line holding a symbol is said plainly, and absent lines change nothing", () => {
  assert.match(composeNotifyText({ ...BASE_BODY, sellLines: [], buyLines: [] } as never), /Aucune ligne ne détient AAVE\. Aucune ligne ne détient CRO\.$/);
  assert.equal(
    composeNotifyText(BASE_BODY as never),
    "WCORE : rééquilibrage Crypto à faire : alléger AAVE, renforcer CRO : trade de 21 €.",
  );
});

test("the lines are a closed shape: at most three names of plain characters, nothing else", () => {
  const ok = (extra: object) => notifyBodySchema.safeParse({ ...BASE_BODY, ...extra }).success;
  assert.equal(ok({ sellLines: ["CEX - OKX"], buyLines: [] }), true);
  assert.equal(ok({ sellLines: ["Binance Web3 Wallet - zkLink Nova", "Ledger - Base (Crypto)", "CEX - Bitpanda Stocks"] }), true);
  assert.equal(ok({ sellLines: ["a", "b", "c", "d"] }), false, "more than three");
  assert.equal(ok({ sellLines: ["x".repeat(61)] }), false, "too long");
  assert.equal(ok({ sellLines: ["bad\nline"] }), false, "control character");
  assert.equal(ok({ sellLines: ["http://evil.test"] }), false, "slash and colon");
  assert.equal(ok({ sellLines: ["<b>x</b>"] }), false, "markup");
  assert.equal(ok({ sellLines: [" leading"] }), false, "leading space");
  assert.equal(ok({ buyLines: "CEX - OKX" }), false, "not an array");
  assert.equal(ok({ sellEnough: "yes" }), false, "not a boolean");
  assert.equal(ok({ text: "free text" }), false, "no free text");
});

test("a notification with lines is sent with that text", async () => {
  const calls: Array<{ body: unknown }> = [];
  const fetchImpl = (async (_u: string, init: RequestInit) => { calls.push({ body: init.body }); return new Response("{}", { status: 200 }); }) as unknown as typeof fetch;
  const r = await handleNotify(
    { ...BASE_BODY, sellLines: ["CEX - OKX"], sellEnough: false, buyLines: ["Ledger - Cronos"] },
    { topic: TOPIC, fetchImpl, admit: async () => ({ admission: "ok" as const }) },
  );
  assert.equal(r.status, 200);
  assert.match(String(calls[0]!.body), /Vendre depuis : CEX - OKX\. Renforcer sur : Ledger - Cronos\.$/);
});

test("the take returns each acknowledgement with its occurrence, categories kept for older workbooks", async () => {
  const entries: AckEntry[] = [
    { category: "crypto", occurrence: "AY1-1794470000000" },
    { category: "action", occurrence: "BE1-1794470000001" },
    { category: "crypto", occurrence: "AY1-1794470000002" },
  ];
  const store: AckStore = { record: async () => "recorded", take: async () => entries };
  const r = await handleTradeAckTake(store);
  assert.equal(r.status, 200);
  if (r.status === 200) {
    assert.deepEqual(r.body.acks, entries);
    assert.deepEqual(r.body.categories.sort(), ["action", "crypto"]);
  }
});

test("the occurrence reaches the store when the button is tapped", async () => {
  const seen: string[] = [];
  const store: AckStore = {
    record: async (_k, _c, _nk, occurrence) => { seen.push(occurrence); return "recorded"; },
    take: async () => [],
  };
  const now = 1_794_470_000_000;
  const expiry = Math.floor((now + 6 * 3600 * 1000) / 1000);
  const q = { c: "crypto", o: "AY1-1794470000000", e: String(expiry), t: ackToken(TOPIC, "crypto", "AY1-1794470000000", expiry) };
  assert.equal((await handleTradeAck(q, { topic: TOPIC, store }, now)).status, 200);
  assert.deepEqual(seen, ["AY1-1794470000000"]);
});

test("one trade amount only: the smaller side, whichever side it is, or the only known one, or none", () => {
  const text = (sell: object, buy: object) => composeNotifyText({ ...BASE_BODY, sell, buy } as never);
  assert.match(text({ symbol: "AAVE", eur: 21 }, { symbol: "CRO", eur: 1235 }), /alléger AAVE, renforcer CRO : trade de 21 €\.$/);
  assert.match(text({ symbol: "AAVE", eur: 1235 }, { symbol: "CRO", eur: 21 }), /alléger AAVE, renforcer CRO : trade de 21 €\.$/);
  assert.match(text({ symbol: "AAVE", eur: 50 }, { symbol: "CRO", eur: 50 }), /: trade de 50 €\.$/, "equal amounts");
  assert.match(text({ symbol: "AAVE" }, { symbol: "CRO", eur: 7 }), /: trade de 7 €\.$/, "only the buy side known");
  assert.match(text({ symbol: "AAVE", eur: 9 }, { symbol: "CRO" }), /: trade de 9 €\.$/, "only the sell side known");
  assert.equal(text({ symbol: "AAVE" }, { symbol: "CRO" }), "WCORE : rééquilibrage Crypto à faire : alléger AAVE, renforcer CRO.", "no amount known");
  assert.match(text({ symbol: "AAVE", eur: 0 }, { symbol: "CRO", eur: 1235 }), /: trade de 0 €\.$/, "a zero side is the smaller side");
  assert.match(text({ symbol: "AAVE", eur: 1234567 }, { symbol: "CRO", eur: 2345678 }), /: trade de 1 234 567 €\.$/, "large amounts keep the thousands spacing");
  assert.ok(!/ de \d[\d ]* € .*de \d/.test(text({ symbol: "AAVE", eur: 21 }, { symbol: "CRO", eur: 1235 })), "never two amounts");
});

test("the route is a closed shape: 1 to 3 plain steps, accents allowed, no link or address", () => {
  const ok = (route: unknown) => notifyBodySchema.safeParse({ ...BASE_BODY, route }).success;
  assert.equal(ok(["échanger ETH contre XMR sur Jumper (depuis Katana)"]), true);
  assert.equal(ok(["vendre AAVE sur CEX - OKX", "bridge via Relay (Base)", "acheter CRO"]), true);
  assert.equal(ok([]), false, "empty list");
  assert.equal(ok(["a", "b", "c", "d"]), false, "more than three");
  assert.equal(ok(["abcd ".repeat(28) + "a"]), false, "too long");
  assert.equal(ok(["abcd ".repeat(28)]), true, "exactly 140");
  assert.equal(ok(["https://jumper.exchange"]), false, "link");
  assert.equal(ok(["aller sur jumper.exchange"]), false, "bare domain");
  assert.equal(ok(["envoyer vers 0x17cc5a2b9d4e1f"]), false, "address");
  assert.equal(ok(["envoyer vers 192.0.2.1"]), false, "IPv4 address");
  assert.equal(ok(["reference abcdefghijkl-mnopqrstuvwx-yzabcdefghij"]), false, "long dashed identifier");
  assert.equal(ok(["echanger 123,45 EUR sur Relay"]), false, "amount");
  assert.equal(ok(["echanger 250 EUR sur Relay"]), false, "whole amount");
  assert.equal(ok(["echanger 12 EUR sur Relay"]), false, "small amount");
  assert.equal(ok(["echanger 5 ETH sur Jumper"]), false, "small amount in a ticker");
  assert.equal(ok(["echanger (12 EUR) sur Relay"]), false, "amount in parentheses");
  assert.equal(ok(["utiliser 1inch puis Layer3 sur 0G"]), true, "digits inside a name are plain text");
  assert.equal(ok(["identifiant " + "a".repeat(25)]), false, "long identifier");
  assert.equal(ok(["ligne\nsuivante"]), false, "control character");
  assert.equal(ok(["<b>x</b>"]), false, "markup");
  assert.equal(ok([" leading"]), false, "leading space");
  assert.equal(ok("échanger"), false, "not an array");
  assert.equal(notifyBodySchema.safeParse({ ...BASE_BODY, routes: ["x"] }).success, false, "unknown field still refused");
});

test("a route replaces the candidate lines in the text; absent route keeps the lines (fallback)", () => {
  const base = composeNotifyText(BASE_BODY as never);
  assert.equal(composeNotifyText({ ...BASE_BODY, route: ["échanger AAVE contre CRO sur Jumper (depuis Base)", "envoyer vers Cronos"] } as never),
    base + " Marche : échanger AAVE contre CRO sur Jumper (depuis Base) · envoyer vers Cronos.");
  const lines = { sellLines: ["CEX - Bitpanda Stocks", "CEX - Kraken Stocks"], sellEnough: true, buyLines: ["CEX - Kraken Stocks", "CEX - Bitpanda Stocks"] };
  const withRoute = composeNotifyText({ ...BASE_BODY, ...lines, route: ["vendre AAVE sur Bitpanda"] } as never);
  assert.equal(withRoute, base + " Marche : vendre AAVE sur Bitpanda.");
  assert.doesNotMatch(withRoute, /Vendre depuis|Renforcer sur|Aucune ligne/);
  const withoutRoute = composeNotifyText({ ...BASE_BODY, ...lines } as never);
  assert.equal(withoutRoute, base + " Vendre depuis : CEX - Bitpanda Stocks (suffit seule), ou CEX - Kraken Stocks. Renforcer sur : CEX - Kraken Stocks, CEX - Bitpanda Stocks.");
  assert.equal(composeNotifyText({ ...BASE_BODY } as never), base);
});

test("the message is the whole body: filtered like the route, 300 characters, glued amounts refused", () => {
  const ok = (message: unknown) => notifyBodySchema.safeParse({ ...BASE_BODY, message }).success;
  assert.equal(ok("WCORE rééquilibrage Crypto à faire : échanger AAVE contre CRO sur Jumper".replace(" :", "")), true);
  assert.equal(ok("abcd ".repeat(60)), true, "exactly 300");
  assert.equal(ok("abcd ".repeat(60) + "a"), false, "301");
  assert.equal(ok(""), false, "empty");
  assert.equal(ok("voir https://jumper.exchange"), false, "link");
  assert.equal(ok("ligne\nsuivante"), false, "line break");
  assert.equal(ok("aller sur jumper.exchange"), false, "bare domain");
  assert.equal(ok("envoyer vers 0x17cc5a2b9d4e1f"), false, "address");
  assert.equal(ok("envoyer vers 192.0.2.1"), false, "IPv4");
  assert.equal(ok("echanger 12 EUR sur Relay"), false, "isolated amount");
  assert.equal(ok("echanger 12EUR sur Relay"), false, "glued amount");
  assert.equal(ok("echanger (12EUR) sur Relay"), false, "glued amount in parentheses");
  assert.equal(ok("echanger 5ETH sur Jumper"), false, "glued ticker");
  assert.equal(ok("echanger 12eur sur Relay"), false, "glued lowercase currency");
  assert.equal(ok("echanger 12-EUR sur Relay"), false, "dash then currency leaves an isolated number");
  assert.equal(ok("utiliser 1inch puis Layer3 sur 0G"), true, "digits inside a name stay");
  assert.equal(ok("echanger 10keur sur Relay"), false, "magnitude and currency");
  assert.equal(ok("echanger 10e3 sur Relay"), false, "scientific notation");
  assert.equal(ok("echanger ADA10 sur Relay"), false, "any ticker before the number");
  assert.equal(ok("echanger ¹⁰ sur Relay"), false, "superscript digits");
  assert.equal(ok("echanger ① sur Relay"), false, "circled digits");
  assert.equal(ok("echanger ½ sur Relay"), false, "fraction");
  assert.equal(ok("etape 2 puis etape 3"), false, "a bare step number is a digit too");
  assert.equal(ok("passer par B2 puis L2"), true, "known names with a digit stay");
  assert.equal(ok("echanger 5cro sur Relay"), false, "glued ticker in lowercase");
  assert.equal(ok("echanger EUR12 sur Relay"), false, "currency before the number");
  assert.equal(ok("echanger 12 euros sur Relay"), false, "isolated number before a plural currency");
  assert.equal(ok("echanger 12euros sur Relay"), false, "glued plural currency");
  assert.equal(ok("echanger 12k sur Relay"), false, "glued magnitude");
  assert.equal(ok("echanger ١٢ sur Relay"), false, "non-ASCII digits are numbers too");
  assert.equal(ok("vendre AAVE puis acheter CRO sur Jumper"), true, "plain tickers without a number stay");
  assert.equal(ok(["a"]), false, "not a string");
  assert.equal(notifyBodySchema.safeParse({ ...BASE_BODY, route: ["echanger 12EUR"] }).success, false, "route gets the glued rule too");
});

test("a message replaces the composed text; absent message changes nothing", () => {
  const base = composeNotifyText(BASE_BODY as never);
  assert.equal(composeNotifyText({ ...BASE_BODY, message: "Reequilibrage Crypto : echanger AAVE contre CRO".replace(":", "-") } as never), "Reequilibrage Crypto - echanger AAVE contre CRO");
  assert.equal(composeNotifyText({ ...BASE_BODY, message: "Texte du classeur", route: ["vendre"], sellLines: ["CEX - OKX"] } as never), "Texte du classeur");
  assert.equal(composeNotifyText({ ...BASE_BODY } as never), base);
});

test("a message is sent as the body; title, priority and the Trade fait button are unchanged", async () => {
  const calls: Array<{ body: unknown; headers: Record<string, string> }> = [];
  const fetchImpl = (async (_u: unknown, init: { body: unknown; headers: Record<string, string> }) => { calls.push({ body: init.body, headers: init.headers }); return new Response("ok", { status: 200 }); }) as unknown as typeof fetch;
  const admit = async () => ({ admission: "ok" as const, markSent: async () => {} });
  const res = await handleNotify({ ...BASE_BODY, message: "Texte du classeur" }, { topic: TOPIC, admit, fetchImpl, ackBaseUrl: "https://api.example.test" });
  assert.equal(res.status, 200);
  assert.equal(calls[0]?.body, "Texte du classeur");
  assert.equal(calls[0]?.headers.Title, "WCORE");
  assert.equal(calls[0]?.headers.Priority, "high");
  assert.match(calls[0]?.headers.Actions ?? "", /Trade fait/i);
  const bad = await handleNotify({ ...BASE_BODY, message: "voir https://x.test" }, { topic: TOPIC, admit, fetchImpl });
  assert.equal(bad.status, 400);
  assert.equal(calls.length, 1, "a refused message sends nothing");
});
