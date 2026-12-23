import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import cookie from "@fastify/cookie";
import Fastify, { type FastifyInstance } from "fastify";
import jwt from "jsonwebtoken";
import { MemoryCacheStore } from "@wcore/core";
import { PrismaClient } from "@wcore/db";
import { TEST_JWT_SECRET } from "./test-secret.js";
import { authPlugin } from "./auth.js";

const url = process.env.DATABASE_URL;
const skip = url ? false : "DATABASE_URL absent";
const prisma = new PrismaClient({ datasources: { db: { url: url ?? "postgresql://x/x" } } });
const address = "0x" + randomUUID().replaceAll("-", "").padEnd(40, "0");
let userId = "";
const apps: FastifyInstance[] = [];

before(async () => { if (url) userId = (await prisma.user.create({ data: { address } })).id; });
after(async () => {
  await Promise.all(apps.map((app) => app.close()));
  if (url) await prisma.user.delete({ where: { id: userId } });
  await prisma.$disconnect();
});

/** One API process: its own cache, the shared database. */
async function api(db: unknown = prisma): Promise<FastifyInstance> {
  const app = Fastify();
  await app.register(cookie);
  await authPlugin(app, db as never, new MemoryCacheStore());
  app.get("/whoami", async (req, reply) => req.user ? { id: req.user.id } : reply.code(401).send({}));
  apps.push(app);
  return app;
}

type Cookies = { wcore_access: string; wcore_refresh: string };
function session(): Cookies {
  const sid = randomUUID();
  const sign = (type: string) => jwt.sign({ sub: userId, address, type, jti: randomUUID(), sid }, TEST_JWT_SECRET, { expiresIn: "1h" });
  return { wcore_access: sign("access"), wcore_refresh: sign("refresh") };
}
const whoami = async (app: FastifyInstance, cookies: Partial<Cookies>) => (await app.inject({ url: "/whoami", cookies: cookies as never })).statusCode;
async function refresh(app: FastifyInstance, cookies: Cookies): Promise<{ status: number; cookies: Cookies }> {
  const res = await app.inject({ method: "POST", url: "/api/auth/refresh", cookies: { ...cookies } });
  return { status: res.statusCode, cookies: Object.fromEntries(res.cookies.map((c) => [c.name, c.value])) as Cookies };
}

test("a signed-out session stays signed out when the cache has lost everything", { skip }, async () => {
  const mine = session();
  const app = await api();
  assert.equal(await whoami(app, mine), 200);
  assert.equal((await app.inject({ method: "POST", url: "/api/auth/logout", cookies: { ...mine } })).statusCode, 200);
  const restarted = await api();
  assert.equal(await whoami(restarted, mine), 401);
  assert.equal((await refresh(restarted, mine)).status, 401);
});

test("signing out ends every token of that sign-in, and no other session", { skip }, async () => {
  const app = await api();
  const first = session();
  const other = session();
  const renewed = await refresh(app, first);
  assert.equal(renewed.status, 200);
  const renewedAgain = await refresh(app, renewed.cookies);
  // Only the last refresh cookie is presented: an access token of the same sign-in kept elsewhere ends too.
  await app.inject({ method: "POST", url: "/api/auth/logout", cookies: { wcore_refresh: renewedAgain.cookies.wcore_refresh } });
  assert.equal(await whoami(app, renewedAgain.cookies), 401);
  assert.equal(await whoami(app, other), 200);
});

test("signing out says so when the session could not be ended", { skip }, async () => {
  const down = { user: prisma.user, revokedToken: { upsert: async () => { throw new Error("down"); }, findFirst: async () => null } };
  const res = await (await api(down)).inject({ method: "POST", url: "/api/auth/logout", cookies: { ...session() } });
  assert.equal(res.statusCode, 503);
});

test("a refresh token used again after a minute ends the whole session; two tabs renewing together do not", { skip }, async () => {
  const app = await api();
  const old = session();
  const { cookies: renewed } = await refresh(app, old);
  // The tabs share their cookies: the late one must leave those the first has just received.
  assert.deepEqual(await refresh(app, old), { status: 409, cookies: {} });
  assert.equal(await whoami(app, renewed), 200, "a second tab, the same second");

  const jti = (jwt.decode(old.wcore_refresh) as { jti: string }).jti;
  await prisma.revokedToken.update({ where: { id: jti }, data: { createdAt: new Date(Date.now() - 120_000) } });
  assert.equal((await refresh(app, old)).status, 401);
  assert.equal(await whoami(app, renewed), 401);
  assert.equal((await refresh(app, renewed)).status, 401);
});

test("a refresh the database cannot record is not a dead session", { skip }, async () => {
  const down = { user: prisma.user, revokedToken: { create: async () => { throw new Error("down"); }, findFirst: async () => null, findUnique: async () => null } };
  const res = await (await api(down)).inject({ method: "POST", url: "/api/auth/refresh", cookies: { ...session() } });
  assert.equal(res.statusCode, 503);
  assert.deepEqual(res.cookies, []);
});
