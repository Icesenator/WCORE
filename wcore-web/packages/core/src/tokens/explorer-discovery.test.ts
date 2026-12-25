// Run: node --import tsx --test packages/core/src/tokens/explorer-discovery.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { discoverTokensFromExplorer, hasExplorerDiscovery, readsOnlyRecentTokens, resetBlockscoutExplorerStateForTests } from "./explorer-discovery.js";

const OLD_ENV = { ...process.env };

test.beforeEach(() => {
  process.env = { ...OLD_ENV };
  resetBlockscoutExplorerStateForTests();
});

test.after(() => {
  process.env = OLD_ENV;
});

test("discoverTokensFromExplorer does not call Blockscout when disabled", async () => {
  process.env.BLOCKSCOUT_DISABLE = "1";
  let calls = 0;

  const result = await discoverTokensFromExplorer("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "ETHEREUM", async () => {
    calls++;
    throw new Error("should not fetch");
  });

  assert.equal(calls, 0);
  assert.deepEqual(result.tokens, []);
  assert.deepEqual(result.errors, ["explorer disabled for ETHEREUM"]);
});

test("discoverTokensFromExplorer returns error when no API key", async () => {
  delete process.env.BLOCKSCOUT_API_KEY;
  let calls = 0;

  const result = await discoverTokensFromExplorer("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "ETHEREUM", async () => {
    calls++;
    throw new Error("should not fetch");
  });

  assert.equal(calls, 0);
  assert.deepEqual(result.tokens, []);
  assert.ok(result.errors.some((e) => e.includes("no BLOCKSCOUT_API_KEY")));
});

