// Reproduce the "Task not found" error users hit when opening or deleting a
// task they can clearly see in the list.
//
// On Vercel the local sqlite is ephemeral per instance. GET /api/tasks calls
// refreshTasks() so it always projects the Supabase rows first, but the
// single-task PATCH/DELETE handlers read the local table with no refresh — so
// a request that lands on a colder instance looks up a row that instance has
// never pulled, and answers 404.
//
// This fires a burst of PATCHes (empty body = rewrite the row with its own
// current values, so nothing actually changes) at a freshly created task and
// counts how many come back "Task not found".
import { readFileSync } from 'node:fs';
import pg from 'pg';

const BASE = 'https://leadtrack-crm.vercel.app';
const DSN = (readFileSync('.env', 'utf8').match(/^SUPABASE_DATABASE_URL\s*=\s*"?(.+?)"?\s*$/m) || [])[1];
const P = 'REPRO-404';
let token = null;

const api = async (method, path, body) => {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {}
  return { status: res.status, data };
};

let taskId = null;
try {
  const login = await api('POST', '/api/auth/login', { email: 'Admin@gmail.com', password: 'admin123' });
  token = login.data?.token;
  console.log('login:', login.status, Boolean(token));

  const created = await api('POST', '/api/tasks', { title: `${P} probe`, due_date: '2026-12-31', priority: 'low' });
  taskId = created.data?.task?.id || null;
  console.log('created task id:', taskId, '\n');
  if (!taskId) throw new Error('could not create the probe task');

  // Model the real flow: the user has just SEEN the task in the list...
  const listed = await api('GET', '/api/tasks');
  const shown = (listed.data?.tasks || []).find((t) => t.id === taskId);
  console.log('visible in GET /api/tasks:', Boolean(shown), '\n');

  // ...then acts on it. Every request may land on a different instance.
  const BURST = 24;
  const outcomes = await Promise.all(
    Array.from({ length: BURST }, () => api('PATCH', `/api/tasks/${taskId}`, {}))
  );
  const tally = {};
  for (const o of outcomes) {
    const key = `${o.status} ${o.data?.error || ''}`.trim();
    tally[key] = (tally[key] || 0) + 1;
  }
  console.log(`PATCH burst of ${BURST}:`);
  for (const [k, v] of Object.entries(tally)) console.log(`   ${v} x ${k}`);
  const notFound = outcomes.filter((o) => o.status === 404).length;
  console.log(`\n"Task not found" on ${notFound}/${BURST} requests for a task that exists`);
} finally {
  // DELETE can 404 for the same reason, so retry until it lands on an instance
  // that has the row, with a direct Supabase delete as the backstop.
  if (taskId) {
    let deleted = false;
    for (let i = 0; i < 12 && !deleted; i++) {
      const r = await api('DELETE', `/api/tasks/${taskId}`).catch(() => ({ status: 0 }));
      deleted = r.status === 200;
      if (!deleted) await new Promise((r) => setTimeout(r, 250));
    }
    console.log(`\ncleanup: DELETE via API ${deleted ? 'succeeded' : 'kept failing'}`);
    if (!deleted && DSN) {
      const sql = new pg.Client({ connectionString: DSN, connectionTimeoutMillis: 20000 });
      await sql.connect();
      try {
        const del = await sql.query('DELETE FROM public.tasks WHERE title = $1', [`${P} probe`]);
        console.log(`cleanup: removed ${del.rowCount} row(s) straight from Supabase`);
      } finally {
        await sql.end();
      }
    }
  }
}
