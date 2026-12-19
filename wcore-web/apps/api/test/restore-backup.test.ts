// P2-REL-BACKUP-RESTORE-PROOF (audit du 11/11, D8) : restore-backup.cjs recharge une sauvegarde
// JSON dans une base vide puis prouve, par relecture, que tout est revenu a l'identique.
// Ces tests couvrent la logique sans base ; la preuve sur une vraie sauvegarde est au journal.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
type Field = { name: string; kind: string; type: string; isRequired?: boolean; isList?: boolean; isId?: boolean; isUnique?: boolean; relationFromFields?: string[] };
type Fields = Record<string, Field[]>;
const restore = require("../restore-backup.cjs") as {
  modelFields: (dmmf: unknown) => Fields;
  uniqueKeys: (dmmf: unknown) => Record<string, string[][]>;
  reviveRow: (row: Record<string, unknown>, fields: Field[], prisma: unknown) => Record<string, unknown>;
  insertionOrder: (models: string[], fieldsOf: Fields) => string[];
  restoreBackup: (client: unknown, backup: unknown, opts: { fieldsOf: Fields; keysOf?: Record<string, string[][]>; Prisma: unknown; models?: string[]; migrationRows?: Record<string, Array<Record<string, unknown>>> }) => Promise<number>;
  MIGRATION_ROWS: Record<string, Array<Record<string, unknown>>>;
  compareBackups: (a: unknown, b: unknown, models?: string[]) => Array<{ model: string; ok: boolean; missing: number; extra: number }>;
};
const { BACKUP_MODELS } = require("../backup-db.cjs") as { BACKUP_MODELS: string[] };

const NULLS = { DbNull: "<DbNull>", JsonNull: "<JsonNull>" };
const FIELDS: Fields = {
  user: [
    { name: "id", kind: "scalar", type: "String", isRequired: true, isId: true },
    { name: "createdAt", kind: "scalar", type: "DateTime", isRequired: true },
    { name: "referredById", kind: "scalar", type: "String" },
    { name: "referrer", kind: "object", type: "User", relationFromFields: ["referredById"] },
  ],
  post: [
    { name: "id", kind: "scalar", type: "String", isRequired: true, isId: true },
    { name: "slug", kind: "scalar", type: "String", isRequired: true, isUnique: true },
    { name: "userId", kind: "scalar", type: "String", isRequired: true },
    { name: "user", kind: "object", type: "User", relationFromFields: ["userId"] },
    { name: "nonce", kind: "scalar", type: "BigInt", isRequired: true },
    { name: "payload", kind: "scalar", type: "Json" },
    { name: "body", kind: "scalar", type: "Json", isRequired: true },
  ],
};

function fakeClient(initial: Record<string, Array<Record<string, unknown>>> = {}) {
  const calls: string[] = [];
  const rows: Record<string, Array<Record<string, unknown>>> = { user: [...(initial.user ?? [])], post: [...(initial.post ?? [])] };
  const delegate = (m: string) => ({
    count: async () => rows[m]!.length,
    findMany: async ({ select }: { select: Record<string, true> }) => rows[m]!.map((r) => Object.fromEntries(Object.keys(select).map((k) => [k, r[k]]))),
    deleteMany: async ({ where }: { where: { id: { in: string[] }; OR?: Array<Record<string, unknown>> } }) => {
      calls.push(`delete ${m} ${where.id.in.join(",")}`);
      const hit = (r: Record<string, unknown>) => where.id.in.includes(r.id as string) && (!where.OR || where.OR.some((e) => Object.entries(e).every(([k, v]) => r[k] === v)));
      const before = rows[m]!.length;
      rows[m] = rows[m]!.filter((r) => !hit(r));
      return { count: before - rows[m]!.length };
    },
    createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => { calls.push(`create ${m} ${data.length}`); rows[m]!.push(...data); },
    update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
      calls.push(`update ${m} ${where.id}`);
      Object.assign(rows[m]!.find((r) => r.id === where.id)!, data);
    },
  });
  return { client: { user: delegate("user"), post: delegate("post") }, calls, rows };
}

const BACKUP = {
  timestamp: "2026-12-12T07:11:22.000Z",
  tables: {
    post: [{ id: "p1", slug: "hello", userId: "u2", nonce: "9007199254740993", payload: null, body: null }],
    user: [
      { id: "u1", createdAt: "2026-11-01T10:00:00.000Z", referredById: "u2" },
      { id: "u2", createdAt: "2026-11-02T10:00:00.000Z", referredById: null },
    ],
  },
};

test("loads a model after the ones it references, its own reference excepted", () => {
  assert.deepEqual(restore.insertionOrder(["post", "user"], FIELDS), ["user", "post"]);
});

