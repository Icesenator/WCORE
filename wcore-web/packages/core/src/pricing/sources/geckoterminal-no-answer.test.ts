import { test } from "node:test";
import assert from "node:assert/strict";
import { GeckoTerminalPriceSource } from "./geckoterminal.js";

async function warnings(run: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const warn = console.warn;
  console.warn = (line: unknown) => { lines.push(String(line)); };
  try {
    await run();
    await new Promise((resolve) => setTimeout(resolve, 900));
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

test("an answer whose body cannot be read is counted, and the error still reaches the caller", async () => {
  const gt = source(async () => new Response("<html>busy</html>", { status: 200 }));
  let prices: Map<string, number> | undefined;
  const lines = await warnings(async () => { prices = await gt.batchTokenPrices("base", contracts(1)); });
  assert.deepEqual(lines, ['[gecko] no answer: {"body":1}']);
  assert.equal(prices?.size, 0);
});

test("a valid answer logs nothing", async () => {
  const gt = source(async () => Response.json({ data: { attributes: { token_prices: {} } } }));
  const lines = await warnings(() => gt.batchTokenPrices("base", contracts(1)));
  assert.deepEqual(lines, []);
});

test("every instance adds to the same line, and the count starts again after it", async () => {
  const busy = async () => new Response("", { status: 429 });
  const lines = await warnings(async () => {
    await source(busy).batchTokenPrices("base", contracts(1));
    await source(busy).batchTokenPrices("base", contracts(1));
  });
  assert.deepEqual(lines, ['[gecko] no answer: {"429":2}']);
  assert.deepEqual(await warnings(() => source(busy).batchTokenPrices("base", contracts(1))), ['[gecko] no answer: {"429":1}']);
});

test("the report also says which endpoint was asked, and how often it did not answer", async () => {
  let call = 0;
  const gt = source(async () => (call++ === 0 ? Response.json({ data: { attributes: { token_prices: {} } } }) : new Response("", { status: 429 })));
  const lines: string[] = [];
  const warn = console.warn;
  console.warn = (line: unknown) => { lines.push(String(line)); };
  try {
    await gt.batchTokenPrices("base", contracts(1));
    await gt.batchTokenPrices("base", contracts(2));
    await new Promise((resolve) => setTimeout(resolve, 900));
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(lines.filter((line) => line.startsWith("[gecko-calls]")), ['[gecko-calls] {"simple":{"sent":1,"unanswered":0},"batch":{"sent":1,"unanswered":1}}']);
});

async function callLines(run: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const warn = console.warn;
  console.warn = (line: unknown) => { lines.push(String(line)); };
  try {
    await run();
    await new Promise((resolve) => setTimeout(resolve, 900));
  } finally {
    console.warn = warn;
  }
  return lines.filter((line) => line.startsWith("[gecko-calls]"));
}

test("a call still in flight when a report goes out is counted whole in the next one", async () => {
  let release: (() => void) | undefined;
  let call = 0;
  const gt = source(async () => {
    if (call++ === 0) await new Promise<void>((resolve) => { release = resolve; });
    return new Response("", { status: 429 });
  });
  let slow: Promise<unknown> | undefined;
  const first = await callLines(async () => {
    slow = gt.batchTokenPrices("base", contracts(2));
    await gt.batchTokenPrices("base", contracts(1));
  });
  const second = await callLines(async () => { release?.(); await slow; });
  assert.deepEqual(first, ['[gecko-calls] {"simple":{"sent":1,"unanswered":1}}']);
  assert.deepEqual(second, ['[gecko-calls] {"batch":{"sent":1,"unanswered":1}}']);
});

test("an answer whose body cannot be read is not counted as answered for its endpoint", async () => {
  const gt = source(async () => new Response("<html>busy</html>", { status: 200 }));
  const lines = await callLines(() => gt.batchTokenPrices("base", contracts(1)));
  assert.deepEqual(lines, ['[gecko-calls] {"simple":{"sent":1,"unanswered":1}}']);
});

test("a body still being read when a report goes out is counted whole in the next one", async () => {
  let fail: (() => void) | undefined;
  let call = 0;
  const gt = source(async () => {
    if (call++ > 0) return new Response("", { status: 429 });
    const body = new ReadableStream({ start: (controller) => { fail = () => controller.error(new Error("cut")); } });
    return new Response(body, { status: 200 });
  });
  let slow: Promise<unknown> | undefined;
  const first = await callLines(async () => {
    slow = gt.batchTokenPrices("base", contracts(2));
    await gt.batchTokenPrices("base", contracts(1));
  });
  const second = await callLines(async () => { fail?.(); await slow; });
  assert.deepEqual(first, ['[gecko-calls] {"simple":{"sent":1,"unanswered":1}}']);
  assert.deepEqual(second, ['[gecko-calls] {"batch":{"sent":1,"unanswered":1}}']);
});

test("the per-token path counts its token and pool calls under their own endpoint", async () => {
  const gt = source(async () => new Response("", { status: 429 }));
  const lines = await callLines(() => gt.getTokenPriceUsd({ chain: "base", contract: contracts(1)[0]!, symbol: "X", decimals: 18 }));
  assert.deepEqual(lines, ['[gecko-calls] {"simple":{"sent":1,"unanswered":1},"tokens":{"sent":1,"unanswered":1},"pools":{"sent":1,"unanswered":1}}']);
});
