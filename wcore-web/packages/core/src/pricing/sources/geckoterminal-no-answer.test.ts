import { test } from "node:test";
import assert from "node:assert/strict";
import { GeckoTerminalPriceSource } from "./geckoterminal.js";

async function warnings(run: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const warn = console.warn;
  console.warn = (line: unknown) => { lines.push(String(line)); };
  try {
    await run();
    await new Promise((resolve) => setTimeout(resolve, 600));
  } finally {
    console.warn = warn;
  }
  return lines.filter((line) => line.startsWith("[gecko]"));
}

const source = (answer: () => Promise<Response>, maxCallsPerWindow = 10) =>
  new GeckoTerminalPriceSource(undefined, answer as typeof fetch, { maxCallsPerWindow, reportDelayMs: 500 });

const contracts = (n: number) => Array.from({ length: n }, (_, i) => `0x${String(i + 1).padStart(40, "0")}`);

test("calls GeckoTerminal does not answer are counted on one line", async () => {
  const statuses = [429, 429, 503];
  let call = 0;
  const gt = source(async () => new Response("", { status: statuses[call++] }));
  const lines = await warnings(async () => {
    for (const contract of contracts(3)) await gt.batchTokenPrices("base", [contract]);
  });
  assert.deepEqual(lines, ['[gecko] no answer: {"429":2,"503":1}']);
});

test("a network failure and a call the local limit refuses are counted too", async () => {
  const gt = source(async () => { throw new Error("aborted"); }, 1);
  const lines = await warnings(async () => {
    for (const contract of contracts(2)) await gt.batchTokenPrices("base", [contract]);
  });
  assert.deepEqual(lines, ['[gecko] no answer: {"network":1,"local-limit":1}']);
});

test("an unknown token is an answer and logs nothing", async () => {
  const gt = source(async () => new Response("", { status: 404 }));
  const lines = await warnings(() => gt.batchTokenPrices("base", contracts(1)));
  assert.deepEqual(lines, []);
});
