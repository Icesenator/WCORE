// Audit du 11/11 (ROADMAP P2-DATA-BYBIT-FUND-OPTIONAL) : un echec passager de la lecture du
// portefeuille de financement (FUND) le retirait de la reponse sans erreur, et ses actifs
// disparaissaient de l'onglet et du compte. Seule une cle sans droit de lecture du portefeuille
// (retCode 10005) garde la lecture facultative ; tout autre echec fait echouer la lecture.
const test = require("node:test");
const assert = require("node:assert/strict");
const { app } = require("../server");

async function withServer(run) {
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  try { await run("http://127.0.0.1:" + server.address().port); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

function fakeBybit(fund) {
  return async (url) => {
    const u = String(url);
    const reply = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body), json: async () => body });
    if (u.includes("/v5/account/wallet-balance")) {
      return reply(200, { retCode: 0, result: { list: [{ coin: [{ coin: "BTC", walletBalance: "0.5" }] }] } });
    }
    if (u.includes("query-account-coins-balance")) return fund(reply);
    if (u.includes("/v5/market/tickers")) return reply(200, { retCode: 0, result: { list: [] } });
    return reply(200, {});
  };
}

async function postAccount(fund) {
  const previousToken = process.env.RELAY_TOKEN;
  const previousFetch = global.fetch;
  process.env.RELAY_TOKEN = "relay-test-token";
  global.fetch = fakeBybit(fund);
  try {
    let out;
    await withServer(async (base) => {
      const res = await previousFetch(base + "/bybit/account", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "relay-test-token", apiKey: "fakefakefake", apiSecret: "fakefakefake" }),
      });
      out = { status: res.status, body: await res.json() };
    });
    return out;
  } finally {
    global.fetch = previousFetch;
    if (previousToken == null) delete process.env.RELAY_TOKEN;
    else process.env.RELAY_TOKEN = previousToken;
  }
}

test("a transient FUND failure fails the whole read, so the caller keeps its holdings", async () => {
  const out = await postAccount((reply) => reply(200, { retCode: 10006, retMsg: "Too many visits!" }));
  assert.equal(out.status, 502);
  assert.equal(out.body.ok, false);
  assert.match(out.body.error, /FUND unavailable/);
});

test("a FUND server error fails the whole read too", async () => {
  const out = await postAccount((reply) => reply(500, { retCode: 10016, retMsg: "Server error" }));
  assert.equal(out.status, 502);
  assert.match(out.body.error, /FUND unavailable/);
});

test("a key without the wallet permission (10005) keeps the UNIFIED rows, as before", async () => {
  const out = await postAccount((reply) => reply(200, { retCode: 10005, retMsg: "Permission denied, please check your API key permissions." }));
  assert.equal(out.status, 200);
  assert.equal(out.body.ok, true);
  assert.deepEqual(out.body.spot.map((r) => r[0]), ["BTC"]);
});

async function get(path, fund) {
  const previous = { token: process.env.RELAY_TOKEN, key: process.env.BYBIT_API_KEY, secret: process.env.BYBIT_API_SECRET, bnKey: process.env.BINANCE_API_KEY, bnSecret: process.env.BINANCE_API_SECRET, fetch: global.fetch };
  process.env.RELAY_TOKEN = "relay-test-token";
  process.env.BYBIT_API_KEY = "fakefakefake";
  process.env.BYBIT_API_SECRET = "fakefakefake";
  process.env.BINANCE_API_KEY = "fakefakefake";
  process.env.BINANCE_API_SECRET = "fakefakefake";
  global.fetch = fakeBybit(fund);
  try {
    let out;
    await withServer(async (base) => {
      const res = await previous.fetch(base + path + "?token=relay-test-token", { headers: { "x-relay-token": "relay-test-token" } });
      out = { status: res.status, body: await res.json() };
    });
    return out;
  } finally {
    global.fetch = previous.fetch;
    for (const [name, value] of [["RELAY_TOKEN", previous.token], ["BYBIT_API_KEY", previous.key], ["BYBIT_API_SECRET", previous.secret], ["BINANCE_API_KEY", previous.bnKey], ["BINANCE_API_SECRET", previous.bnSecret]]) {
      if (value == null) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

const rateLimited = (reply) => reply(200, { retCode: 10006, retMsg: "Too many visits!" });

test("GET /bybit fails too when FUND is unavailable", async () => {
  const out = await get("/bybit", rateLimited);
  assert.equal(out.status, 502);
  assert.equal(out.body.ok, false);
});

test("GET /all reports the failure under bybit, not under unknown", async () => {
  const out = await get("/all", rateLimited);
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(out.body.providers.bybit.ok, false);
  assert.match(out.body.providers.bybit.error, /FUND unavailable/);
  assert.equal(out.body.providers.unknown, undefined);
});

test("a FUND read that works adds its coins", async () => {
  const out = await postAccount((reply) => reply(200, { retCode: 0, result: { balance: [{ coin: "USDC", walletBalance: "12" }] } }));
  assert.equal(out.status, 200);
  assert.deepEqual(out.body.spot.map((r) => r[0]).sort(), ["BTC", "USDC"]);
});
