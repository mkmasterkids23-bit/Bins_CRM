// Final state check: production, Supabase and the local database must all be
// free of tasks and of this session's test rows.
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';

const BASE = 'https://leadtrack-crm.vercel.app';
const dsn = (readFileSync('.env', 'utf8').match(/^SUPABASE_DATABASE_URL\s*=\s*"?(.+?)"?\s*$/m) || [])[1];
let token = null;
const api = async (method, path, body, auth = true) => {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(auth && token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {}
  return { status: res.status, data };
};

const login = await api('POST', '/api/auth/login', { email: 'Admin@gmail.com', password: 'admin123' });
token = login.data?.token;

// Hit a few different production instances so the answer is not just one
// instance's memory.
const counts = [];
for (let i = 0; i < 6; i++) {
  const r = await api('GET', '/api/tasks');
  counts.push((r.data?.tasks || []).length);
}
console.log('production /api/tasks across 6 requests:', JSON.stringify(counts));
const rules = await api('GET', '/api/automations/rules');
console.log('production automation rules on:', (rules.data?.rules || []).filter((r) => r.is_active).length, 'of', (rules.data?.rules || []).length);

const sql = new pg.Client({ connectionString: dsn, connectionTimeoutMillis: 20000 });
await sql.connect();
try {
  const tasks = Number((await sql.query('SELECT COUNT(*)::int AS c FROM public.tasks')).rows[0].c);
  const badClients = (await sql.query(`SELECT name FROM public.clients WHERE name LIKE '%AUTOTASK-VERIFY%' OR name LIKE '%CHATBOT-PROBE%' OR name LIKE 'QA-%'`)).rows;
  const badTasks = (await sql.query(`SELECT title FROM public.tasks WHERE title LIKE '%VERIFY%' OR title LIKE '%PROBE%' OR title LIKE 'QA-%' OR title LIKE 'SYNC-%'`)).rows;
  const rulesOn = Number((await sql.query('SELECT COUNT(*)::int AS c FROM public.automation_rules WHERE is_active')).rows[0].c);
  console.log(`supabase: tasks=${tasks}, test clients=${badClients.length}, test tasks=${badTasks.length}, rules on=${rulesOn}`);
  if (badClients.length) console.log('   ', JSON.stringify(badClients));
} finally {
  await sql.end();
}

const db = new DatabaseSync('crm.sqlite', { readOnly: true });
const one = (s) => db.prepare(s).get().c;
console.log(`local   : tasks=${one('SELECT COUNT(*) c FROM tasks')}, rules on=${one('SELECT COUNT(*) c FROM automation_rules WHERE is_active=1')}, leads=${one('SELECT COUNT(*) c FROM leads WHERE deleted_at IS NULL')}, test leads=${one("SELECT COUNT(*) c FROM leads WHERE name LIKE '%AUTOTASK-VERIFY%' OR name LIKE 'QA-%'")}, test tasks=${one("SELECT COUNT(*) c FROM tasks WHERE title LIKE '%VERIFY%' OR title LIKE '%PROBE%' OR title LIKE 'QA-%' OR title LIKE 'SYNC-%'")}`);
db.close();