test("revives dates, exact BIGINT and the two kinds of JSON null", () => {
  const user = restore.reviveRow(BACKUP.tables.user[0]!, FIELDS.user!, NULLS);
  assert.ok(user.createdAt instanceof Date);
  assert.equal((user.createdAt as Date).toISOString(), "2026-11-01T10:00:00.000Z");
  assert.equal("referrer" in user, false, "relation fields are not written");
  const post = restore.reviveRow(BACKUP.tables.post[0]!, FIELDS.post!, NULLS);
  assert.equal(post.nonce, 9007199254740993n);
  assert.equal(post.payload, "<DbNull>");
  assert.equal(post.body, "<JsonNull>");
});

test("restores in order and sets a self reference once every row exists", async () => {
  const { client, calls, rows } = fakeClient();
  const deferred = await restore.restoreBackup(client, BACKUP, { fieldsOf: FIELDS, Prisma: NULLS, models: ["post", "user"] });
  assert.equal(deferred, 1);
  assert.deepEqual(calls, ["create user 2", "create post 1", "update user u1"]);
  assert.equal(rows.user!.find((r) => r.id === "u1")!.referredById, "u2");
});

test("refuses a database that already holds rows, before writing anything", async () => {
  const foreignRow = fakeClient({ post: [{ id: "p9", slug: "other" }] });
  await assert.rejects(restore.restoreBackup(foreignRow.client, BACKUP, { fieldsOf: FIELDS, Prisma: NULLS, models: ["post", "user"] }), /Base non vide \(post : 1/);
  assert.deepEqual(foreignRow.calls, []);
  const accounts = fakeClient({ user: [{ id: "u1" }] });
  await assert.rejects(restore.restoreBackup(accounts.client, BACKUP, { fieldsOf: FIELDS, Prisma: NULLS, models: ["post", "user"] }), /Base non vide \(user : 1/);
  assert.deepEqual(accounts.calls, []);
});

const SEEDED = { post: [{ slug: "hello", userId: "u2" }] };

test("replaces a row laid by a migration, known to the backup by its id or a unique key", async () => {
  // As in production: the migration's row (scam_overrides, NEGED) has another id than the backup's, same unique symbol.
  const { client, calls, rows } = fakeClient({ post: [{ id: "seed-1", slug: "hello", userId: "u2", nonce: 1n, payload: null, body: "seed" }] });
  await restore.restoreBackup(client, BACKUP, { fieldsOf: FIELDS, Prisma: NULLS, models: ["post", "user"], migrationRows: SEEDED });
  assert.deepEqual(calls, ["create user 2", "delete post seed-1", "create post 1", "update user u1"]);
  assert.deepEqual(rows.post!.map((r) => [r.id, r.nonce]), [["p1", 9007199254740993n]], "the backup's row replaces the seeded one");
});

test("a row sharing a key with the backup is refused unless a migration lays exactly that row", async () => {
  const seeded = { id: "seed-1", slug: "hello", userId: "u2", nonce: 1n, payload: null, body: "seed" };
  // Same unique key, other content: a business row, never overwritten.
  const changed = fakeClient({ post: [{ ...seeded, userId: "u9" }] });
  await assert.rejects(restore.restoreBackup(changed.client, BACKUP, { fieldsOf: FIELDS, Prisma: NULLS, models: ["post", "user"], migrationRows: SEEDED }), /Base non vide \(post : 1/);
  assert.deepEqual(changed.calls, []);
  // A model no migration seeds: refused even when the key matches.
  const unlisted = fakeClient({ post: [seeded] });
  await assert.rejects(restore.restoreBackup(unlisted.client, BACKUP, { fieldsOf: FIELDS, Prisma: NULLS, models: ["post", "user"] }), /Base non vide \(post : 1/);
  assert.deepEqual(unlisted.calls, []);
});

test("checks the whole backup before the first write, and writes in one transaction when offered", async () => {
  const seeded = fakeClient({ post: [{ id: "seed-1", slug: "hello", userId: "u2" }] });
  const drift = { tables: { ...BACKUP.tables, post: [{ ...BACKUP.tables.post[0], legacyColumn: 1 }] } };
  await assert.rejects(restore.restoreBackup(seeded.client, drift, { fieldsOf: FIELDS, Prisma: NULLS, models: ["post", "user"], migrationRows: SEEDED }), /colonnes absentes du schema \(legacyColumn\)/);
  assert.deepEqual(seeded.calls, [], "nothing deleted nor written when a later table is invalid");
  const { client, calls } = fakeClient();
  const withTx = { ...client, $transaction: async (fn: (db: unknown) => Promise<void>) => { calls.push("begin"); await fn(client); calls.push("commit"); } };
  await restore.restoreBackup(withTx, BACKUP, { fieldsOf: FIELDS, Prisma: NULLS, models: ["post", "user"] });
  assert.deepEqual(calls, ["begin", "create user 2", "create post 1", "update user u1", "commit"]);
});

test("a migration row changed after the check is not overwritten", async () => {
  const { client, calls, rows } = fakeClient({ post: [{ id: "seed-1", slug: "hello", userId: "u2", nonce: 1n, payload: null, body: "seed" }] });
  // Another writer changes the row between the check and the write.
  const racing = { ...client, $transaction: async (fn: (db: unknown) => Promise<void>) => { rows.post![0]!.userId = "u9"; await fn(client); } };
  await assert.rejects(restore.restoreBackup(racing, BACKUP, { fieldsOf: FIELDS, Prisma: NULLS, models: ["post", "user"], migrationRows: SEEDED }), /Base modifiee pendant la restauration \(post\)/);
  assert.equal(rows.post![0]!.userId, "u9", "the concurrent change survives");
  assert.ok(!calls.includes("create post 1"), "nothing is written over it");
});

test("refuses a backup with a column the schema does not know, or a missing table", async () => {
  const drift = { tables: { ...BACKUP.tables, user: [{ ...BACKUP.tables.user[1], legacyColumn: 1 }] } };
  await assert.rejects(restore.restoreBackup(fakeClient().client, drift, { fieldsOf: FIELDS, Prisma: NULLS, models: ["post", "user"] }), /colonnes absentes du schema \(legacyColumn\)/);
  await assert.rejects(restore.restoreBackup(fakeClient().client, { tables: { user: [] } }, { fieldsOf: FIELDS, Prisma: NULLS, models: ["post", "user"] }), /Tables absentes de la sauvegarde : post/);
});

test("comparison ignores row and key order, and catches a changed, missing or extra row", () => {
  const reordered = { tables: { user: [{ referredById: null, id: "u2", createdAt: "2026-11-02T10:00:00.000Z" }, BACKUP.tables.user[0]], post: BACKUP.tables.post } };
  assert.ok(restore.compareBackups(BACKUP, reordered, ["user", "post"]).every((r) => r.ok));
  const changed = { tables: { user: [{ ...BACKUP.tables.user[0], referredById: null }, BACKUP.tables.user[1]], post: [] } };
  const [user, post] = restore.compareBackups(BACKUP, changed, ["user", "post"]);
  assert.deepEqual([user!.ok, user!.missing, user!.extra], [false, 1, 1]);
  assert.deepEqual([post!.ok, post!.missing, post!.extra], [false, 1, 0]);
});

test("the real schema has a load order covering every backed-up model, without a cycle", () => {
  const dbRequire = createRequire(new URL("../../../packages/db/package.json", import.meta.url));
  const { Prisma } = dbRequire("@prisma/client") as { Prisma: { dmmf: unknown } };
  const fieldsOf = restore.modelFields(Prisma.dmmf);
  const order = restore.insertionOrder(BACKUP_MODELS, fieldsOf);
  assert.deepEqual([...order].sort(), [...BACKUP_MODELS].sort());
  assert.ok(order.indexOf("user") < order.indexOf("linkedWallet"));
  assert.ok(order.indexOf("cexAccount") < order.indexOf("cexHolding"));
  assert.ok(order.indexOf("gmContract") < order.indexOf("onchainGm"));
  // The row laid by migration 20260518103000 is recognised by its unique (symbol, contract).
  assert.deepEqual(restore.uniqueKeys(Prisma.dmmf).scamOverride, [["id"], ["symbol", "contract"]]);
  // Every tolerated migration row names a backed-up model and only its real columns.
  for (const [model, expected] of Object.entries(restore.MIGRATION_ROWS)) {
    assert.ok(BACKUP_MODELS.includes(model), model);
    const names = new Set(fieldsOf[model]!.map((f) => f.name));
    for (const row of expected) for (const k of Object.keys(row)) assert.ok(names.has(k), `${model}.${k}`);
  }
});

test("a composite unique key matches a seeded row; a NULL part never does", async () => {
  const keysOf = { post: [["id"], ["slug", "userId"]] };
  const migrationRows = { post: [{ slug: "hello" }] }; // the content matches: only the key decides
  const matching = fakeClient({ post: [{ id: "seed-1", slug: "hello", userId: "u2" }] });
  await restore.restoreBackup(matching.client, BACKUP, { fieldsOf: FIELDS, keysOf, Prisma: NULLS, models: ["post", "user"], migrationRows });
  assert.ok(matching.calls.includes("delete post seed-1"));
  const nullPart = fakeClient({ post: [{ id: "seed-1", slug: "hello", userId: null }] });
  await assert.rejects(restore.restoreBackup(nullPart.client, BACKUP, { fieldsOf: FIELDS, keysOf, Prisma: NULLS, models: ["post", "user"], migrationRows }), /Base non vide \(post : 1/);
});
