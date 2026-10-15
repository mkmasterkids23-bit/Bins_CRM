// Read-only: inspect the single real task currently in Supabase, so its exact
// state can be confirmed before and after the "Task not found" fix.
import { readFileSync } from 'node:fs';
import pg from 'pg';

const DSN = (readFileSync('.env', 'utf8').match(/^SUPABASE_DATABASE_URL\s*=\s*"?(.+?)"?\s*$/m) || [])[1];
const sql = new pg.Client({ connectionString: DSN, connectionTimeoutMillis: 20000 });
await sql.connect();
try {
  const rows = (await sql.query(
    `SELECT t.id::text AS id, t.title, t.status, t.priority,
            t.due_date::text AS due_date, t.created_at::text AS created_at,
            t.completed_at::text AS completed_at,
            u.email AS assignee_email, c.name AS client_name
       FROM public.tasks t
       LEFT JOIN public.users u ON u.id = t.assigned_to
       LEFT JOIN public.clients c ON c.id = t.lead_id
      ORDER BY t.created_at`
  )).rows;
  console.log(`real tasks in Supabase: ${rows.length}`);
  for (const r of rows) console.log('  ', JSON.stringify(r));

  const rules = (await sql.query(
    `SELECT name, is_active FROM public.automation_rules ORDER BY id`
  )).rows;
  console.log(`\nautomation rules active: ${rules.filter((r) => r.is_active).length} of ${rules.length}`);
} finally {
  await sql.end();
}
