import { randomUUID } from 'node:crypto';
import { queryAll, queryOne, runQuery } from './db.js';
import { getPool, supabasePersistenceEnabled } from './supabaseStaffSync.js';

/**
 * ============================================================================
 * TASK PERSISTENCE ⇄ SUPABASE
 * ============================================================================
 * The task API reads and writes the local SQLite database. On Vercel that file
 * lives in an ephemeral `/tmp` that is recreated on every cold start, and each
 * concurrent instance gets its own copy — so a task created there would vanish
 * the moment its instance recycled (measured: the same GET /api/tasks returned
 * three different answers across nineteen instances). This module makes task
 * data durable the same way scheduling already is: every write is mirrored
 * into Supabase, and on serverless boot the Supabase rows are projected back
 * into the local database before the first read is served.
 *
 * Conventions (kept consistent with server/meetingsSync.ts):
 *  - Local SQLite integers map to deterministic UUIDs (`t` prefix for tasks).
 *  - `supabase_sync_ids(entity='task')` is the authoritative local↔remote id
 *    map, so a task is always updated in place rather than duplicated.
 *  - Staff resolve by EMAIL via public.users — never by guessing an id shape,
 *    because a serverless instance numbers its local users independently.
 *  - Leads resolve by NAME. Production leads come from the Google Sheet while
 *    the Supabase `clients` rows come from the imported dataset, so numeric id
 *    equality does NOT mean the same company; matching on id would silently
 *    attach a task to the wrong lead. When no single name matches, the task is
 *    imported unlinked and its remote client uuid is remembered (see below) so
 *    a later write can still restore the original link.
 *
 * Every function is best-effort: a Supabase outage must never abort a local
 * task write. Callers wrap them in try/catch.
 */

// The prefix is part of the UUID text, so it MUST be a hexadecimal digit —
// PostgreSQL rejects anything else ("invalid input syntax for type uuid").
// a = seed auth users, b = public.users, c = public.clients, f = meetings;
// 'd' is free. Note that the derived shape is only unique *within one
// instance's numbering*: every serverless instance starts its sqlite at 1, so
// two instances (or one instance after a lost sync map) can both derive
// `d…0001` for completely different tasks. That is why mirrorTaskToSupabase
// verifies the candidate before using it — see freshTaskUuidFor().
const TASK_PREFIX = 'd';
const CLIENT_PREFIX = 'c';

/** How long a pull result is considered fresh, so list filters do not each hit Supabase. */
const PULL_THROTTLE_MS = 1500;

type LocalTaskRow = {
  id: number;
  lead_id: number | null;
  contact_id: number | null;
  title: string;
  due_date: string | null;
  status: string;
  priority: string;
  assigned_to: number | null;
  created_at: string | null;
  completed_at: string | null;
};

/** Serverless check: on Vercel the local DB is disposable and Supabase is the source of truth. */
function serverlessDatabase(): boolean {
  return Boolean(process.env.VERCEL) || process.env.TASKS_SYNC_FROM_SUPABASE === '1';
}

