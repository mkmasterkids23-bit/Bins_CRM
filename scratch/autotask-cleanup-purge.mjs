// Final residue purge for the auto-task work. Run this ONLY with the server
// stopped: crm.sqlite is held in memory by sql.js and rewritten on save, so
// edits made while it is running are silently reverted.
//
// Removes every lead, company and activity row this session created as test
// data, from BOTH stores. Nothing else is touched.
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';

const PATTERNS = ['AUTOTASK-VERIFY%', 'CHATBOT-PROBE%', 'QA-%', 'TEST %', 'SYNC-%', 'RESILIENCE-%'];
// SQLite has no LIKE ANY(ARRAY[...]) — that is Postgres-only — so build an OR
// chain for the local side and keep the array form for Supabase.
const likeOr = (column) => PATTERNS.map(() => `${column} LIKE ?`).join(' OR ');
const likeParams = () => [...PATTERNS];
const dsn = (readFileSync('.env', 'utf8').match(/^SUPABASE_DATABASE_URL\s*=\s*"?(.+?)"?\s*$/m) || [])[1];
const pgPatterns = PATTERNS.map((p) => `'${p}'`).join(',');

// --- supabase ---------------------------------------------------------------
if (dsn) {
  const sql = new pg.Client({ connectionString: dsn, connectionTimeoutMillis: 20000 });
  await sql.connect();
  try {
    const clients = await sql.query(`DELETE FROM public.clients WHERE name LIKE ANY(ARRAY[${pgPatterns}])`);
    const companies = await sql.query(`DELETE FROM public.companies WHERE name LIKE ANY(ARRAY[${pgPatterns}])`);
    const tasks = await sql.query(`DELETE FROM public.tasks WHERE title LIKE ANY(ARRAY[${pgPatterns}])`);
    const left = Number((await sql.query('SELECT COUNT(*)::int AS c FROM public.tasks')).rows[0].c);
    const clientsLeft = Number((await sql.query(`SELECT COUNT(*)::int AS c FROM public.clients WHERE name LIKE ANY(ARRAY[${pgPatterns}])`)).rows[0].c);
    console.log(`supabase: clients removed=${clients.rowCount} (left=${clientsLeft}), companies removed=${companies.rowCount}, tasks removed=${tasks.rowCount} (left=${left})`);
  } finally {
    await sql.end();
  }
}

// --- local sqlite -----------------------------------------------------------
const db = new DatabaseSync('crm.sqlite');
try {
  const leadIds = db
    .prepare(`SELECT id FROM leads WHERE ${likeOr('name')}`)
    .all(...likeParams())
    .map((r) => Number(r.id));
  let activity = 0;
  for (const id of leadIds) {
    activity += db.prepare('DELETE FROM activity_log WHERE lead_id = ?').run(id).changes;
    db.prepare('DELETE FROM lead_co_assignments WHERE lead_id = ?').run(id);
    db.prepare('DELETE FROM tasks WHERE lead_id = ?').run(id);
    db.prepare('DELETE FROM leads WHERE id = ?').run(id);
  }
  const companies = db.prepare(`DELETE FROM companies WHERE ${likeOr('name')}`).run(...likeParams()).changes;
  const tasks = db.prepare(`DELETE FROM tasks WHERE ${likeOr('title')}`).run(...likeParams()).changes;

  console.log(`local: leads removed=${leadIds.length}, activity rows removed=${activity}, companies removed=${companies}, tasks removed=${tasks}`);
  console.log('');
  console.log('final state:');
  for (const [label, sql] of [
    ['leads (live)', 'SELECT COUNT(*) AS c FROM leads WHERE deleted_at IS NULL'],
    ['leads (all)  ', 'SELECT COUNT(*) AS c FROM leads'],
    ['tasks        ', 'SELECT COUNT(*) AS c FROM tasks'],
    ['rules active ', 'SELECT COUNT(*) AS c FROM automation_rules WHERE is_active = 1'],
    ['companies    ', 'SELECT COUNT(*) AS c FROM companies'],
    ['meetings     ', 'SELECT COUNT(*) AS c FROM meetings'],
    ['users        ', 'SELECT COUNT(*) AS c FROM users'],
    ['activity_log ', 'SELECT COUNT(*) AS c FROM activity_log'],
    ['automationlog', 'SELECT COUNT(*) AS c FROM automation_logs'],
  ]) {
    console.log(`   ${label}: ${db.prepare(sql).get().c}`);
  }
  const residue = db.prepare(`SELECT COUNT(*) AS c FROM leads WHERE ${likeOr('name')}`).get(...likeParams()).c;
  const taskResidue = db.prepare(`SELECT COUNT(*) AS c FROM tasks WHERE ${likeOr('title')}`).get(...likeParams()).c;
  console.log('');
  console.log(`residue left: leads=${residue}, tasks=${taskResidue}`);
  if (residue !== 0 || taskResidue !== 0) {
    console.log('WARNING: residue remains');
    process.exitCode = 1;
  }
} finally {
  db.close();
}
