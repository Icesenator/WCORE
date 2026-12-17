// Run: node --import tsx --import ./set-test-env.js --test src/invalid-input.test.ts
// Audit du 11/11, A9 : une entree invalide rendait une erreur 500 (et le detail du schema) au lieu de 400.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { TEST_JWT_SECRET as JWT_SECRET } from "./test-secret.js";
import { app, prisma } from "./server.js";

const OWNER = "0x3800000000000000000000000000000000000003";
let userId = "";
const auth = () => ({ authorization: `Bearer ${jwt.sign({ sub: userId, address: OWNER, type: "access" }, JWT_SECRET, { expiresIn: "1h" })}` });

describe("invalid input answers 400, not 500", () => {
  before(async () => {
    await app.ready();
    await prisma.user.deleteMany({ where: { address: OWNER } });
    userId = (await prisma.user.create({ data: { address: OWNER } })).id;
  });
  after(async () => {
    await prisma.user.deleteMany({ where: { address: OWNER } });
    await app.close();
    await prisma.$disconnect();
  });

  test("a query parameter that breaks the schema", async () => {
    const res = await app.inject({ method: "GET", url: "/api/scans?page=abc", headers: auth() });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(JSON.parse(res.payload), { error: "invalid_request" });
  });

  test("a body that breaks the schema", async () => {
    const res = await app.inject({ method: "PATCH", url: "/api/wallets/clabcdefghijklmnopqrstuvw", headers: auth(), payload: { label: "" } });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(JSON.parse(res.payload), { error: "invalid_request" });
  });

  test("other errors keep Fastify's own answer (malformed JSON stays a 400 with its code)", async () => {
    const res = await app.inject({ method: "PATCH", url: "/api/wallets/clabcdefghijklmnopqrstuvw", headers: { ...auth(), "content-type": "application/json" }, payload: "{" });
    assert.equal(res.statusCode, 400);
    assert.equal((JSON.parse(res.payload) as { code?: string }).code, "FST_ERR_CTP_INVALID_JSON_BODY");
  });

  test("an unknown route is still a 404", async () => {
    const res = await app.inject({ method: "GET", url: "/api/does-not-exist" });
    assert.equal(res.statusCode, 404);
  });
});
