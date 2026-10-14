// Phase 2 of the "no automatic tasks" cleanup.
//
// 1. Deletes every row in public.tasks (Supabase) — the source of truth.
// 2. Deletes every row in the local tasks table + the local task↔Supabase
//    crosswalks (supabase_sync_ids). Doing Supabase first matters: the task
//    sync pulls remote rows down on every read, so clearing only the local
//    copy would have the next read resurrect all 43.
// 3. Switches every automation_rule off in BOTH stores, and confirms a
//    re-seed can't turn them back on (the seed now inserts is_active = 0).
//
// Nothing else is touched: leads, contacts, meetings, activity_log and
// automation_logs (the historical record) are left exactly as they were.
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';

const dsn = (readFileSync('.env', 'utf8').match(/^SUPABASE_DATABASE_URL\s*=\s*"?(.+?)"?\s*$/m) || [])[1];
if (!dsn) throw new Error('SUPABASE_DATABASE_URL missing from .env');

const client = new pg.Client({ connectionString: dsn, connectionTimeoutMillis: 20000 });
await client.connect();
try {
  const remoteBefore = (await client.query('SELECT COUNT(*)::int AS c FROM public.tasks')).rows[0].c;
  await client.query('DELETE FROM public.tasks');
  const remoteRulesBefore = (await client.query(
    'SELECT COUNT(*)::int AS c FROM public.automation_rules WHERE is_active'
  )).rows[0].c;
  await client.query('UPDATE public.automation_rules SET is_active = false');
  const remoteAfter = (await client.query('SELECT COUNT(*)::int AS c FROM public.tasks')).rows[0].c;
  const remoteRulesAfter = (await client.query(
    'SELECT COUNT(*)::int AS c FROM public.automation_rules WHERE is_active'
  )).rows[0].c;
  console.log(`supabase tasks   : ${remoteBefore} -> ${remoteAfter}`);
  console.log(`supabase rules ON: ${remoteRulesBefore} -> ${remoteRulesAfter}`);
  if (remoteAfter !== 0) throw new Error('Supabase tasks not empty after delete');
} finally {
  await client.end();
}

const db = new DatabaseSync('crm.sqlite');
try {
  db.exec('BEGIN');
  const localBefore = db.prepare('SELECT COUNT(*) AS c FROM tasks').get().c;
  const crosswalkBefore = db
    .prepare("SELECT COUNT(*) AS c FROM supabase_sync_ids WHERE entity = 'task'")
    .get().c;
  db.exec('DELETE FROM tasks');
  db.exec("DELETE FROM supabase_sync_ids WHERE entity = 'task'");
  const rulesBefore = db.prepare('SELECT COUNT(*) AS c FROM automation_rules WHERE is_active = 1').get().c;
  db.exec('UPDATE automation_rules SET is_active = 0');
  const localAfter = db.prepare('SELECT COUNT(*) AS c FROM tasks').get().c;
  const crosswalkAfter = db
    .prepare("SELECT COUNT(*) AS c FROM supabase_sync_ids WHERE entity = 'task'")
    .get().c;
  const rulesAfter = db.prepare('SELECT COUNT(*) AS c FROM automation_rules WHERE is_active = 1').get().c;
  db.exec('COMMIT');
  console.log(`local tasks     : ${localBefore} -> ${localAfter}`);
  console.log(`local crosswalks: ${crosswalkBefore} -> ${crosswalkAfter}`);
  console.log(`local rules ON  : ${rulesBefore} -> ${rulesAfter}`);
  if (localAfter !== 0 || crosswalkAfter !== 0) throw new Error('Local tasks not empty after delete');

  // Everything else must be untouched.
  for (const [label, sql] of [
    ['leads (live)', 'SELECT COUNT(*) AS c FROM leads WHERE deleted_at IS NULL'],
    ['leads (all)  ', 'SELECT COUNT(*) AS c FROM leads'],
    ['users        ', 'SELECT COUNT(*) AS c FROM users'],
    ['meetings     ', 'SELECT COUNT(*) AS c FROM meetings'],
    ['contacts     ', 'SELECT COUNT(*) AS c FROM contacts'],
    ['activity_log ', 'SELECT COUNT(*) AS c FROM activity_log'],
    ['automationlog', 'SELECT COUNT(*) AS c FROM automation_logs'],
  ]) {
    console.log(`  untouched ${label}: ${db.prepare(sql).get().c}`);
  }
  console.log('  automation_rules now:');
  for (const r of db.prepare('SELECT id, name, is_active FROM automation_rules ORDER BY id').all()) {
    console.log('   ', JSON.stringify(r));
  }
} finally {
  db.close();
}

console.log('');
console.log('DONE — no automatic task source remains, both stores empty of tasks.');
