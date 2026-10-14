// Acceptance suite for task persistence ⇄ Supabase (server/tasksSync.ts).
//
// Run against a server started on an ISOLATED fresh database with
// TASKS_SYNC_FROM_SUPABASE=1, so the real crm.sqlite is never involved.
//
// It verifies the things that decide whether tasks actually survive in
// production: the pull into an empty instance, exact due dates (no timezone
// shift), owner resolution by email, lead linking by NAME (never by id guess),
// create/update/delete mirroring without duplicates, adoption of rows that came
// from db:import, the ambiguity guard, delete propagation between instances,
// and that no test residue is left in Supabase.
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

const BASE = process.env.BASE || 'http://127.0.0.1:3112';
const DSN = (readFileSync('.env', 'utf8').match(/^SUPABASE_DATABASE_URL\s*=\s*"?(.+?)"?\s*$/m) || [])[1];
const RUN = Date.now().toString(36).toUpperCase();
const T_NEW = `SYNC-NEW-${RUN}`;
const T_ADV = `SYNC-ADV-${RUN}`;
const T_AMB = `SYNC-AMB-${RUN}`;
const T_DEL = `SYNC-DEL-${RUN}`;
// S2-S3 seed their own row to pull. They used to lean on the CRM's standing
// imported task set, but that set is deliberately empty now that tasks are
// created by people only — so the pull is proven with a fixture instead of
// with whatever happens to be in the database.
const T_PULL = `SYNC-PULL-${RUN}`;
const PULL_DUE = '2026-11-30';

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`);
};

let token = null;
const api = async (method, path, body) => {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { status: res.status, data };
};

const sql = new pg.Client({ connectionString: DSN, connectionTimeoutMillis: 15000 });
await sql.connect();
const remoteTasks = async (title) =>
  (await sql.query('SELECT id::text AS id, title, due_date::text AS due, status, priority FROM public.tasks WHERE title = $1', [title])).rows;
const remoteCount = async () => Number((await sql.query('SELECT COUNT(*)::int AS c FROM public.tasks')).rows[0].c);
/** Every row in Supabase whose title carries our test prefix - used for the final residue sweep. */
const residue = async () =>
  (await sql.query(`SELECT title FROM public.tasks WHERE title LIKE 'SYNC-%'`)).rows.map((r) => r.title);

const DUE = '2026-11-30'; // fixed, arbitrary future date for the created rows

try {
  // ---- S1: can we get in? -------------------------------------------------
  const login = await api('POST', '/api/auth/login', {
    email: 'Admin@gmail.com',
    password: 'admin123',
  });
  token = login.data?.token;
  check('S1 login works with the documented credentials', Boolean(token), `status=${login.status}`);

  // ---- S2: pull into an empty instance ------------------------------------
  // Seed one row straight into Supabase (exactly as another instance would
  // leave it) and prove this instance imports it.
  const pullInsert = `INSERT INTO public.tasks (id, title, due_date, status, priority, assigned_to, created_at)
     VALUES (gen_random_uuid(), $1, $2::date, 'pending', 'medium', COALESCE(
       (SELECT COALESCE(auth_user_id, id) FROM public.users WHERE lower(email)='admin@gmail.com' LIMIT 1),
       (SELECT id FROM public.users LIMIT 1)), now())`;
  await sql.query(pullInsert, [T_PULL, PULL_DUE]);

  const before = await api('GET', '/api/tasks?status=all');
  const pulled = before.data?.tasks || [];
  const remoteTotal = Number((await sql.query('SELECT COUNT(*)::int AS c FROM public.tasks')).rows[0].c);
  const pullRow = pulled.find((t) => t.title === T_PULL);
  check(
    'S2 pull imports the Supabase task set into an empty local database',
    Boolean(pullRow) && pulled.length === remoteTotal,
    `local=${pulled.length} remote=${remoteTotal} fixtureArrived=${Boolean(pullRow)}`
  );
  check(
    'S2b counts accompany the list',
    Boolean(before.data?.counts && typeof before.data.counts.pending === 'number'),
    JSON.stringify(before.data?.counts)
  );

  // ---- S3: due dates must survive the round trip exactly ------------------
  const remoteRows = (await sql.query(
    `SELECT t.title, t.due_date::text AS due, t.status, t.priority, c.name AS client_name
       FROM public.tasks t LEFT JOIN public.clients c ON c.id = t.lead_id`
  )).rows;
  // Duplicate titles genuinely exist in the imported dataset, so compare the
  // two sides as MULTISETS of (title, due) and (title, status) rather than
  // keying by title — that way a shifted date cannot hide behind a duplicate.
  const tally = (rows, key) => {
    const m = new Map();
    for (const r of rows) {
      const k = key(r);
      m.set(k, (m.get(k) || 0) + 1);
    }
    return m;
  };
  const diffOf = (a, b) => {
    const keys = new Set([...a.keys(), ...b.keys()]);
    const out = [];
    for (const k of keys) {
      if ((a.get(k) || 0) !== (b.get(k) || 0)) {
        out.push(`${k} (remote ${a.get(k) || 0} / local ${b.get(k) || 0})`);
      }
    }
    return out;
  };
  const dueMismatches = diffOf(
    tally(remoteRows, (r) => `${r.title}|${r.due}`),
    tally(pulled, (t) => `${t.title}|${t.due_date}`)
  );
  const statusMismatches = diffOf(
    tally(remoteRows, (r) => `${r.title}|${r.status}`),
    tally(pulled, (t) => `${t.title}|${t.status}`)
  );
  const remoteByTitle = new Map(remoteRows.map((r) => [r.title, r]));
  check(
    'S3 every pulled due date equals the Supabase date (no timezone shift)',
    dueMismatches.length === 0,
    dueMismatches.length ? dueMismatches.slice(0, 3).join(' | ') : `checked ${pulled.length}`
  );
  check(
    'S3b pulled statuses match Supabase',
    statusMismatches.length === 0,
    statusMismatches.length ? statusMismatches.slice(0, 3).join(' | ') : `checked ${pulled.length}`
  );

  // ---- S4: every task has a real, named owner -----------------------------
  const noOwner = pulled.filter((t) => !t.assigned_to || !t.assigned_to_name);
  check(
    'S4 every pulled task resolves its owner by email (no fabricated owners)',
    noOwner.length === 0,
    noOwner.length ? `missing owner on ${noOwner.length} e.g. ${noOwner[0].title}` : `owners on all ${pulled.length}`
  );

  // ---- S5: lead links must never point at a different company -------------
  const mislinked = [];
  let linked = 0;
  let unlinked = 0;
  for (const t of pulled) {
    const r = remoteByTitle.get(t.title);
    if (!t.lead_id) {
      unlinked += 1;
      continue;
    }
    linked += 1;
    const localLead = await api('GET', `/api/leads/${t.lead_id}`);
    const localName = localLead.data?.lead?.name ?? localLead.data?.name ?? null;
    const remoteName = r?.client_name ?? null;
    if (remoteName && localName && localName.trim().toLowerCase() !== remoteName.trim().toLowerCase()) {
      mislinked.push(`task "${t.title}" -> local lead "${localName}" but Supabase client is "${remoteName}"`);
    }
  }
  check(
    'S5 no task is attached to a lead whose name differs from its Supabase client',
    mislinked.length === 0,
    mislinked.length ? mislinked.slice(0, 2).join(' | ') : `${linked} linked, ${unlinked} left unlinked (no single name match)`
  );

  // ---- S6: create mirrors into Supabase exactly once ----------------------
  const remoteBeforeCreate = await remoteCount();
  const created = await api('POST', '/api/tasks', {
    title: T_NEW,
    due_date: DUE,
    priority: 'high',
  });
  const createdId = created.data?.task?.id;
  check('S6a task created locally', created.status === 201 && Boolean(createdId), `status=${created.status} id=${createdId}`);

  const newRows = await remoteTasks(T_NEW);
  check(
    'S6b the new task reached Supabase exactly once',
    newRows.length === 1,
    `remote rows=${newRows.length}`
  );
  check(
    'S6c creating it did not change any other Supabase row',
    (await remoteCount()) === remoteBeforeCreate + 1,
    `count ${remoteBeforeCreate} -> ${await remoteCount()}`
  );

  // ---- S7: status changes propagate, and never duplicate ------------------
  await api('PATCH', `/api/tasks/${createdId}`, { status: 'in_progress' });
  let rows = await remoteTasks(T_NEW);
  check('S7a In Progress reaches Supabase', rows.length === 1 && rows[0].status === 'in_progress', JSON.stringify(rows));

  await api('PATCH', `/api/tasks/${createdId}`, { status: 'completed' });
  rows = await remoteTasks(T_NEW);
  check(
    'S7b Completed reaches Supabase with completed_at set',
    rows.length === 1 && rows[0].status === 'completed',
    JSON.stringify(rows)
  );
  const completedAt = (await sql.query('SELECT completed_at FROM public.tasks WHERE title = $1', [T_NEW])).rows[0];
  check('S7c completed_at was stamped remotely', Boolean(completedAt?.completed_at), String(completedAt?.completed_at));

  await api('PATCH', `/api/tasks/${createdId}`, { priority: 'low', due_date: '2026-12-24' });
  rows = await remoteTasks(T_NEW);
  check(
    'S7d edits update the SAME remote row (no duplicate)',
    rows.length === 1 && rows[0].priority === 'low' && rows[0].due === '2026-12-24',
    JSON.stringify(rows)
  );

  // ---- S8: delete removes the Supabase copy -------------------------------
  const del = await api('DELETE', `/api/tasks/${createdId}`);
  check('S8a local delete accepted', del.status === 200, `status=${del.status}`);
  check('S8b the Supabase copy is gone too', (await remoteTasks(T_NEW)).length === 0, `rows=${(await remoteTasks(T_NEW)).length}`);

  // ---- S9: adoption of an imported row (no crosswalk yet) -----------------
  await sql.query(
    `INSERT INTO public.tasks (id, title, due_date, status, priority, assigned_to, created_at)
     VALUES (gen_random_uuid(), $1, $2::date, 'pending', 'medium', COALESCE(
       (SELECT COALESCE(auth_user_id, id) FROM public.users WHERE lower(email)='admin@gmail.com' LIMIT 1),
       (SELECT id FROM public.users LIMIT 1)), now())`,
    [T_ADV, DUE]
  );
  const advRemoteId = (await remoteTasks(T_ADV))[0].id;
  const advCreated = await api('POST', '/api/tasks', { title: T_ADV, due_date: DUE, priority: 'medium' });
  const advLocalId = advCreated.data?.task?.id;
  const advRows = await remoteTasks(T_ADV);
  check(
    'S9a a local task matching an imported row ADOPTS it instead of duplicating',
    advRows.length === 1 && advRows[0].id === advRemoteId,
    `rows=${advRows.length} adopted=${advRows[0]?.id === advRemoteId}`
  );
  await api('PATCH', `/api/tasks/${advLocalId}`, { priority: 'high' });
  const advAfter = await remoteTasks(T_ADV);
  check(
    'S9b editing the adopted task updates that same imported row',
    advAfter.length === 1 && advAfter[0].priority === 'high',
    JSON.stringify(advAfter)
  );
  await api('DELETE', `/api/tasks/${advLocalId}`);
  check('S9c deleting the adopted task removes its Supabase row', (await remoteTasks(T_ADV)).length === 0, `rows=${(await remoteTasks(T_ADV)).length}`);

  // ---- S10: ambiguity guard ----------------------------------------------
  const ambInsert = `INSERT INTO public.tasks (id, title, due_date, status, priority, assigned_to, created_at)
     VALUES (gen_random_uuid(), $1, $2::date, 'pending', 'medium', COALESCE(
       (SELECT COALESCE(auth_user_id, id) FROM public.users WHERE lower(email)='admin@gmail.com' LIMIT 1),
       (SELECT id FROM public.users LIMIT 1)), now())`;
  await sql.query(ambInsert, [T_AMB, DUE]);
  await sql.query(ambInsert, [T_AMB, DUE]);
  check('S10a fixture: two identical unmapped rows exist', (await remoteTasks(T_AMB)).length === 2, `rows=${(await remoteTasks(T_AMB)).length}`);
  const ambCreated = await api('POST', '/api/tasks', { title: T_AMB, due_date: DUE, priority: 'medium' });
  check(
    'S10b ambiguous match is skipped rather than guessed (still exactly 2 remote rows)',
    (await remoteTasks(T_AMB)).length === 2,
    `rows=${(await remoteTasks(T_AMB)).length} createdId=${ambCreated.data?.task?.id}`
  );

  // ---- S11: a delete performed elsewhere is propagated on the next pull ----
  const delCreated = await api('POST', '/api/tasks', { title: T_DEL, due_date: DUE, priority: 'low' });
  const delId = delCreated.data?.task?.id;
  check('S11a fixture task created and mirrored', (await remoteTasks(T_DEL)).length === 1, `rows=${(await remoteTasks(T_DEL)).length}`);
  await sql.query('DELETE FROM public.tasks WHERE title = $1', [T_DEL]);
  await new Promise((r) => setTimeout(r, 1700)); // exceed the pull throttle
  const afterRemoteDelete = await api('GET', '/api/tasks?status=all');
  const stillThere = (afterRemoteDelete.data?.tasks || []).some((t) => t.title === T_DEL);
  check(
    'S11b a task deleted in Supabase disappears from this instance too',
    !stillThere,
    `still present=${stillThere}`
  );
  void delId;

  // ---- S12: residue sweep -------------------------------------------------
  // The ambiguity fixtures (two identical rows) are only removed here, so drop
  // them deliberately before asserting that nothing of this run survives.
  await sql.query('DELETE FROM public.tasks WHERE title = $1', [T_AMB]);
  await api('DELETE', `/api/tasks/${ambCreated.data?.task?.id}`).catch(() => {});
  // Drop the S2 pull fixture too, so this run leaves nothing behind in
  // Supabase. Its local copy is intentionally NOT asserted here: when the
  // pull comes back with zero rows the sync skips delete propagation on
  // purpose (server/tasksSync.ts), because an empty read can never prove
  // every row was deleted — it may just be a bad read. S11b covers the
  // propagation case that can actually be proven, with rows still present.
  await sql.query('DELETE FROM public.tasks WHERE title = $1', [T_PULL]);
  const leftovers = await residue();
  check('S12 no SYNC- test rows left behind in Supabase', leftovers.length === 0, JSON.stringify(leftovers));
} finally {
  // Guaranteed cleanup even if an assertion above threw.
  for (const t of [T_NEW, T_ADV, T_AMB, T_DEL, T_PULL]) {
    try {
      await sql.query('DELETE FROM public.tasks WHERE title = $1', [t]);
    } catch (e) {
      console.error('cleanup failed for', t, e.message);
    }
  }
  const left = await residue().catch(() => null);
  if (left) console.log(left.length ? `FINAL RESIDUE: ${JSON.stringify(left)}` : 'FINAL RESIDUE: none');
  await sql.end();
}

const fails = results.filter((r) => !r.ok);
console.log(`\nTASK SYNC SUITE: ${results.length - fails.length}/${results.length} passed`);
if (fails.length) {
  console.log('FAILURES:\n' + fails.map((f) => '  - ' + f.name).join('\n'));
  process.exitCode = 1;
}
process.exit(process.exitCode || 0);
