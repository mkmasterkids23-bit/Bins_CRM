// Remove the REPRO-404 probe task from Supabase. Retries: the session pooler
// caps at 15 clients and the burst of parallel requests just now left warm
// instances holding most of them.
import { readFileSync } from 'node:fs';
import pg from 'pg';

const DSN = (readFileSync('.env', 'utf8').match(/^SUPABASE_DATABASE_URL\s*=\s*"?(.+?)"?\s*$/m) || [])[1];

let lastError = null;
for (let attempt = 1; attempt <= 15; attempt++) {
  const sql = new pg.Client({ connectionString: DSN, connectionTimeoutMillis: 20000 });
  try {
    await sql.connect();
    const del = await sql.query(`DELETE FROM public.tasks WHERE title LIKE 'REPRO-404%'`);
    const rows = (await sql.query('SELECT title FROM public.tasks')).rows;
    console.log('deleted probe rows:', del.rowCount);
    console.log('tasks remaining in Supabase:', rows.length, JSON.stringify(rows));
    await sql.end();
    process.exit(0);
  } catch (err) {
    lastError = err;
    await sql.end().catch(() => {});
    console.log(`attempt ${attempt}: ${String(err.message).slice(0, 80)}`);
    await new Promise((r) => setTimeout(r, 8000));
  }
}
console.log('FAILED:', lastError && lastError.message);
process.exit(1);
