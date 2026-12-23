// Run: node --import tsx --test packages/core/src/rpc/client.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readBoundedJson, readBoundedText } from "./bounded-json.js";
import { RpcClient } from "./client.js";

/** A body sent piece by piece; `read` counts what was really pulled. */
function streamed(piece: string, pieces: number) {
  const seen = { read: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (seen.read >= pieces) return controller.close();
      seen.read += 1;
      controller.enqueue(new TextEncoder().encode(piece));
    },
    cancel() { seen.cancelled = true; },
  });
  return { res: new Response(body, { status: 200 }), seen };
}

test("readBoundedJson reads a normal answer and stops an endless one", async () => {
  assert.deepEqual(await readBoundedJson(new Response('\uFEFF{"a":"é"}'), 100), { a: "é" });
  const { res, seen } = streamed("x".repeat(1000), 1_000_000);
  await assert.rejects(readBoundedJson(res, 10_000), /larger than 10000 bytes/);
  assert.ok(seen.read < 20, `${seen.read} pieces read`);
  assert.equal(seen.cancelled, true);
});

test("a node's answer is read on the node itself: no redirect is followed", async () => {
  let redirect: string | undefined;
  const client = new RpcClient((async (_url: string, init: RequestInit) => {
    redirect = init.redirect;
    return new Response('{"jsonrpc":"2.0","id":1,"result":"0x1"}');
  }) as unknown as typeof fetch);
  assert.equal(await client.call("https://rpc.example", "eth_chainId"), "0x1");
  assert.equal(redirect, "error");
});

test("a text answer is read up to a limit, or refused past it", async () => {
  assert.equal(await readBoundedText(new Response("abcdef"), 6), "abcdef");
  assert.equal(await readBoundedText(new Response("abcdef"), 4, { truncate: true }), "abcd");
  await assert.rejects(readBoundedText(new Response("abcdef"), 4), /larger than 4 bytes/);
});