function hexUuid(prefix: string, id: number): string {
  return `${prefix}0000000-0000-4000-8000-${id.toString(16).padStart(12, '0')}`;
}
function decUuid(prefix: string, id: number): string {
  return `${prefix}0000000-0000-4000-8000-${String(id).padStart(12, '0')}`;
}
function uuidLocalId(uuid: string, prefix: string, base: 16 | 10): number | null {
  const match = uuid.match(new RegExp(`^${prefix}0000000-0000-4000-8000-([0-9a-fA-F]{12})$`));
  if (!match) return null;
  const id = Number.parseInt(match[1], base);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function localEmail(localId: number): string | null {
  return (
    queryOne<{ email: string }>('SELECT email FROM users WHERE id = ?', [localId])?.email?.toLowerCase() ??
    null
  );
}
export function localIdByEmail(email: string | null | undefined): number | null {
  if (!email) return null;
  return (
    queryOne<{ id: number }>('SELECT id FROM users WHERE lower(email) = lower(?)', [email])?.id ?? null
  );
}

/** local user id -> auth.users uuid (via public.users by email). */
export async function authIdsForEmails(emails: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const unique = [...new Set(emails.filter(Boolean).map((e) => e.toLowerCase()))];
  if (!unique.length) return map;
  const res = await getPool().query<{ email: string; auth_id: string }>(
    `SELECT lower(email) AS email, COALESCE(auth_user_id, id)::text AS auth_id
     FROM public.users
     WHERE lower(email) = ANY($1::text[])`,
    [unique]
  );
  for (const row of res.rows) map.set(row.email, row.auth_id);
  return map;
}

export function taskMapping(localId: number): string | null {
  return (
    queryOne<{ remote_id: string }>(
      `SELECT remote_id FROM supabase_sync_ids WHERE entity = 'task' AND local_id = ?`,
      [localId]
    )?.remote_id ?? null
  );
}
export function mappedLocalTaskId(remoteId: string): number | null {
  const row = queryOne<{ local_id: number }>(
    `SELECT local_id FROM supabase_sync_ids WHERE entity = 'task' AND remote_id = ?`,
    [remoteId]
  );
  return row ? Number(row.local_id) : null;
}
function setTaskMapping(localId: number, remoteId: string): void {
  runQuery(
    `DELETE FROM supabase_sync_ids WHERE entity = 'task' AND remote_id = ? AND local_id <> ?`,
    [remoteId, localId]
  );
  runQuery(
    `INSERT INTO supabase_sync_ids (entity, local_id, remote_id) VALUES ('task', ?, ?)
     ON CONFLICT(entity, local_id) DO UPDATE SET remote_id = excluded.remote_id`,
    [localId, remoteId]
  );
}
function clearTaskMapping(localId: number): void {
  runQuery(`DELETE FROM supabase_sync_ids WHERE entity = 'task' AND local_id = ?`, [localId]);
}

/**
 * Remembers a remote client uuid for a task that could not be linked to a local
 * lead (different company lists), so mirroring a later edit does not overwrite
 * the Supabase lead link with NULL. Cleared as soon as a local link exists.
 */
function referenceMapping(localId: number, entity: 'task_lead'): string | null {
  return (
    queryOne<{ remote_id: string }>(
      `SELECT remote_id FROM supabase_sync_ids WHERE entity = ? AND local_id = ?`,
      [entity, localId]
    )?.remote_id ?? null
  );
}
function setReferenceMapping(localId: number, entity: 'task_lead', remoteId: string): void {
  runQuery(
    `INSERT INTO supabase_sync_ids (entity, local_id, remote_id) VALUES (?, ?, ?)
     ON CONFLICT(entity, local_id) DO UPDATE SET remote_id = excluded.remote_id`,
    [entity, localId, remoteId]
  );
}
function clearReferenceMapping(localId: number, entity: 'task_lead'): void {
  runQuery(`DELETE FROM supabase_sync_ids WHERE entity = ? AND local_id = ?`, [entity, localId]);
}

function nextLocalTaskId(used: Set<number>): number {
  const max = queryOne<{ id: number }>('SELECT MAX(id) AS id FROM tasks')?.id ?? 0;
  let id = Number(max) + 1;
  while (used.has(id)) id += 1;
  used.add(id);
  return id;
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

/**
 * Converts a value read from a Supabase `date` column into 'YYYY-MM-DD'.
 *
 * node-postgres parses `date` into a Date at LOCAL midnight, so taking the UTC
 * parts (`toISOString().slice(0,10)`) would report the previous day in any
 * timezone ahead of UTC — verified against the live backend: server text
 * `2026-10-05` arrives as `2026-10-04T20:00:00Z` here (UTC+4), whose ISO slice
 * would be `2026-10-04`. Reading the local calendar parts is correct in every
 * timezone, including Vercel's UTC. Wrong due dates would shift every overdue
 * and "due today" answer, so this is deliberate rather than cosmetic.
 */
function dateToYmd(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) {
    return `${value.getFullYear()}-${pad2(value.getMonth() + 1)}-${pad2(value.getDate())}`;
  }
  const raw = String(value);
  const match = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : raw;
}

const toIso = (value: unknown): string | null =>
  value instanceof Date ? value.toISOString() : value == null ? null : String(value);

/** Supabase clients uuid for a local lead, preferring the deterministic layout then falling back to name. */
export async function clientUuidForLead(localLeadId: number | null): Promise<string | null> {
  if (!localLeadId) return null;
  const candidates = [hexUuid(CLIENT_PREFIX, localLeadId), decUuid(CLIENT_PREFIX, localLeadId)];
  const res = await getPool().query<{ id: string }>(
    `SELECT id::text FROM public.clients WHERE id = ANY($1::uuid[]) LIMIT 1`,
    [candidates]
  );
  if (res.rows[0]?.id) return res.rows[0].id;

  const lead = queryOne<{ name: string }>('SELECT name FROM leads WHERE id = ?', [localLeadId]);
  if (!lead?.name) return null;
  const byName = await getPool().query<{ id: string }>(
    `SELECT id::text FROM public.clients WHERE lower(trim(name)) = lower(trim($1))`,
    [lead.name]
  );
  return byName.rows.length === 1 ? byName.rows[0].id : null;
}

/**
 * Local lead for a Supabase client. Matched by name and only by name: the two
 * sides number their leads independently, so an id-derived guess could bind a
 * task to an unrelated company. An ambiguous or missing name leaves the task
 * unlinked rather than misplaced.
 */
export function leadIdForClient(remoteUuid: string | null, clientName: string | null): number | null {
  if (!clientName) return null;
  const rows = queryAll<{ id: number }>(
    `SELECT id FROM leads WHERE lower(trim(name)) = lower(trim(?)) AND deleted_at IS NULL`,
    [clientName]
  );
  if (rows.length === 1) return Number(rows[0].id);
  if (rows.length > 1 && remoteUuid) {
    for (const base of [16, 10] as const) {
      const derived = uuidLocalId(remoteUuid, CLIENT_PREFIX, base);
      if (derived && rows.some((r) => Number(r.id) === derived)) return derived;
    }
  }
  return null;
}

/**
 * Finds the unmapped Supabase row this local task came from, so the first write
 * after `db:import` updates the imported row instead of adding a duplicate.
 * Returns 'ambiguous' when more than one unmapped row matches — the caller then
 * skips rather than guess, because the imported dataset does contain tasks that
 * share a title and due date.
 */
async function adoptRemoteTask(
  task: LocalTaskRow,
  assigneeAuth: string | null,
  leadUuid: string | null
): Promise<string | null | 'ambiguous'> {
  const mapped = queryAll<{ remote_id: string }>(
    `SELECT remote_id FROM supabase_sync_ids WHERE entity = 'task'`
  ).map((r) => r.remote_id);

  const res = await getPool().query<{ id: string }>(
    `SELECT t.id::text AS id
       FROM public.tasks t
      WHERE t.title = $1
        AND t.due_date::text = $2
        AND (t.assigned_to = $3::uuid OR ($3::uuid IS NULL AND t.assigned_to IS NULL))
        AND (t.lead_id = $4::uuid OR ($4::uuid IS NULL AND t.lead_id IS NULL))
      ORDER BY t.created_at
      LIMIT 25`,
    [task.title, task.due_date ?? '', assigneeAuth, leadUuid]
  );

  const free = res.rows.map((r) => r.id).filter((id) => !mapped.includes(id));
  if (free.length === 1) return free[0];
  if (free.length > 1) return 'ambiguous';
  return null;
}

let lastPullAt = 0;

/**
 * Projects Supabase tasks into the local database. Only runs where Supabase is
 * the source of truth (serverless), so a local dev database is never clobbered
 * — the same guard meetings use. Upsert-only for tasks this instance created;
 * a task whose Supabase row disappeared is removed so a delete performed on
 * another instance does not linger until this one recycles.
 */
export async function syncSupabaseTasksToSqlite(force = false): Promise<number> {
  if (!supabasePersistenceEnabled()) return 0;
  if (!force && !serverlessDatabase()) return 0;

  const now = Date.now();
  if (!force && now - lastPullAt < PULL_THROTTLE_MS) return 0;

  const pool = getPool();
  const res = await pool.query<{
    remote_id: string;
    title: string;
    due_date: string | Date;
    status: string;
    priority: string;
    lead_uuid: string | null;
    client_name: string | null;
    created_at: string | Date | null;
    completed_at: string | Date | null;
    assignee_email: string | null;
    assignee_is_null: boolean;
  }>(
    `SELECT t.id::text AS remote_id, t.title, t.due_date, t.status, t.priority,
            t.lead_id::text AS lead_uuid, c.name AS client_name,
            t.created_at, t.completed_at,
            t.assigned_to IS NULL AS assignee_is_null,
            (SELECT lower(u.email) FROM public.users u
              WHERE u.auth_user_id = t.assigned_to OR u.id = t.assigned_to LIMIT 1) AS assignee_email
       FROM public.tasks t
       LEFT JOIN public.clients c ON c.id = t.lead_id
      ORDER BY t.created_at ASC, t.id ASC`
  );

  lastPullAt = Date.now();

  const used = new Set<number>();
  const syncedLocalIds: number[] = [];

  for (const row of res.rows) {
    const remoteId = row.remote_id;
    let localId = mappedLocalTaskId(remoteId);
    if (!localId) {
      const derivedHex = uuidLocalId(remoteId, TASK_PREFIX, 16);
      const derivedDec = uuidLocalId(remoteId, TASK_PREFIX, 10);
      const hexTaken = derivedHex ? queryOne('SELECT id FROM tasks WHERE id = ?', [derivedHex]) : null;
      const decTaken = derivedDec ? queryOne('SELECT id FROM tasks WHERE id = ?', [derivedDec]) : null;
      if (derivedHex && !used.has(derivedHex) && !hexTaken) localId = derivedHex;
      else if (derivedDec && !used.has(derivedDec) && !decTaken) localId = derivedDec;
      else localId = nextLocalTaskId(used);
      setTaskMapping(localId, remoteId);
    }
    used.add(localId);
    syncedLocalIds.push(localId);

    // A task must carry its owner for the access rules to mean anything. If the
    // staff directory has not loaded yet it is skipped and picked up on a later
    // pull, exactly as meetings do — never imported with a fabricated owner.
    const assignee = row.assignee_is_null ? null : localIdByEmail(row.assignee_email);
    if (!row.assignee_is_null && !assignee) {
      console.warn(
        `[Tasks] Skipping Supabase task ${remoteId}: assignee "${row.assignee_email ?? 'unknown'}" is not a known staff member yet.`
      );
      continue;
    }

    const leadId = leadIdForClient(row.lead_uuid, row.client_name);
    if (leadId) clearReferenceMapping(localId, 'task_lead');
    else if (row.lead_uuid) setReferenceMapping(localId, 'task_lead', row.lead_uuid);

    const dueDate = dateToYmd(row.due_date);
    if (!dueDate) {
      console.warn(`[Tasks] Skipping Supabase task ${remoteId}: it has no due date to import.`);
      continue;
    }

    runQuery(
      `INSERT INTO tasks (id, lead_id, contact_id, title, due_date, status, priority, assigned_to, created_at, completed_at)
       VALUES (?, ?, NULL, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')), ?)
       ON CONFLICT(id) DO UPDATE SET
         lead_id = excluded.lead_id, title = excluded.title, due_date = excluded.due_date,
         status = excluded.status, priority = excluded.priority, assigned_to = excluded.assigned_to,
         completed_at = excluded.completed_at`,
      [
        localId,
        leadId,
        row.title,
        dueDate,
        row.status,
        row.priority,
        assignee,
        toIso(row.created_at),
        toIso(row.completed_at),
      ]
    );
  }

  // Propagate deletions made on another instance. Scoped to rows this side has
  // a Supabase mapping for, so a task created locally but not yet mirrored is
  // never destroyed; and nothing is removed when Supabase returned no rows at
  // all, so a partial/empty read can never wipe the list.
  if (res.rows.length) {
    const remoteSet = new Set(res.rows.map((r) => r.remote_id));
    const mapped = queryAll<{ local_id: number; remote_id: string }>(
      `SELECT local_id, remote_id FROM supabase_sync_ids WHERE entity = 'task'`
    );
    const stale = mapped.filter((m) => !remoteSet.has(m.remote_id)).map((m) => Number(m.local_id));
    if (stale.length) {
      const placeholders = stale.map(() => '?').join(',');
      runQuery(`DELETE FROM tasks WHERE id IN (${placeholders})`, stale);
      runQuery(
        `DELETE FROM supabase_sync_ids WHERE entity IN ('task', 'task_lead') AND local_id IN (${placeholders})`,
        stale
      );
      console.log(`[Tasks] Removed ${stale.length} local task(s) deleted in Supabase.`);
    }
  }

  return syncedLocalIds.length;
}

/**
 * Chooses the Supabase id for a local task that has no sync-map entry yet.
 *
 * Local ids are ephemeral on serverless — the sqlite is rebuilt on every cold
 * start — so `d…0001` can already belong to an entirely different task that
 * this instance has never seen. That happens whenever the pull was skipped,
 * failed, or dropped the row (e.g. its assignee was not resolvable yet): the
 * local table looks empty, the next insert takes id 1, and the caller would
 * otherwise upsert straight over the existing row and destroy it.
 *
 * So the derived id is checked before it is used, and a random one is minted
 * when it is taken. The pull already copes with a remote id it cannot derive
 * back — `mappedLocalTaskId` misses, the derived local id is rejected as
 * taken, and it falls back to `nextLocalTaskId()` — so a random remote id is
 * imported normally on the next sync instead of colliding.
 */
async function freshTaskUuidFor(localTaskId: number): Promise<string> {
  const derived = hexUuid(TASK_PREFIX, localTaskId);
  const taken = await getPool().query<{ id: string }>(
    'SELECT id::text AS id FROM public.tasks WHERE id = $1',
    [derived]
  );
  if (!taken.rows.length) return derived;
  const minted = randomUUID();
  console.warn(
    `[Tasks] Local task ${localTaskId} would have reused Supabase id ${derived}, which already belongs to a different task; minting ${minted} instead of overwriting it.`
  );
  return minted;
}

/**
 * Mirrors one local task into Supabase. Idempotent: the remote row id comes
 * from the sync map, so repeated edits update the same row instead of piling up
 * duplicates; if there is no map yet the imported row is adopted by content.
 */
export async function mirrorTaskToSupabase(localTaskId: number): Promise<void> {
  if (!supabasePersistenceEnabled()) return;

  const task = queryOne<LocalTaskRow>('SELECT * FROM tasks WHERE id = ?', [localTaskId]);
  if (!task) {
    // The caller deleted the row before mirroring; drop the remote copy too.
    await deleteTaskInSupabase(localTaskId);
    return;
  }

  if (!task.due_date) {
    console.warn(
      `[Tasks] Skipping mirror of task ${localTaskId}: Supabase requires a due date and this row has none.`
    );
    return;
  }

  const email = task.assigned_to ? localEmail(Number(task.assigned_to)) : null;
  const assigneeAuth = email
    ? (await authIdsForEmails([email])).get(email.toLowerCase()) ?? null
    : null;
  if (task.assigned_to && !assigneeAuth) {
    console.warn(
      `[Tasks] Skipping mirror of task ${localTaskId}: assignee is not present in Supabase (public.users).`
    );
    return;
  }

  const linkedUuid = await clientUuidForLead(task.lead_id);
  const leadUuid = linkedUuid ?? referenceMapping(localTaskId, 'task_lead');
  if (linkedUuid) setReferenceMapping(localTaskId, 'task_lead', linkedUuid);

  let remoteId = taskMapping(localTaskId);
  if (!remoteId) {
    const adopted = await adoptRemoteTask(task, assigneeAuth, leadUuid);
    if (adopted === 'ambiguous') {
      console.warn(
        `[Tasks] Not mirroring task ${localTaskId} ("${task.title}"): more than one unmapped Supabase row matches it, and guessing would duplicate or overwrite data.`
      );
      return;
    }
    remoteId = adopted ?? (await freshTaskUuidFor(localTaskId));
  }

  await getPool().query(
    `INSERT INTO public.tasks (id, lead_id, contact_id, title, due_date, status, priority, assigned_to, created_at, completed_at)
     VALUES ($1, $2, NULL, $3, $4::date, $5, $6, $7, COALESCE($8::timestamptz, now()), $9)
     ON CONFLICT (id) DO UPDATE SET
       lead_id = EXCLUDED.lead_id, title = EXCLUDED.title, due_date = EXCLUDED.due_date,
       status = EXCLUDED.status, priority = EXCLUDED.priority, assigned_to = EXCLUDED.assigned_to,
       completed_at = EXCLUDED.completed_at`,
    [
      remoteId,
      leadUuid,
      task.title,
      task.due_date,
      task.status,
      task.priority,
      assigneeAuth,
      toIso(task.created_at),
      toIso(task.completed_at),
    ]
  );

  setTaskMapping(localTaskId, remoteId);
}

/**
 * Removes the Supabase copy of a task. The local row is usually already gone,
 * so `localRow` is passed in from the delete route and used to locate the
 * remote row when this instance has never mirrored it.
 */
export async function deleteTaskInSupabase(localTaskId: number, localRow?: LocalTaskRow | null): Promise<void> {
  if (!supabasePersistenceEnabled()) return;

  let remoteId = taskMapping(localTaskId);
  if (!remoteId && localRow) {
    const email = localRow.assigned_to ? localEmail(Number(localRow.assigned_to)) : null;
    const assigneeAuth = email
      ? (await authIdsForEmails([email])).get(email.toLowerCase()) ?? null
      : null;
    const leadUuid = await clientUuidForLead(localRow.lead_id);
    const adopted = await adoptRemoteTask(localRow, assigneeAuth, leadUuid);
    // 'ambiguous' is a string too, and passing it to a uuid column would make
    // Postgres throw and leave the row behind; when we cannot tell WHICH row
    // this task is, the safe answer is to delete nothing rather than the wrong
    // thing.
    if (typeof adopted === 'string' && adopted !== 'ambiguous') remoteId = adopted;
  }

  if (remoteId) {
    await getPool().query(`DELETE FROM public.tasks WHERE id = $1`, [remoteId]);
  }

  clearTaskMapping(localTaskId);
  clearReferenceMapping(localTaskId, 'task_lead');
}
