import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const require = createRequire(import.meta.url);
const { BACKUP_MODELS, collectBackup, serializeBackup, latestBackupAgeMs, shouldSkipBackup, FRESH_BACKUP_MAX_AGE_MS } = require("../backup-db.cjs") as {
  BACKUP_MODELS: string[];
  collectBackup: (client: Record<string, unknown>) => Promise<{ tables: Record<string, unknown[]> }>;
  serializeBackup: (backup: unknown) => string;
  latestBackupAgeMs: (outDir: string, now?: number) => number | null;
  shouldSkipBackup: (outDir: string, opts?: { now?: number; force?: boolean }) => boolean;
  FRESH_BACKUP_MAX_AGE_MS: number;
};

test("backup is skipped only when a JSON backup younger than 20 h exists", () => {
  const dir = mkdtempSync(join(tmpdir(), "wcore-backup-test-"));
  try {
    const now = Date.UTC(2026, 11, 18, 6, 30);
    assert.equal(latestBackupAgeMs(join(dir, "missing")), null);
    assert.equal(shouldSkipBackup(dir, { now }), false, "empty folder: back up");
    const old = join(dir, "wcore-backup-2026-12-12T06-11-28-057Z.json");
    writeFileSync(old, "{}");
    utimesSync(old, new Date(now - 6 * 86400000), new Date(now - 6 * 86400000));
    writeFileSync(join(dir, "wcore-backup-2026-12-18T01-00-00-000Z.json.tmp"), "{}");
    assert.equal(shouldSkipBackup(dir, { now }), false, "old backup and leftover .tmp: back up");
    const fresh = join(dir, "wcore-backup-2026-12-18T01-00-00-000Z.json");
    writeFileSync(fresh, "{}");
    utimesSync(fresh, new Date(now - 4.5 * 3600000), new Date(now - 4.5 * 3600000));
    assert.equal(latestBackupAgeMs(dir, now), 4.5 * 3600000);
    assert.equal(shouldSkipBackup(dir, { now }), true, "backup at 2 h, logon at 6 h 30: skip");
    assert.equal(shouldSkipBackup(dir, { now, force: true }), false, "--force: back up");
    assert.equal(shouldSkipBackup(dir, { now: now + FRESH_BACKUP_MAX_AGE_MS }), false, "20 h later: back up");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the 20 h threshold is 20 h, written out rather than read from the constant under test", () => {
  const dir = mkdtempSync(join(tmpdir(), "wcore-backup-test-"));
  try {
    assert.equal(FRESH_BACKUP_MAX_AGE_MS, 20 * 60 * 60 * 1000);
    const at = Date.UTC(2026, 11, 18, 2, 0);
    const file = join(dir, "wcore-backup-2026-12-18T02-00-00-000Z.json");
    writeFileSync(file, "{}");
    utimesSync(file, new Date(at), new Date(at));
    assert.equal(shouldSkipBackup(dir, { now: at + 19 * 3600000 + 59 * 60000 }), true, "19 h 59 later: skip");
    assert.equal(shouldSkipBackup(dir, { now: at + 20 * 3600000 }), false, "20 h 00 later: back up");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("neither a folder named like a backup nor a file dated in the future skips a due backup", () => {
  const dir = mkdtempSync(join(tmpdir(), "wcore-backup-test-"));
  try {
    const now = Date.UTC(2026, 11, 18, 6, 30);
    mkdirSync(join(dir, "wcore-backup-directory.json"));
    assert.equal(latestBackupAgeMs(dir, now), null);
    assert.equal(shouldSkipBackup(dir, { now }), false, "folder only: back up");
    const future = join(dir, "wcore-backup-2026-12-19T00-00-00-000Z.json");
    writeFileSync(future, "{}");
    utimesSync(future, new Date(now + 3600000), new Date(now + 3600000));
    assert.equal(shouldSkipBackup(dir, { now }), false, "file dated in the future: back up");
    const fresh = join(dir, "wcore-backup-2026-12-18T02-00-00-000Z.json");
    writeFileSync(fresh, "{}");
    utimesSync(fresh, new Date(now - 4 * 3600000), new Date(now - 4 * 3600000));
    assert.equal(latestBackupAgeMs(dir, now), 4 * 3600000, "a real recent backup still counts next to a future-dated one");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("JSON backup writes BIGINT columns (kraken_call_state) as exact text", () => {
  const out = JSON.parse(serializeBackup({ tables: { krakenCallState: [{ keyId: "kraken:x", lastNonce: 9007199254740993n, leaseUntilMs: null }] } }));
  assert.deepEqual(out.tables.krakenCallState, [{ keyId: "kraken:x", lastNonce: "9007199254740993", leaseUntilMs: null }]);
});

test("JSON backup covers every Prisma schema model", () => {
  const schemaPath = fileURLToPath(new URL("../../../packages/db/prisma/schema.prisma", import.meta.url));
  const schema = readFileSync(schemaPath, "utf8");
  const expected = [...schema.matchAll(/^model\s+(\w+)\s*\{/gm)]
    .map((match) => match[1]![0]!.toLowerCase() + match[1]!.slice(1))
    .sort();
  assert.deepEqual([...BACKUP_MODELS].sort(), expected);
});

test("scheduled wrapper runs the JSON backup directly and propagates failure", () => {
  const scriptPath = fileURLToPath(new URL("../../../scripts/backup-db-scheduled.ps1", import.meta.url));
  const script = readFileSync(scriptPath, "utf8");
  assert.match(script, /& node backup-db\.cjs/);
  assert.match(script, /\$code = \$LASTEXITCODE/);
  assert.match(script, /exit \$code/);
  assert.match(script, /send\.mjs/, "a failure is announced");
});

test("JSON backup fails instead of returning partial data on query failure", async () => {
  const client = Object.fromEntries(BACKUP_MODELS.map((name) => [name, {
    findMany: async () => name === "scanJob" ? Promise.reject(new Error("query unavailable")) : [{ id: name }],
  }]));

  await assert.rejects(() => collectBackup(client), /Backup query failed for scanJob: query unavailable/);
});

test("JSON backup fails when a configured Prisma model is missing", async () => {
  const client = Object.fromEntries(BACKUP_MODELS.slice(1).map((name) => [name, { findMany: async () => [] }]));
  await assert.rejects(() => collectBackup(client), /Prisma model unavailable: user/);
});

// A client generated before a schema change either fails on a new table or, worse,
// silently leaves a new column out of the backup.
const { isClientStale, ensureFreshClient } = require("../backup-db.cjs") as {
  isClientStale: (source: string, generated: string | null) => boolean;
  ensureFreshClient: (deps: { read: () => [string, string | null]; generate: () => void }) => boolean;
};

const SCHEMA = "model User {\n  id String @id\n  score Int\n}\n";

test("a client is stale when its schema differs, not when only spacing differs", () => {
  assert.equal(isClientStale(SCHEMA, "model User {\r\n  id    String @id\r\n\r\n  score Int\r\n}\r\n"), false);
  assert.equal(isClientStale(SCHEMA, "model User {\n  id String @id\n}\n"), true, "a column is missing");
  assert.equal(isClientStale(SCHEMA, null), true, "no generated client");
});

test("the client is regenerated only when stale, and a failed or useless generate stops the backup", () => {
  let calls = 0;
  assert.equal(ensureFreshClient({ read: () => [SCHEMA, SCHEMA], generate: () => { calls++; } }), false);
  assert.equal(calls, 0);

  let generated: string | null = null;
  assert.equal(ensureFreshClient({ read: () => [SCHEMA, generated], generate: () => { generated = SCHEMA; } }), true);

  assert.throws(() => ensureFreshClient({ read: () => [SCHEMA, null], generate: () => { throw new Error("EPERM"); } }), /EPERM/);
  assert.throws(() => ensureFreshClient({ read: () => [SCHEMA, null], generate: () => {} }), /still out of date/);
});

test("a line break is part of the schema: it ends a comment", () => {
  assert.equal(isClientStale("// to add score Int?\n", "// to add\nscore Int?\n"), true);
});

test("spacing inside a quoted string is part of the schema", () => {
  assert.equal(isClientStale('a String @map("old  value")\n', 'a String @map("old value")\n'), true);
});

// Runs the real wrapper with a stub in place of the notification script.
function runWrapper({ path, configured, exitCode = 0 }: { path?: string; configured: boolean; exitCode?: number }) {
  const dir = mkdtempSync(join(tmpdir(), "wcore-wrapper-"));
  try {
    mkdirSync(join(dir, "scripts"));
    mkdirSync(join(dir, "apps", "api"), { recursive: true });
    const source = readFileSync(fileURLToPath(new URL("../../../scripts/backup-db-scheduled.ps1", import.meta.url)), "utf8");
    const stub = join(dir, "alert.js");
    const script = join(dir, "scripts", "backup-db-scheduled.ps1");
    writeFileSync(script, source.replace("D:\\ProjetIA\\tools\\ntfy\\send.mjs", stub));
    writeFileSync(stub, 'require("fs").writeFileSync(__dirname + "/alert.txt", "sent")');
    writeFileSync(join(dir, "apps", "api", "backup-db.cjs"), `process.exit(${exitCode})`);
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
      if (/^(BACKUP_)?DATABASE_URL$/i.test(key) || (path !== undefined && /^path$/i.test(key))) delete env[key];
    }
    if (path !== undefined) env.Path = path;
    if (configured) env.DATABASE_URL = "postgresql://localhost/none";
    const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const run = spawnSync(powershell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script], { env, encoding: "utf8" });
    const read = (file: string) => {
      try { return readFileSync(file, "utf8").replace(/\0/g, ""); } catch { return ""; }
    };
    return { status: run.status, alert: read(join(dir, "alert.txt")), log: read(join(dir, "backups", "backup-last.log")) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const windowsOnly = { skip: process.platform !== "win32" };

test("wrapper: success is silent, a failure keeps its code and is announced", windowsOnly, () => {
  assert.deepEqual([runWrapper({ configured: true }).status, runWrapper({ configured: true }).alert], [0, ""]);
  const failed = runWrapper({ configured: true, exitCode: 3 });
  assert.deepEqual([failed.status, failed.alert], [3, "sent"]);
});

test("wrapper: a missing configuration is logged and announced", windowsOnly, () => {
  const run = runWrapper({ configured: false });
  assert.deepEqual([run.status, run.alert], [2, "sent"]);
  assert.match(run.log, /DATABASE_URL not set/);
});

test("wrapper: a runtime that cannot be started is a failure", windowsOnly, () => {
  const run = runWrapper({ configured: true, path: join(process.env.SystemRoot ?? "C:\\Windows", "System32") });
  assert.equal(run.status, 1);
  assert.match(run.log, /could not be started/);
});

test("the setup script registers the task that actually runs", () => {
  const script = readFileSync(fileURLToPath(new URL("../../../scripts/setup-backup-task.ps1", import.meta.url)), "utf8");
  assert.match(script, /backup-db-invisible\.vbs/);
  assert.match(script, /-Daily -At 19:50/);
  assert.match(script, /-AtLogOn/);
});
