// Restore Supabase client c...0001, which this session's production probe
// overwrote. Production's local database is ephemeral, so a newly created lead
// takes local id 1 and the mirror derives `c` + id -> c...0001, which already
// held the imported historical row for local lead 1.
//
// The original values come from the local lead 1 row (identical created_at and
// deleted_at prove they are the same record).
//
// With APPLY=1 this also prints how far the same collision has spread across
// the imported `c...NNNN` range, by comparing each Supabase client against the
// local lead with the same number.
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';

const dsn = (readFileSync('.env', 'utf8').match(/^SUPABASE_DATABASE_URL\s*=\s*"?(.+?)"?\s*$/m) || [])[1];
const apply = process.env.APPLY === '1';

const db = new DatabaseSync('crm.sqlite', { readOnly: true });
const localById = new Map(
  db.prepare('SELECT id, name, email, status, deleted_at FROM leads ORDER BY id').all().map((r) => [Number(r.id), r])
);
db.close();

const original = localById.get(1);
if (!original) throw new Error('local lead 1 not found; cannot restore');

const sql = new pg.Client({ connectionString: dsn, connectionTimeoutMillis: 20000 });
await sql.connect();
try {
  const before = (await sql.query(
    `SELECT id::text AS id, name, email, status, deleted_at::text AS deleted_at
       FROM public.clients WHERE id = 'c0000000-0000-4000-8000-000000000001'`
  )).rows[0];
  console.log('before:', JSON.stringify(before));
  console.log('restore to:', JSON.stringify({ name: original.name, email: original.email, status: original.status }));

  if (apply) {
    const upd = await sql.query(
      `UPDATE public.clients SET name = $1, email = $2, status = $3
        WHERE id = 'c0000000-0000-4000-8000-000000000001'`,
      [original.name, original.email, original.status]
    );
    console.log('rows updated:', upd.rowCount);
  }

  const after = (await sql.query(
    `SELECT id::text AS id, name, email, status, deleted_at::text AS deleted_at
       FROM public.clients WHERE id = 'c0000000-0000-4000-8000-000000000001'`
  )).rows[0];
  console.log('after :', JSON.stringify(after));

  // ---- how far has the same collision spread? ----------------------------
  // Every imported client carries the deterministic `c` + local id uuid. If a
  // production lead has since taken that local id, the row now holds different
  // data than the local lead it was imported from.
  const cRows = (await sql.query(
    `SELECT id::text AS id, name, email, status, deleted_at::text AS deleted_at
       FROM public.clients WHERE id::text LIKE 'c0000000-0000-4000-8000-%' ORDER BY id`
  )).rows;
  let same = 0;
  const differ = [];
  for (const r of cRows) {
    const n = Number.parseInt(r.id.slice(-12), 16);
    const local = localById.get(n);
    if (!local) continue;
    if (String(local.name) === String(r.name)) same++;
    else differ.push({ localId: n, local: local.name, supabase: r.name });
  }
  console.log('');
  console.log(`deterministic clients compared: ${same + differ.length}, identical: ${same}, differing: ${differ.length}`);
  for (const d of differ.slice(0, 12)) console.log('   ', JSON.stringify(d));
  if (differ.length > 12) console.log(`    ... and ${differ.length - 12} more`);
} finally {
  await sql.end();
}
