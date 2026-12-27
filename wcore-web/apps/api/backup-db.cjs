// WCORE DB Backup — run from apps/api directory
// Usage: cd apps/api && DATABASE_URL=... pnpm exec tsx backup-db.cjs
// Requires: DATABASE_URL env var

const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');
const { execFileSync } = require('child_process');
const dbDir = path.join(__dirname, '..', '..', 'packages', 'db');
const dbRequire = createRequire(path.join(dbDir, 'package.json'));

const BACKUP_MODELS = [
  'user', 'linkedWallet', 'walletScan', 'scanJob', 'cexAccount', 'cexHolding',
  'quest', 'userQuest', 'badge', 'userBadge', 'customToken', 'scamOverride',
  'scamVerdict', 'scamScanLog',
  'gmContract', 'onchainGm', 'userChainGm', 'notification', 'ticket',
  'systemMetricSnapshot', 'opsEvent', 'funnelEventAggregate', 'sentinelState',
  'krakenCallState', 'revokedToken',
];

// kraken_call_state porte des BIGINT (nonce, horodatages) : JSON.stringify leverait sur un
// BigInt. Ils sont ecrits en texte, sans perte (jamais via un Number).
function serializeBackup(backup) {
  return JSON.stringify(backup, (_key, value) => (typeof value === 'bigint' ? value.toString() : value), 2);
}

async function collectBackup(client, timestamp = new Date().toISOString(), onModel = () => {}) {
  const backup = { timestamp, tables: {} };
  for (const modelName of BACKUP_MODELS) {
    const model = client[modelName];
    if (!model || typeof model.findMany !== 'function') {
      throw new Error(`Prisma model unavailable: ${modelName}`);
    }
    try {
      const rows = await model.findMany();
      backup.tables[modelName] = rows;
      onModel(modelName, rows.length);
    } catch (error) {
      throw new Error(`Backup query failed for ${modelName}: ${error.message}`, { cause: error });
    }
  }
  return backup;
}

// La tâche planifiée tourne à 19 h 50 et à l'ouverture de session. Une sauvegarde de moins de 20 h suffit : deux passages par jour réduiraient sinon
// l'historique gardé (7 fichiers) à trois jours et demi. --force passe outre.
const FRESH_BACKUP_MAX_AGE_MS = 20 * 60 * 60 * 1000;

// Only regular files count (a folder named like a backup proves nothing), and a file dated in
// the future (clock moved back) is ignored rather than taken as fresh.
function latestBackupAgeMs(outDir, now = Date.now()) {
  if (!fs.existsSync(outDir)) return null;
  const times = fs.readdirSync(outDir)
    .filter((f) => f.startsWith('wcore-backup-') && f.endsWith('.json'))
    .map((f) => fs.statSync(path.join(outDir, f)))
    .filter((st) => st.isFile() && st.mtimeMs <= now)
    .map((st) => st.mtimeMs);
  return times.length ? now - Math.max(...times) : null;
}

function shouldSkipBackup(outDir, { now = Date.now(), force = false } = {}) {
  if (force) return false;
  const age = latestBackupAgeMs(outDir, now);
  return age !== null && age >= 0 && age < FRESH_BACKUP_MAX_AGE_MS;
}

// git pull updates the schema but not the generated client. A stale client loses the whole
// backup on a new table, and silently leaves a new column out of it.
function isClientStale(source, generated) {
  // Line by line: a line break ends a comment. Spacing is collapsed outside quoted strings only,
  // inside one it names a column or a value.
  const tidy = (line) => line.replace(/("(?:\\.|[^"\\])*")|\s+/g, (_match, quoted) => quoted ?? ' ').trim();
  const flat = (schema) => schema.split(/\r?\n/).map(tidy).filter(Boolean).join('\n');
  return generated === null || flat(source) !== flat(generated);
}

function ensureFreshClient({ read, generate }) {
  if (!isClientStale(...read())) return false;
  generate();
  if (isClientStale(...read())) throw new Error('Prisma client still out of date after generate');
  return true;
}

// The generated schema sits in .prisma/client, next to the folder of the @prisma scope.
function readSchemas() {
  const source = fs.readFileSync(path.join(dbDir, 'prisma', 'schema.prisma'), 'utf8');
  const clientDir = path.dirname(dbRequire.resolve('@prisma/client/package.json'));
  const generated = path.join(clientDir, '..', '..', '.prisma', 'client', 'schema.prisma');
  return [source, fs.existsSync(generated) ? fs.readFileSync(generated, 'utf8') : null];
}

function generateClient() {
  console.log('Prisma client out of date, running prisma generate.');
  execFileSync(process.execPath, [dbRequire.resolve('prisma/build/index.js'), 'generate'], { cwd: dbDir, stdio: 'inherit' });
}

async function main() {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) throw new Error('DATABASE_URL not set');

  const outDir = path.join(__dirname, '..', '..', 'backups');
  if (shouldSkipBackup(outDir, { force: process.argv.includes('--force') })) {
    const hours = (latestBackupAgeMs(outDir) / 3600000).toFixed(1);
    console.log(`Recent backup exists (${hours} h old), skipping. Use --force to back up anyway.`);
    return;
  }

  ensureFreshClient({ read: readSchemas, generate: generateClient });
  const { PrismaClient } = dbRequire('@prisma/client');
  const p = new PrismaClient({ datasourceUrl: dbUrl });
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outFile = path.join(outDir, `wcore-backup-${timestamp}.json`);
  const tempFile = `${outFile}.tmp`;

  try {
    console.log('=== WCORE DB Backup (Prisma) ===');
    console.log(`Output: ${outFile}`);

    const backup = await collectBackup(p, new Date().toISOString(), (modelName, count) => {
      console.log(`  ${modelName}: ${count} rows`);
    });
    fs.writeFileSync(tempFile, serializeBackup(backup));
    fs.renameSync(tempFile, outFile);
    console.log(`Backup complete: ${outFile}`);

    // Cleanup old backups (keep last 7)
    const files = fs.readdirSync(outDir).filter(f => f.startsWith('wcore-backup')).sort().reverse();
    for (const old of files.slice(7)) {
      fs.unlinkSync(path.join(outDir, old));
      console.log(`Deleted old backup: ${old}`);
    }
  } catch (e) {
    try { fs.unlinkSync(tempFile); } catch { /* no temporary file to remove */ }
    console.error('FATAL:', e.message);
    process.exitCode = 1;
  } finally {
    await p.$disconnect();
  }
}

module.exports = { isClientStale, ensureFreshClient, readSchemas, BACKUP_MODELS, collectBackup, serializeBackup, latestBackupAgeMs, shouldSkipBackup, FRESH_BACKUP_MAX_AGE_MS };

if (require.main === module) {
  main().catch((error) => {
    console.error('FATAL:', error.message);
    process.exitCode = 1;
  });
}
