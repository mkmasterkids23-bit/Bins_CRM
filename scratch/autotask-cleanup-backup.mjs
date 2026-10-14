// Phase 1 of the "no automatic tasks" cleanup: take restore-able backups of
// every task in BOTH stores before a single row is deleted.
//
//   crm.sqlite                       -> scratch/crm.sqlite.before-autotask-*.sqlite
//   public.tasks (Supabase)          -> scratch/supabase-tasks-backup-*.json
//   local tasks table                -> scratch/local-tasks-backup-*.json
//
// Exits non-zero (and deletes nothing) if either store's task count is zero or
// the two backups do not agree on how many rows they captured.
import { copyFileSync, writeFileSync, readFileSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const dsn = (readFileSync('.env', 'utf8').match(/^SUPABASE_DATABASE_URL\s*=\s*"?(.+?)"?\s*$/m) || [])[1];
if (!dsn) throw new Error('SUPABASE_DATABASE_URL missing from .env');

// --- local sqlite -----------------------------------------------------------
const localDb = new DatabaseSync('crm.sqlite', { readOnly: true });
const localTasks = localDb.prepare('SELECT * FROM tasks ORDER BY id').all();
const localRules = localDb
  .prepare('SELECT id, name, trigger_event, is_active FROM automation_rules ORDER BY id')
  .all();
const localLogs = localDb.prepare('SELECT COUNT(*) AS c FROM automation_logs').get().c;
localDb.close();

if (localTasks.length === 0) throw new Error('Refusing to continue: local tasks table is already empty.');

// --- supabase ---------------------------------------------------------------
const client = new pg.Client({ connectionString: dsn, connectionTimeoutMillis: 20000 });
await client.connect();
let remoteTasks = [];
let remoteRules = [];
try {
  remoteTasks = (await client.query('SELECT * FROM public.tasks ORDER BY id')).rows;
  remoteRules = (
    await client.query('SELECT id, name, trigger_event, is_active FROM public.automation_rules ORDER BY id')
  ).rows;
} finally {
  await client.end();
}

if (remoteTasks.length === 0) throw new Error('Refusing to continue: Supabase tasks table is already empty.');

// --- write backups ----------------------------------------------------------
const dbCopy = `scratch/crm.sqlite.before-autotask-${stamp}.sqlite`;
const remoteJson = `scratch/supabase-tasks-backup-${stamp}.json`;
const localJson = `scratch/local-tasks-backup-${stamp}.json`;

copyFileSync('crm.sqlite', dbCopy);
writeFileSync(remoteJson, JSON.stringify(remoteTasks, null, 2));
writeFileSync(localJson, JSON.stringify({ tasks: localTasks, automation_logs_rows: localLogs }, null, 2));

// --- verify backups actually captured everything ----------------------------
const copied = new DatabaseSync(dbCopy, { readOnly: true });
const copiedCount = copied.prepare('SELECT COUNT(*) AS c FROM tasks').get().c;
copied.close();

const remoteBackedUp = JSON.parse(readFileSync(remoteJson, 'utf8')).length;
const localBackedUp = JSON.parse(readFileSync(localJson, 'utf8')).tasks.length;

const ok =
  copiedCount === localTasks.length &&
  remoteBackedUp === remoteTasks.length &&
  localBackedUp === localTasks.length &&
  statSync(dbCopy).size > 0;

console.log('local tasks            :', localTasks.length);
console.log('supabase tasks         :', remoteTasks.length);
console.log('db copy rows           :', copiedCount, `(${dbCopy}, ${(statSync(dbCopy).size / 1024).toFixed(0)} KB)`);
console.log('supabase backup rows   :', remoteBackedUp, `(${remoteJson})`);
console.log('local backup rows      :', localBackedUp, `(${localJson})`);
console.log('automation_logs (local):', localLogs, 'history rows — left untouched');
console.log('');
console.log('automation_rules, LOCAL:');
for (const r of localRules) console.log('   ', JSON.stringify(r));
console.log('automation_rules, SUPABASE:');
for (const r of remoteRules) console.log('   ', JSON.stringify(r));

if (!ok) throw new Error('Backup verification failed — NOT deleting anything.');
console.log('');
console.log('BACKUPS VERIFIED — safe to delete.');
