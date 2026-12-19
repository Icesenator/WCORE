// Restauration d'une sauvegarde JSON de backup-db.cjs, avec sa preuve (audit du 11/11, D8 ;
// ROADMAP P2-REL-BACKUP-RESTORE-PROOF).
//
// Usage : cd apps/api && DATABASE_URL=<base vide, migrations appliquees> node restore-backup.cjs <wcore-backup-*.json> [--allow-remote]
//
// - Vise une base neuve : refuse une base qui a deja des comptes, ou une table qui contient une
//   ligne absente de la sauvegarde. Les seules lignes admises sont celles que posent les
//   migrations (scam_overrides, 18/05) : meme identifiant ou meme cle unique dans la sauvegarde,
//   qui les remplace (en production, cette ligne existait avant la migration, sous un autre id).
// - Refuse une base distante (autre que localhost) sans --allow-remote.
// - Recharge les modeles dans l'ordre de leurs cles etrangeres ; la reference d'un modele a
//   lui-meme (parrainage entre comptes) est posee une fois toutes ses lignes chargees.
// - Relit ensuite la base comme le fait la sauvegarde et compare, table par table, avec le
//   fichier : la restauration n'est prouvee que si tout est identique (code 0), sinon code 2.
//   Limite connue : une colonne JSON facultative qui contenait le JSON null revient en NULL SQL
//   (Prisma lit les deux comme null, la sauvegarde ne peut pas les distinguer).
'use strict';

const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');

const dbRequire = createRequire(path.join(__dirname, '..', '..', 'packages', 'db', 'package.json'));
const { BACKUP_MODELS, collectBackup, serializeBackup } = require('./backup-db.cjs');

const CHUNK = 200;

/**
 * Seules lignes tolerees dans la base cible : celles que posent les migrations, avec leur contenu
 * (hors identifiant et dates). Une autre ligne, ou une ligne de ce modele au contenu different, fait refuser.
 */
const MIGRATION_ROWS = {
  // 20260518103000_add_scam_override_contract
  scamOverride: [{ symbol: 'NEGED', contract: '0x4229c271c19ca5f319fb67b4bc8a40761a6d6299', approved: false }],
};
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

const delegateName = (modelName) => modelName[0].toLowerCase() + modelName.slice(1);

/** Champs de chaque modele, par nom de delegue Prisma (user, linkedWallet...), tires du DMMF. */
function modelFields(dmmf) {
  const out = {};
  for (const model of dmmf.datamodel.models) out[delegateName(model.name)] = model.fields;
  return out;
}

/** Cles uniques de chaque modele (identifiant, @unique, @@unique, @@id), en listes de champs. */
function uniqueKeys(dmmf) {
  const out = {};
  for (const model of dmmf.datamodel.models) {
    const keys = model.fields.filter((f) => f.isId || f.isUnique).map((f) => [f.name]);
    for (const key of model.uniqueFields || []) keys.push(key);
    if (model.primaryKey) keys.push(model.primaryKey.fields);
    out[delegateName(model.name)] = keys;
  }
  return out;
}

/** Remet une ligne lue dans le JSON dans les types attendus par Prisma (dates, BIGINT, JSON nul). */
function reviveRow(row, fields, Prisma) {
  const out = {};
  for (const field of fields) {
    if (field.kind !== 'scalar' && field.kind !== 'enum') continue;
    if (!(field.name in row)) continue;
    const value = row[field.name];
    if (value === null) {
      out[field.name] = field.type === 'Json' ? (field.isRequired ? Prisma.JsonNull : Prisma.DbNull) : null;
    } else if (field.type === 'DateTime') {
      out[field.name] = field.isList ? value.map((v) => new Date(v)) : new Date(value);
    } else if (field.type === 'BigInt') {
      out[field.name] = field.isList ? value.map((v) => BigInt(v)) : BigInt(value);
    } else {
      out[field.name] = value;
    }
  }
  return out;
}

/** Relations dont le modele porte la cle : { target, fields }. */
function foreignKeys(fieldsOf, model) {
  return fieldsOf[model]
    .filter((f) => f.kind === 'object' && Array.isArray(f.relationFromFields) && f.relationFromFields.length > 0)
    .map((f) => ({ target: delegateName(f.type), fields: f.relationFromFields }));
}

