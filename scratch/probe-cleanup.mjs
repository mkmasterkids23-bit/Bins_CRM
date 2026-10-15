// Remove ONLY the probe tasks this session created, then re-read the store.
// The one real task ("test final inshallah") is never matched.
import { readFileSync } from 'node:fs';
import pg from 'pg';

const DSN = (readFileSync('.env', 'utf8').match(/^SUPABASE_DATABASE_URL\s*=\s*"?(.+?)"?\s*$/m) || [])[1];

let lastError = null;
for (let attempt = 1; attempt <= 20; attempt++) {
  const sql = new pg.Client({ connectionString: DSN, connectionTimeoutMillis: 20000 });
  try {
    await sql.connect();
    const del = await sql.query(
      `DELETE FROM public.tasks WHERE title LIKE 'FIX-VERIFY-%' OR title LIKE 'SEQ-VERIFY-%' OR title LIKE 'REPRO-404%'`
    );
    const rows = (await sql.query(
      `SELECT t.id::text AS id, t.title, t.status, t.priority, t.due_date::text AS due_date,
              t.created_at::text AS created_at, u.email AS assignee_email, c.name AS client_name
         FROM public.tasks t
         LEFT JOIN public.users u ON u.id = t.assigned_to
         LEFT JOIN public.clients c ON c.id = t.lead_id
        ORDER BY t.created_at`
    )).rows;
    console.log('probe rows deleted:', del.rowCount);
    console.log('tasks now in Supabase:', rows.length);
    for (const r of rows) console.log('  ', JSON.stringify(r));
    await sql.end();
    process.exit(0);
  } catch (err) {
    lastError = err;
    await sql.end().catch(() => {});
    console.log(`attempt ${attempt}: ${String(err.message).slice(0, 70)}`);
    await new Promise((r) => setTimeout(r, 7000));
  }
}
console.log('FAILED:', lastError && lastError.message);
process.exit(1);