test("discoverTokensFromExplorer uses Pro API URL with chain_id and apikey", async () => {
  process.env.BLOCKSCOUT_API_KEY = "test-key";
  let capturedUrl: string | undefined;

  const fetchImpl = async (url: string | URL | Request): Promise<Response> => {
    capturedUrl ??= String(url);
    return new Response(JSON.stringify({ status: "1", result: [] }), { status: 200 });
  };

  await discoverTokensFromExplorer("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "ETHEREUM", fetchImpl as typeof fetch);

  assert.ok(capturedUrl?.includes("api.blockscout.com/v2/api"));
  assert.ok(capturedUrl?.includes("chain_id=1"));
  assert.ok(capturedUrl?.includes("apikey=test-key"));
  assert.ok(capturedUrl?.includes("module=account&action=tokenlist"));
});

test("discoverTokensFromExplorer starts cooldown on rate limit", async () => {
  process.env.BLOCKSCOUT_API_KEY = "test-key";
  process.env.BLOCKSCOUT_COOLDOWN_MS = "60000";
  let calls = 0;

  const fetchImpl = async (): Promise<Response> => {
    calls++;
    return new Response("rate limited", { status: 429 });
  };

  const first = await discoverTokensFromExplorer("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "ETHEREUM", fetchImpl as typeof fetch);
  const second = await discoverTokensFromExplorer("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "ETHEREUM", fetchImpl as typeof fetch);

  assert.equal(calls, 1);
  assert.deepEqual(first.tokens, []);
  assert.ok(first.errors.some((error) => error.includes("explorer HTTP 429 for ETHEREUM")));
  assert.deepEqual(second.tokens, []);
  assert.ok(second.errors.some((error) => error.includes("explorer cooldown active for ETHEREUM")));
});

test("discoverTokensFromExplorer parses Pro API response format", async () => {
  process.env.BLOCKSCOUT_API_KEY = "test-key";

  const fetchImpl = async (): Promise<Response> => new Response(JSON.stringify({
    status: "1",
    message: "OK",
    result: [
      {
        contractAddress: "0x1111111111111111111111111111111111111111",
        tokenSymbol: "HINT",
        tokenName: "Hint Token",
        tokenDecimal: "6",
      },
    ],
  }), { status: 200, headers: { "content-type": "application/json" } });

  const result = await discoverTokensFromExplorer("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "ETHEREUM", fetchImpl as typeof fetch);

  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.tokens, [{
    contract: "0x1111111111111111111111111111111111111111",
    symbol: "HINT",
    name: "Hint Token",
    decimals: 6,
    source: "indexer",
    logoUrl: "https://raw.githubusercontent.com/trustwallet/assets/master/blockchains/ethereum/assets/0x1111111111111111111111111111111111111111/logo.png",
  }]);
});

test("discoverTokensFromExplorer marks an NFT only when the explorer gives its type and no decimals", async () => {
  process.env.BLOCKSCOUT_API_KEY = "test-key";
  // Field names as Blockscout writes them, "" when it could not read the decimals. The last one is a hybrid token,
  // traded like a coin.
  const listed = [["ERC-20", ""], ["ERC-20", "0"], ["ERC-721", ""], ["ERC-1155", "0"], ["ERC-404", ""], [undefined, ""], ["ERC-721", "18"]];
  const fetchImpl = async (): Promise<Response> => new Response(JSON.stringify({
    status: "1",
    message: "OK",
    result: listed.map(([type, decimals], i) => ({ contractAddress: `0x${String(i + 1).repeat(40)}`, symbol: `TK${i}`, name: `Token ${i}`, decimals, type })),
  }), { status: 200 });

  const { tokens } = await discoverTokensFromExplorer("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "ETHEREUM", fetchImpl as typeof fetch);

  assert.deepEqual(tokens.map((token) => token.nonFungible), [undefined, undefined, true, true, undefined, undefined, undefined]);
});

test("discoverTokensFromExplorer does not fetch token logos on the hot path", async () => {
  process.env.BLOCKSCOUT_API_KEY = "test-key";
  let calls = 0;

  const fetchImpl = async (): Promise<Response> => {
    calls++;
    return new Response(JSON.stringify({
      status: "1",
      message: "OK",
      result: [
        {
          contractAddress: "0x1111111111111111111111111111111111111111",
          tokenSymbol: "HINT",
          tokenName: "Hint Token",
          tokenDecimal: "6",
        },
      ],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };

  const result = await discoverTokensFromExplorer("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "ETHEREUM", fetchImpl as typeof fetch);

  assert.equal(result.tokens.length, 1);
  assert.equal(calls, 1, "only the Blockscout tokenlist request should run synchronously");
});

test("discoverTokensFromExplorer: spam sent to a wallet does not hide its tokens, and a list too long is cut and said so", async () => {
  process.env.BLOCKSCOUT_API_KEY = "test-key";
  process.env.BLOCKSCOUT_MAX_TOKENLIST = "2";
  const row = (n: number, symbol: string, name: string) => ({ contractAddress: `0x${String(n).repeat(40)}`, tokenSymbol: symbol, tokenName: name, tokenDecimal: "18" });
  const spam = [4, 5, 6].map((n) => row(n, "CLAIM", "Visit reward-site.com to claim"));
  const read = async (result: object[]) => {
    const answer = await discoverTokensFromExplorer("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "ETHEREUM", (async () => Response.json({ status: "1", message: "OK", result })) as typeof fetch);
    return [answer.tokens.map((t) => t.symbol), answer.errors];
  };
  assert.deepEqual(await read([...spam, row(1, "AAA", "Alpha"), row(2, "BBB", "Beta")]), [["AAA", "BBB"], []]);
  assert.deepEqual(await read([row(1, "AAA", "Alpha"), row(2, "BBB", "Beta"), row(3, "CCC", "Gamma")]), [["AAA", "BBB"], ["explorer tokenlist too large for ETHEREUM: 3"]]);
});

test("discoverTokensFromExplorer returns empty for unknown chain", async () => {
  process.env.BLOCKSCOUT_API_KEY = "test-key";
  let calls = 0;

  const result = await discoverTokensFromExplorer("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "UNKNOWN_CHAIN", async () => {
    calls++;
    throw new Error("should not fetch");
  });

  assert.equal(calls, 0);
  assert.deepEqual(result.tokens, []);
  assert.deepEqual(result.errors, []);
});

test("discoverTokensFromExplorer filters spam tokens", async () => {
  process.env.BLOCKSCOUT_API_KEY = "test-key";

  const fetchImpl = async (): Promise<Response> => new Response(JSON.stringify({
    status: "1",
    result: [
      {
        contractAddress: "0x1111111111111111111111111111111111111111",
        tokenSymbol: "ThisIsASpamTokenWithLongName",
        tokenName: "Definitely Not A Scam",
        tokenDecimal: "18",
      },
      {
        contractAddress: "0x2222222222222222222222222222222222222222",
        tokenSymbol: "REALTOKEN-S-1234567890-Example",
        tokenName: "RealToken Token",
        tokenDecimal: "18",
      },
    ],
  }), { status: 200, headers: { "content-type": "application/json" } });

  const result = await discoverTokensFromExplorer("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "ETHEREUM", fetchImpl as typeof fetch);

  assert.equal(result.tokens.length, 1);
  assert.equal(result.tokens[0]!.symbol, "REALTOKEN-S-1234567890-Example");
});

// 2026-12-23 : quatorze chaînes ont leur propre explorateur Blockscout, sans clé. Il complète la recherche dans
// les blocs récents, il ne la remplace jamais.
const HOLDER = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045";
const answer = (body: unknown, status = 200) => (async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status })) as typeof fetch;

test("explorateur tenu par la chaîne : interrogé sans clé ni numéro de chaîne, seuls les jetons ERC-20 lisibles sont gardés", async () => {
  delete process.env.BLOCKSCOUT_API_KEY;
  const urls: string[] = [];
  const listed = [["ERC-20", "18"], ["ERC-20", "0"], ["ERC-20", ""], ["ERC-20", null], ["ERC-721", ""], ["ERC-1155", "0"], ["ERC-404", "18"], [undefined, "18"]];
  const fetchImpl = (async (url: string) => {
    urls.push(String(url));
    return new Response(JSON.stringify({ status: "1", message: "OK", result: listed.map(([type, decimals], i) => ({ contractAddress: `0x${String(i + 1).repeat(40)}`, symbol: `TK${i}`, name: `Token ${i}`, decimals, type })) }), { status: 200 });
  }) as typeof fetch;

  const { tokens, errors } = await discoverTokensFromExplorer(HOLDER, "FLARE", fetchImpl);

  assert.equal(urls[0], `https://flare-explorer.flare.network/api?module=account&action=tokenlist&address=${HOLDER.toLowerCase()}`);
  assert.deepEqual(errors, []);
  assert.deepEqual(tokens.map((token) => [token.symbol, token.decimals]), [["TK0", 18], ["TK1", 0]]);
});

test("explorateur tenu par la chaîne : une adresse sans jeton n'est pas une panne", async () => {
  const result = await discoverTokensFromExplorer(HOLDER, "METIS", answer({ status: "0", message: "No tokens found", result: [] }));
  assert.deepEqual(result, { tokens: [], errors: [] });
});

test("Pro API : « aucun jeton » reste signalé, pour que la recherche dans les blocs suive", async () => {
  process.env.BLOCKSCOUT_API_KEY = "test-key";
  const result = await discoverTokensFromExplorer(HOLDER, "ETHEREUM", answer({ status: "0", message: "No tokens found", result: [] }));
  assert.deepEqual(result, { tokens: [], errors: ["explorer API No tokens found for ETHEREUM"] });
});

test("une réponse illisible de l'explorateur est une panne, jamais une adresse vide", async () => {
  process.env.BLOCKSCOUT_API_KEY = "test-key";
  for (const chain of ["METIS", "ETHEREUM"]) {
    for (const [name, body, status] of [["objet vide", {}, 200], ["sans liste", { status: "1", message: "OK" }, 200], ["liste absente", { status: "1", result: "x" }, 200], ["pas du JSON", "<html>", 200], ["refus", { status: "0", message: "NOTOK", result: null }, 200], ["500", "x", 500]] as const) {
      resetBlockscoutExplorerStateForTests();
      const { tokens, errors } = await discoverTokensFromExplorer(HOLDER, chain, answer(body, status));
      assert.deepEqual(tokens, [], `${chain} ${name}`);
      assert.equal(errors.length, 1, `${chain} ${name} : ${errors.join(" | ")}`);
    }
  }
});

test("explorateur tenu par la chaîne : un refus met cette chaîne en pause, pas les autres", async () => {
  await discoverTokensFromExplorer(HOLDER, "METIS", answer("rate limited", 429));
  const paused = await discoverTokensFromExplorer(HOLDER, "METIS", answer({ status: "0", message: "No tokens found", result: [] }));
  assert.deepEqual(paused.errors, ["explorer cooldown active for METIS"]);
  const other = await discoverTokensFromExplorer(HOLDER, "FLARE", answer({ status: "0", message: "No tokens found", result: [] }));
  assert.deepEqual(other.errors, []);
});

test("explorateur tenu par la chaîne : coupé par le même réglage, et jamais cru seul", async () => {
  process.env.BLOCKSCOUT_DISABLE = "1";
  assert.deepEqual((await discoverTokensFromExplorer(HOLDER, "FLARE", answer({}))).errors, ["explorer disabled for FLARE"]);
  assert.deepEqual([hasExplorerDiscovery("FLARE"), hasExplorerDiscovery("ETHEREUM")], [false, true]);
});

// 2026-12-23 : ces chaînes ne sont plus dans l'annuaire de la Pro API (chains.blockscout.com), qui répond 404. L'appeler
// quand même marquait chaque lecture comme incomplète, pour toujours.
test("a chain the Pro API no longer serves is not asked, and its reading is not called incomplete", async () => {
  resetBlockscoutExplorerStateForTests();
  let calls = 0;
  for (const chain of ["EDU_CHAIN", "GENSYN", "ICB_NETWORK", "MATCHAIN", "MODE", "BASE", "POLYGON", "ZKSYNC_ERA", "SHIBARIUM"]) {
    const result = await discoverTokensFromExplorer("0x0000000000000000000000000000000000000001", chain, (async () => { calls++; return new Response("", { status: 404 }); }) as typeof fetch);
    assert.deepEqual(result, { tokens: [], errors: [] }, chain);
    assert.equal(hasExplorerDiscovery(chain), false, chain);
  }
  assert.equal(calls, 0);
});

test("sans explorateur, les jetons reçus il y a longtemps échappent à la lecture", () => {
  assert.deepEqual(["SONIC", "sonic", "BSC"].map(readsOnlyRecentTokens), [true, true, true]);
  assert.deepEqual(["BASE", "POLYGON", "ZKSYNC_ERA", "SHIBARIUM"].map(readsOnlyRecentTokens), [true, true, true, true], "refusées par la Pro API");
  assert.deepEqual(["ETHEREUM", "FLARE"].map(readsOnlyRecentTokens), [false, false], "explorateur Pro ou tenu par la chaîne");
  assert.equal(readsOnlyRecentTokens("ZERO_ATLAS"), false, "aucun jeton n'y a de contrat : son API donne tous les soldes");
  assert.deepEqual(["SOLANA", "INCONNUE"].map(readsOnlyRecentTokens), [false, false], "hors EVM, la lecture demande tous les jetons");
});

// 2026-12-25 : une ligne par jeton indésirable faisait 41 % du journal de l'API, qui ne couvrait plus que trois heures.
test("the tokens left out of the list make one line in the log, not one each", async (t) => {
  process.env.BLOCKSCOUT_API_KEY = "test-key";
  const lines: string[] = [];
  t.mock.method(console, "log", (line: unknown) => { lines.push(String(line)); });
  const row = (n: number, tokenSymbol: string, tokenName: string) => ({ contractAddress: `0x${String(n).repeat(40)}`, tokenSymbol, tokenName, tokenDecimal: "18" });
  const result = [row(1, "AAA", "Alpha"), row(2, "", "Empty"), row(3, "UNKNOWN", "x"), row(4, "claim now", "Reward"), row(5, "claim more", "Reward")];
  const { tokens } = await discoverTokensFromExplorer(HOLDER, "GNOSIS", answer({ status: "1", message: "OK", result }));
  assert.deepEqual(tokens.map((token) => token.symbol), ["AAA"]);
  assert.deepEqual(lines.splice(0), ["[Blockscout] GNOSIS: HTTP 200, 5 listed, 4 left out"]);
  const down = (async () => { throw new Error("socket closed"); }) as typeof fetch;
  for (const [reply, line] of [[answer("x", 500), "HTTP 500"], [answer({ status: "0", message: "NOTOK" }), "HTTP 200, unreadable"], [answer("<html>"), "HTTP 200, unreadable"], [down, "no answer"]] as const) {
    resetBlockscoutExplorerStateForTests();
    await discoverTokensFromExplorer(HOLDER, "GNOSIS", reply);
    assert.deepEqual(lines.splice(0), [`[Blockscout] GNOSIS: ${line}`]);
  }
});