/** Ordre de chargement : chaque modele apres ceux qu'il reference (sa propre reference exceptee). */
function insertionOrder(models, fieldsOf) {
  const order = [];
  const state = new Map();
  const visit = (model, trail) => {
    if (state.get(model) === 'done') return;
    if (state.get(model) === 'active') throw new Error(`Cycle de cles etrangeres : ${[...trail, model].join(' -> ')}`);
    state.set(model, 'active');
    for (const fk of foreignKeys(fieldsOf, model)) {
      if (fk.target !== model && models.includes(fk.target)) visit(fk.target, [...trail, model]);
    }
    state.set(model, 'done');
    order.push(model);
  };
  for (const model of models) visit(model, []);
  return order;
}

/**
 * Recharge la sauvegarde dans une base vide. Renvoie le nombre de references internes posees
 * apres coup. Ne modifie rien si l'une des tables contient deja une ligne.
 */
async function restoreBackup(client, backup, { fieldsOf, keysOf = {}, Prisma, models = BACKUP_MODELS, migrationRows = MIGRATION_ROWS, log = () => {} }) {
  const missing = models.filter((m) => !Array.isArray(backup && backup.tables && backup.tables[m]));
  if (missing.length) throw new Error(`Tables absentes de la sauvegarde : ${missing.join(', ')}`);
  const seeded = {};
  for (const m of models) {
    if (!fieldsOf[m]) throw new Error(`Modele inconnu du schema : ${m}`);
    const count = await client[m].count();
    if (count === 0) continue;
    const refuse = () => new Error(`Base non vide (${m} : ${count} lignes) : une restauration n'ecrase rien.`);
    const idField = (fieldsOf[m].find((f) => f.isId) || {}).name;
    const expected = migrationRows[m];
    if (m === 'user' || !idField || !expected) throw refuse();
    const keys = keysOf[m] || fieldsOf[m].filter((f) => f.isId || f.isUnique).map((f) => [f.name]);
    // Une cle dont un champ est NULL n'identifie rien (Postgres admet plusieurs NULL).
    const keyOf = (row, key) => (key.some((k) => row[k] == null) ? null : key.map((k) => `${k}=${JSON.stringify(row[k])}`).join('&'));
    const inBackup = new Set(backup.tables[m].flatMap((row) => keys.map((key) => keyOf(row, key)).filter(Boolean)));
    const checked = new Set([idField, ...keys.flat(), ...expected.flatMap((e) => Object.keys(e))]);
    const existing = await client[m].findMany({ select: Object.fromEntries([...checked].map((k) => [k, true])) });
    const laidByMigration = (row) => expected.some((e) => Object.keys(e).every((k) => row[k] === e[k]));
    if (existing.some((row) => !laidByMigration(row) || !keys.some((key) => inBackup.has(keyOf(row, key))))) throw refuse();
    seeded[m] = { idField, ids: existing.map((row) => row[idField]), expected };
  }
  // Toute la sauvegarde est validee avant la premiere ecriture.
  const deferred = [];
  const prepared = [];
  for (const m of insertionOrder(models, fieldsOf)) {
    const fields = fieldsOf[m];
    const known = new Set(fields.map((f) => f.name));
    const selfFields = foreignKeys(fieldsOf, m).filter((fk) => fk.target === m).flatMap((fk) => fk.fields);
    const idField = (fields.find((f) => f.isId) || {}).name;
    if (selfFields.length && !idField) throw new Error(`${m} : reference a lui-meme sans identifiant simple`);
    const rows = backup.tables[m].map((row) => {
      const unknown = Object.keys(row).filter((k) => !known.has(k));
      if (unknown.length) throw new Error(`${m} : colonnes absentes du schema (${unknown.join(', ')})`);
      const data = reviveRow(row, fields, Prisma);
      const later = {};
      for (const f of selfFields) {
        if (data[f] != null) { later[f] = data[f]; data[f] = null; }
      }
      if (Object.keys(later).length) deferred.push({ model: m, where: { [idField]: data[idField] }, data: later });
      return data;
    });
    prepared.push({ m, rows });
  }
  // Une seule transaction quand le client en offre une : une erreur ne laisse pas une base a moitie rechargee.
  const write = async (db) => {
    for (const { m, rows } of prepared) {
      if (seeded[m]) {
        // Le contenu est reverifie au moment de supprimer : une ligne modifiee depuis le controle
        // n'est pas ecrasee, et la transaction est annulee.
        const { idField, ids, expected } = seeded[m];
        const { count } = await db[m].deleteMany({ where: { [idField]: { in: ids }, OR: expected } });
        if (count !== ids.length) throw new Error(`Base modifiee pendant la restauration (${m}) : rien n'est ecrase.`);
      }
      for (let i = 0; i < rows.length; i += CHUNK) await db[m].createMany({ data: rows.slice(i, i + CHUNK) });
      log(m, rows.length, seeded[m] ? seeded[m].ids.length : 0);
    }
    for (const d of deferred) await db[d.model].update({ where: d.where, data: d.data });
  };
  if (typeof client.$transaction === 'function') await client.$transaction(write, { maxWait: 60_000, timeout: 30 * 60_000 });
  else await write(client);
  return deferred.length;
}

