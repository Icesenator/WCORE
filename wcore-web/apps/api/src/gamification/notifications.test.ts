// Run: node --import tsx --test apps/api/src/gamification/notifications.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import Fastify from "fastify";
import { registerNotificationRoutes } from "./notifications.js";

test("a stream closed before its first snapshot leaves no timer behind", async (t) => {
  let release: () => void = () => undefined;
  const slow = new Promise<void>((resolve) => { release = resolve; });
  let reads = 0;
  const prisma = { notification: {
    deleteMany: async () => ({ count: 0 }), count: async () => 0,
    findMany: async () => { reads += 1; await slow; return []; },
  } };
  const app = Fastify();
  app.addHook("onRequest", async (req) => { (req as unknown as { user: unknown }).user = { id: "u", address: "0x1" }; });
  await registerNotificationRoutes(app, prisma as never);
  const live = new Set<unknown>();
  const { setInterval: set, clearInterval: clear } = globalThis;
  t.mock.method(globalThis, "setInterval", ((fn: () => void, ms: number) => { const id = set(fn, ms); if (ms === 25_000) live.add(id); return id; }) as never);
  t.mock.method(globalThis, "clearInterval", ((id: never) => { live.delete(id); clear(id); }) as never);
  try {
    const { token } = (await app.inject({ method: "POST", url: "/api/notifications/stream-token" })).json() as { token: string };
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as { port: number };
    const client = request({ port, host: "127.0.0.1", path: `/api/notifications/stream?token=${token}` });
    client.on("error", () => undefined);
    client.end();
    while (reads === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    client.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(live.size, 0);
  } finally {
    for (const id of live) clear(id as never);
    app.server.closeAllConnections();
    await app.close();
  }
});