/** Objet aux cles triees, pour comparer deux lignes sans dependre de l'ordre des cles. */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical(value[k])]));
  }
  return value;
}

/** Compare deux sauvegardes table par table (lignes identiques, ordre indifferent). */
function compareBackups(expected, actual, models = BACKUP_MODELS) {
  return models.map((model) => {
    const want = (expected.tables[model] || []).map((r) => JSON.stringify(canonical(r)));
    const got = (actual.tables[model] || []).map((r) => JSON.stringify(canonical(r)));
    const left = new Map();
    for (const s of got) left.set(s, (left.get(s) || 0) + 1);
    let missing = 0;
    for (const s of want) {
      const n = left.get(s);
      if (n) left.set(s, n - 1); else missing++;
    }
    const extra = got.length - (want.length - missing);
    return { model, expected: want.length, restored: got.length, missing, extra, ok: missing === 0 && extra === 0 };
  });
}

async function main(argv = process.argv.slice(2)) {
  const file = argv.find((a) => !a.startsWith('--'));
  if (!file) throw new Error('Usage : node restore-backup.cjs <wcore-backup-*.json> [--allow-remote]');
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) throw new Error('DATABASE_URL not set');
  const host = new URL(dbUrl).hostname;
  if (!LOCAL_HOSTS.has(host) && !argv.includes('--allow-remote')) {
    throw new Error(`Base distante (${host}) : ajouter --allow-remote pour la viser.`);
  }
  const { PrismaClient, Prisma } = dbRequire('@prisma/client');
  const fieldsOf = modelFields(Prisma.dmmf);
  const keysOf = uniqueKeys(Prisma.dmmf);
  const backup = JSON.parse(fs.readFileSync(file, 'utf8'));
  const client = new PrismaClient({ datasourceUrl: dbUrl });
  try {
    console.log(`Sauvegarde du ${backup.timestamp}, vers ${host}`);
    const deferred = await restoreBackup(client, backup, {
      fieldsOf, keysOf, Prisma, log: (m, n, replaced) => console.log(`  ${m}: ${n} lignes rechargees${replaced ? ` (dont ${replaced} posees par les migrations, remplacees)` : ''}`),
    });
    console.log(`  references internes posees apres coup : ${deferred}`);
    const reread = JSON.parse(serializeBackup(await collectBackup(client)));
    const report = compareBackups(backup, reread);
    for (const r of report) {
      console.log(`  ${r.ok ? 'OK' : 'ECART'} ${r.model}: ${r.expected} dans la sauvegarde, ${r.restored} relues` +
        (r.ok ? '' : `, ${r.missing} absentes ou differentes, ${r.extra} en trop`));
    }
    const ok = report.every((r) => r.ok);
    const total = report.reduce((sum, r) => sum + r.expected, 0);
    console.log(ok
      ? `RESTAURATION PROUVEE : ${report.length} tables, ${total} lignes relues a l'identique.`
      : 'RESTAURATION NON PROUVEE : ecarts ci-dessus.');
    return ok ? 0 : 2;
  } finally {
    await client.$disconnect();
  }
}

module.exports = { MIGRATION_ROWS, modelFields, uniqueKeys, reviveRow, foreignKeys, insertionOrder, restoreBackup, canonical, compareBackups, main };

if (require.main === module) {
  main().then((code) => process.exit(code), (error) => { console.error('FATAL:', error.message); process.exit(1); });
}
