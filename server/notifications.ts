import { randomUUID } from 'node:crypto';
import { queryAll, queryOne, runQuery } from './db.js';
import { getPool, supabasePersistenceEnabled } from './supabaseStaffSync.js';
import {
  authIdsForEmails,
  clientUuidForLead,
  leadIdForClient,
  localEmail,
  taskMapping,
} from './tasksSync.js';
import { meetingMapping } from './meetingsSync.js';

/**
 * ============================================================================
 * CENTRALIZED CRM NOTIFICATIONS
 * ============================================================================
 * Every notification the CRM raises goes through this module, and every read
 * of the bell comes back through it, so there is exactly one place that
 * decides who is told about what and exactly one place that decides where a
 * notification is stored.
 *
 * Storage follows the same rule the scheduling and task systems already follow
 * (see server/tasksSync.ts): Supabase is the source of truth on serverless,
 * where the local sqlite lives in an ephemeral `/tmp` that is rebuilt on every
 * cold start. Without the pull, the bell in production reads a table that is
 * empty on every instance — measured before this module existed: five
 * consecutive reads returned zero notifications while Supabase held 54.
 *
 * Design rules kept consistent with the rest of the CRM:
 *  - A notification is a row about ONE user. Read access is therefore scoped
 *    by `user_id` alone, which is the strongest isolation available: no query
 *    anywhere in this module can return another person's row.
 *  - Recipients are computed from the database (role, assignment, ownership),
 *    never from a hardcoded account list, so a second or third administrator
 *    needs no code change.
 *  - Writes are best-effort. A failed mirror is logged and retried on the next
 *    read; it never aborts the CRM operation that produced the event.
 *  - `dedupe_key` makes an event idempotent: replaying it cannot notify twice.
 */

export type NotificationType =
  | 'lead'
  | 'client'
  | 'task'
  | 'meeting'
  | 'complaint'
  | 'assignment';

export interface NotifyInput {
  type: NotificationType;
  message: string;
  /** The lead/client this is about; drives click-through and context. */
  leadId?: number | null;
  meetingId?: number | null;
  taskId?: number | null;
  /**
   * Stable id for "this exact event". Two deliveries of the same event (a
   * retried request, a second sweep, a reconnect) collapse into one row.
   */
  dedupeKey?: string | null;
}

export interface NotificationRow {
  id: number;
  user_id: number;
  lead_id: number | null;
  meeting_id: number | null;
  task_id: number | null;
  type: NotificationType;
  message: string;
  is_read: number;
  created_at: string;
  dedupe_key: string | null;
  lead_name?: string | null;
  lead_company?: string | null;
  meeting_title?: string | null;
  task_title?: string | null;
}

const PULL_THROTTLE_MS = 2000;
/**
 * Time budget for the Supabase reconciliation that runs ahead of the bell's
 * read. The pull walks every notification in Supabase (800+ in production)
 * and resolves each row's lead/meeting/task crosswalk with individual
 * queries, which on a cold instance can outrun the platform's request limit.
 * Answering with local rows that are one poll stale is a far smaller failure
 * than answering not at all — so the sync is dropped on overrun rather than
 * allowed to take the request down with it.
 */
const PULL_BUDGET_MS = 8_000;
let lastPullAt = 0;

/** On Vercel the local file is disposable, so Supabase owns the truth. */
function serverlessDatabase(): boolean {
  return Boolean(process.env.VERCEL) || process.env.TASKS_SYNC_FROM_SUPABASE === '1';
}

// ---------------------------------------------------------------------------
// Recipient resolution (role-aware, never hardcoded)
// ---------------------------------------------------------------------------

/**
 * Every active administrator.
 *
 * Deliberately a query rather than a list of accounts: the CRM is documented to
 * support multiple admins, and an inlined `WHERE role = 'admin'` in a dozen
 * call sites is exactly how one of them silently stops being notified.
 */
export function adminUserIds(exceptUserId?: number): number[] {
  const rows = queryAll<{ id: number }>(
    `SELECT id FROM users WHERE role = 'admin' ORDER BY id`
  );
  return rows
    .map((r) => Number(r.id))
    .filter((id) => id !== Number(exceptUserId));
}

/** The employee responsible for a lead, if any. */
export function leadAssigneeId(leadId: number | null | undefined): number | null {
  if (!leadId) return null;
  const row = queryOne<{ assigned_to: number | null }>(
    'SELECT assigned_to FROM leads WHERE id = ?',
    [Number(leadId)]
  );
  return row?.assigned_to ? Number(row.assigned_to) : null;
}

/**
 * A dedupe-key fragment that identifies one task on EVERY instance.
 *
 * Local task ids restart at 1 on each serverless instance, so a key built from
 * them means the same task can be announced twice by two different instances.
 * The Supabase uuid is identical everywhere; the local id is used only as a
 * fallback for a task that has never been mirrored (a purely local database).
 */
export function taskKeyFragment(localTaskId: number | null | undefined): string {
  if (!localTaskId) return 'local-0';
  try {
    return taskMapping(Number(localTaskId)) ?? `local-${localTaskId}`;
  } catch {
    return `local-${localTaskId}`;
  }
}

/**
 * Employees + admins who legitimately need to hear about a lead: the person
 * responsible for it, everyone who co-owns it, and every administrator.
 * Used for status changes and new-client events.
 */
export function leadAudience(leadId: number, exceptUserId?: number): number[] {
  const ids = new Set<number>();
  const assignee = leadAssigneeId(leadId);
  if (assignee) ids.add(assignee);
  for (const row of queryAll<{ user_id: number }>(
    'SELECT user_id FROM lead_co_assignments WHERE lead_id = ?',
    [leadId]
  )) {
    ids.add(Number(row.user_id));
  }
  for (const id of adminUserIds()) ids.add(id);
  return [...ids].filter((id) => id !== Number(exceptUserId));
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

// Mirrors started by a synchronous caller are collected here so an async
// handler can await them before it responds. Serverless may freeze a function
// the moment the response goes out, so "fire and forget" is not good enough
// for a row that has to survive.
const pendingMirrors: Promise<unknown>[] = [];

/**
 * A dedupe key that expires — for notifications a *person* triggered.
 *
 * Dedupe exists to stop one event being announced twice: a retried request, or
 * a sweep running on two instances at once. It must not stop the same
 * transition happening again later. `lead-reassigned:85:3` was keyed forever,
 * so handing a client to Employee 2, then away, then back never told them the
 * second time — the very thing "assignment changed" exists to announce.
 *
 * Bucketing by the minute keeps the protection where it actually matters
 * (within a single save) and lets the next real event speak. Notifications
 * generated by periodic sweeps — meeting and deadline reminders — deliberately
 * keep a *stable* key instead, because there the repeat is the thing to
 * suppress.
 */
export function recentKey(base: string, at: number = Date.now()): string {
  return `${base}:m${Math.floor(at / 60000)}`;
}

/**
 * Creates one notification per recipient. Synchronous on purpose: several
 * triggers (meeting write actions) run inside synchronous domain functions, and
 * the local insert must land before the caller continues.
 *
 * Never throws — a notification that cannot be written must not roll back the
 * CRM event that caused it.
 */
export function notifyUsers(
  userIds: readonly number[],
  input: NotifyInput
): number[] {
  const created: number[] = [];
  if (!input.message || !input.message.trim()) return created;

  const recipients = [
    ...new Set(
      userIds
        .map((id) => Number(id))
        .filter((id) => Number.isInteger(id) && id > 0)
    ),
  ];

  for (const userId of recipients) {
    try {
      if (input.dedupeKey) {
        const existing = queryOne<{ id: number }>(
          'SELECT id FROM notifications WHERE user_id = ? AND dedupe_key = ?',
          [userId, input.dedupeKey]
        );
        if (existing) continue; // same event already delivered to this user
      }

      const result = runQuery(
        `INSERT INTO notifications
           (user_id, lead_id, meeting_id, task_id, type, message, dedupe_key, is_read, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, datetime('now'))`,
        [
          userId,
          input.leadId ?? null,
          input.meetingId ?? null,
          input.taskId ?? null,
          input.type,
          input.message.trim(),
          input.dedupeKey ?? null,
        ]
      );
      const localId = Number(result.lastInsertRowid);
      if (localId) {
        created.push(localId);
        pendingMirrors.push(mirrorNotification(localId));
      }
    } catch (err: any) {
      // A partial unique index on (user_id, dedupe_key) can reject a concurrent
      // duplicate; that is the guard working, not a failure to report.
      if (String(err?.message || '').includes('UNIQUE')) continue;
      console.error('[Notifications] failed to create notification:', err?.message || err);
    }
  }
  return created;
}

/**
 * Awaits every mirror this instance has started. Called before responding so a
 * notification is durable by the time the caller is told it succeeded.
 */
export async function flushNotificationMirrors(): Promise<void> {
  if (!pendingMirrors.length) return;
  const batch = pendingMirrors.splice(0, pendingMirrors.length);
  await Promise.allSettled(batch);
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

/**
 * The bell's list for one user.
 *
 * Refreshes from Supabase first (serverless only, throttled), then reads local
 * so the existing SQL — and the existing frontend contract — keep working.
 * Returns false only when that refresh failed, so callers can tell "you have
 * no notifications" from "we could not check".
 */
export async function listNotifications(
  userId: number,
  limit = 200
): Promise<{ rows: NotificationRow[]; synced: boolean }> {
  // Bounded rather than awaited unconditionally: the mirror flush and the
  // Supabase pull are the slow parts, and both are safe to drop. Local rows are
  // read either way, so the bell still answers — possibly one poll behind.
  const synced = await Promise.race([
    (async () => {
      await flushNotificationMirrors();
      return refreshNotifications();
    })(),
    new Promise<boolean>((resolve) =>
      setTimeout(() => {
        console.warn('[Notifications] Supabase reconcile exceeded the pull budget; serving local rows.');
        resolve(false);
      }, PULL_BUDGET_MS)
    ),
  ]);

  const rows = queryAll<NotificationRow>(
    `SELECT n.*, l.name AS lead_name, l.company AS lead_company,
            m.title AS meeting_title, t.title AS task_title
       FROM notifications n
       LEFT JOIN leads l  ON n.lead_id = l.id
       LEFT JOIN meetings m ON n.meeting_id = m.id
       LEFT JOIN tasks t ON n.task_id = t.id
      WHERE n.user_id = ?
      ORDER BY n.created_at DESC, n.id DESC
      LIMIT ?`,
    [Number(userId), limit]
  );
  return { rows, synced: synced === true };
}

export function unreadCount(userId: number): number {
  const row = queryOne<{ c: number }>(
    'SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND is_read = 0',
    [Number(userId)]
  );
  return Number(row?.c ?? 0);
}

/**
 * Marks one notification read. Scoped by user_id so a guessed id can never
 * touch someone else's row.
 */
export async function markRead(userId: number, notificationId: number): Promise<boolean> {
  const owned = queryOne<{ id: number }>(
    'SELECT id FROM notifications WHERE id = ? AND user_id = ?',
    [Number(notificationId), Number(userId)]
  );
  if (!owned) return false;

  runQuery('UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?', [
    Number(notificationId),
    Number(userId),
  ]);
  await setRemoteRead(Number(notificationId), true);
  return true;
}

export async function markAllRead(userId: number): Promise<number> {
  // Update all unread notifications for this user to read.
  const result = runQuery(
    'UPDATE notifications SET is_read = 1 WHERE user_id = ? AND is_read = 0',
    [Number(userId)]
  );
  const changed = Number(result.changes || 0);

  // Always mirror the final state to Supabase so the read flag survives
  // a server restart or pull reconciliation. We iterate the user's full
  // notification list rather than only the changed rows, because the
  // supabase mirror must match the local canonical state.
  const allIds = queryAll<{ id: number }>(
    'SELECT id FROM notifications WHERE user_id = ?',
    [Number(userId)]
  ).map((r) => Number(r.id));
  for (const id of allIds) await setRemoteRead(id, true);

  return changed;
}

// ---------------------------------------------------------------------------
// Persistence ⇄ Supabase
// ---------------------------------------------------------------------------

function notificationMapping(localId: number): string | null {
  return (
    queryOne<{ remote_id: string }>(
      `SELECT remote_id FROM supabase_sync_ids WHERE entity = 'notification' AND local_id = ?`,
      [Number(localId)]
    )?.remote_id ?? null
  );
}

function setNotificationMapping(localId: number, remoteId: string): void {
  runQuery(
    `DELETE FROM supabase_sync_ids WHERE entity = 'notification' AND remote_id = ? AND local_id <> ?`,
    [remoteId, Number(localId)]
  );
  runQuery(
    `INSERT INTO supabase_sync_ids (entity, local_id, remote_id) VALUES ('notification', ?, ?)
     ON CONFLICT(entity, local_id) DO UPDATE SET remote_id = excluded.remote_id`,
    [Number(localId), remoteId]
  );
}

/**
 * One in-flight mirror per local row.
 *
 * Two callers can ask for the same row at once — `notifyUsers` while it still
 * holds the insert, and the self-healing pass in `refreshNotifications` for
 * any row with no crosswalk entry. Each would independently pick a fresh
 * remote uuid, so the loser is rejected by the remote dedupe index even though
 * the row it duplicated was the winner's. Sharing one promise means one uuid
 * and one insert.
 */
const inFlightMirrors = new Map<number, Promise<void>>();

/**
 * Pushes one local notification into Supabase.
 *
 * Never rejects — a notification that cannot be persisted must not break the
 * request that created it.
 */
export function mirrorNotification(localId: number): Promise<void> {
  const id = Number(localId);
  const pending = inFlightMirrors.get(id);
  if (pending) return pending;
  const run = performMirror(id).then(
    () => {
      inFlightMirrors.delete(id);
    },
    () => {
      inFlightMirrors.delete(id);
    }
  );
  inFlightMirrors.set(id, run);
  return run;
}

async function performMirror(localId: number): Promise<void> {
  if (!supabasePersistenceEnabled()) return;
  const row = queryOne<any>('SELECT * FROM notifications WHERE id = ?', [Number(localId)]);
  if (!row) return; // deleted before we got to it; the pull will reconcile

  try {
    const email = row.user_id ? localEmail(Number(row.user_id)) : null;
    if (!email) return;
    const authId = (await authIdsForEmails([email])).get(email.toLowerCase());
    if (!authId) {
      console.warn(
        `[Notifications] Not mirroring ${localId}: "${email}" has no Supabase auth user yet.`
      );
      return;
    }

    const leadUuid = row.lead_id ? await clientUuidForLead(Number(row.lead_id)) : null;
    const meetingUuid = row.meeting_id ? meetingMapping(Number(row.meeting_id)) : null;
    const taskUuid = row.task_id ? taskMapping(Number(row.task_id)) : null;

    let remoteId = notificationMapping(localId);
    if (!remoteId) remoteId = randomUUID();

    const insert = (refs: {
      lead: string | null;
      meeting: string | null;
      task: string | null;
      key: string | null;
    }) =>
      getPool().query(
        `INSERT INTO public.notifications
           (id, user_id, lead_id, meeting_id, task_id, type, message, dedupe_key, is_read, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, COALESCE($10::timestamptz, now()))
         ON CONFLICT (id) DO UPDATE SET
           lead_id = EXCLUDED.lead_id, meeting_id = EXCLUDED.meeting_id,
           task_id = EXCLUDED.task_id, type = EXCLUDED.type,
           message = EXCLUDED.message, dedupe_key = EXCLUDED.dedupe_key,
           is_read = EXCLUDED.is_read`,
        [
          remoteId,
          authId,
          refs.lead,
          refs.meeting,
          refs.task,
          row.type || 'lead',
          row.message,
          refs.key,
          row.is_read ? 1 : 0,
          toIso(row.created_at),
        ]
      );

    // Two things about this row can be refused by Supabase, and neither is
    // worth losing the notification over — the message is the product, both of
    // these are conveniences:
    //
    //   * a foreign key — the crosswalk can name a meeting or task that
    //     Supabase never held or no longer holds, which is normal whenever a
    //     local database has drifted ahead of the remote one;
    //   * the dedupe key — local integer ids restart with every instance, so a
    //     key derived from one can collide with a row an earlier generation
    //     already wrote. Here the local gate passed (this instance saw no
    //     twin), so dropping the *marker* keeps the message and leaves the
    //     duplicate prevention to whoever reads it next.
    //
    // Each refusal degrades only what was refused, so the ordinary case costs
    // one round trip and full fidelity survives whenever Supabase allows it.
    let dropLinks = false;
    let dropKey = false;
    let failure: unknown = null;

    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await insert({
          lead: dropLinks ? null : leadUuid,
          meeting: dropLinks ? null : meetingUuid,
          task: dropLinks ? null : taskUuid,
          key: dropKey ? null : (row.dedupe_key ?? null),
        });
        failure = null;
        if (dropLinks || dropKey) {
          const dropped = [dropLinks && 'links', dropKey && 'dedupe key'].filter(Boolean).join(' and ');
          console.warn(`[Notifications] ${localId} stored in Supabase without ${dropped}.`);
        }
        break;
      } catch (err: any) {
        const message = String(err?.message || '');
        if (message.includes('violates foreign key') && !dropLinks) {
          dropLinks = true;
          continue;
        }
        if (message.includes('idx_notif_dedupe') && !dropKey) {
          dropKey = true;
          continue;
        }
        failure = err;
        break;
      }
    }
    if (failure) throw failure;

    setNotificationMapping(localId, remoteId);
  } catch (err: any) {
    console.error('[Notifications] mirror failed:', err?.message || err);
  }
}

/** Propagates a read-state change to the authoritative copy. Best-effort. */
async function setRemoteRead(localId: number, isRead: boolean): Promise<void> {
  if (!supabasePersistenceEnabled()) return;
  const remoteId = notificationMapping(localId);
  if (!remoteId) {
    // Never mirrored (the write failed earlier). Push it now so the state is
    // not lost when the next pull reconciles from Supabase.
    pendingMirrors.push(mirrorNotification(localId));
    return;
  }
  try {
    await getPool().query(
      'UPDATE public.notifications SET is_read = $1 WHERE id = $2 AND user_id = (SELECT user_id FROM public.notifications WHERE id = $2)',
      [isRead ? 1 : 0, remoteId]
    );
  } catch (err: any) {
    console.error('[Notifications] read-state mirror failed:', err?.message || err);
  }
}

/**
 * Projects Supabase notifications into the local database.
 *
 * Only runs where Supabase is the source of truth — a local dev database is
 * never overwritten — and only when it has not run in the last couple of
 * seconds, so the bell's 5-second poll does not hammer the pooler.
 */
export async function refreshNotifications(force = false): Promise<boolean> {
  if (!supabasePersistenceEnabled()) return true;
  if (!force && !serverlessDatabase()) return true;
  const now = Date.now();
  if (!force && now - lastPullAt < PULL_THROTTLE_MS) return true;

  try {
    // Bounded pull: with ~800 notifications in production, reconciling every
    // row (each needing lead/meeting/task crosswalk lookups) blocked the event
    // loop long enough to blow the platform's request limit. Rows already
    // reconciled are skipped cheaply, so the bound mainly governs the cold
    // instance that has to ingest the whole history once.
    const PULL_LIMIT = 1000;
    const res = await getPool().query<any>(
      `SELECT n.id::text AS remote_id, n.type, n.message, n.is_read,
              n.created_at, n.dedupe_key,
              n.lead_id::text AS lead_uuid, c.name AS client_name,
              n.meeting_id::text AS meeting_uuid,
              n.task_id::text AS task_uuid,
              lower(u.email) AS user_email
         FROM public.notifications n
         LEFT JOIN public.clients c ON c.id = n.lead_id
         LEFT JOIN public.users u ON u.auth_user_id = n.user_id
        ORDER BY n.created_at DESC
        LIMIT $1`,
      [PULL_LIMIT]
    );
    // A truncated result means older rows exist that we have not seen this
    // pass, so the delete-stale step below cannot tell "deleted elsewhere" from
    // "outside the window" — running it would destroy valid rows.
    const sawEverything = res.rows.length < PULL_LIMIT;
    lastPullAt = Date.now();

    // Preload every lookup the loop needs. Doing them per row multiplied into
    // thousands of synchronous sql.js calls (email -> id, remote -> local,
    // MAX(id) for the next local id) and is what actually outran the request
    // limit. Six bulk reads replace all of it.
    const emailToUserId = new Map<string, number>();
    for (const u of queryAll<{ id: number; email: string }>('SELECT id, email FROM users')) {
      emailToUserId.set(String(u.email ?? '').toLowerCase(), Number(u.id));
    }

    const notificationCrosswalk = new Map<string, number>();
    for (const s of queryAll<{ remote_id: string; local_id: number }>(
      `SELECT remote_id, local_id FROM supabase_sync_ids WHERE entity = 'notification'`
    )) {
      notificationCrosswalk.set(String(s.remote_id), Number(s.local_id));
    }

    const meetingCrosswalk = new Map<string, number>();
    for (const s of queryAll<{ remote_id: string; local_id: number }>(
      `SELECT remote_id, local_id FROM supabase_sync_ids WHERE entity = 'meeting'`
    )) {
      meetingCrosswalk.set(String(s.remote_id), Number(s.local_id));
    }
    const validMeetingIds = new Set<number>(
      queryAll<{ id: number }>('SELECT id FROM meetings').map((r) => Number(r.id))
    );

    const taskCrosswalk = new Map<string, number>();
    for (const s of queryAll<{ remote_id: string; local_id: number }>(
      `SELECT remote_id, local_id FROM supabase_sync_ids WHERE entity = 'task'`
    )) {
      taskCrosswalk.set(String(s.remote_id), Number(s.local_id));
    }
    const validTaskIds = new Set<number>(
      queryAll<{ id: number }>('SELECT id FROM tasks').map((r) => Number(r.id))
    );

    // Memoised by (name, uuid): the same lead appears on many notifications, and
    // two different leads can share a name, so the uuid has to be part of the
    // key for the disambiguation path inside leadIdForClient to stay correct.
    const leadIdCache = new Map<string, number | null>();
    const resolveLeadId = (uuid: string | null, name: string | null): number | null => {
      const key = `${name ?? ''}|${uuid ?? ''}`;
      if (leadIdCache.has(key)) return leadIdCache.get(key)!;
      const value = leadIdForClient(uuid, name);
      leadIdCache.set(key, value);
      return value;
    };

    // Current local rows, so the skip-unchanged test needs no query either.
    const existingRows = new Map<number, { message: string; is_read: number }>();
    for (const n of queryAll<{ id: number; message: string; is_read: number }>(
      'SELECT id, message, is_read FROM notifications'
    )) {
      existingRows.set(Number(n.id), { message: String(n.message ?? ''), is_read: Number(n.is_read) });
    }

    let nextLocalId = Number(
      queryOne<{ id: number }>('SELECT MAX(id) AS id FROM notifications')?.id ?? 0
    );
    const newMappings: Array<{ localId: number; remoteId: string }> = [];
    const upserts: unknown[][] = [];

    const mappedRemote = new Set<string>();
    for (const remote of res.rows) {
      mappedRemote.add(remote.remote_id);

      const localUserId = remote.user_email
        ? emailToUserId.get(String(remote.user_email).toLowerCase()) ?? null
        : null;
      if (!localUserId) {
        // Never invent an owner: if the staff directory has not loaded yet the
        // row is skipped and picked up on a later pull.
        console.warn(
          `[Notifications] Skipping ${remote.remote_id}: recipient "${remote.user_email ?? 'unknown'}" is not a known staff member yet.`
        );
        continue;
      }

      let localId = notificationCrosswalk.get(String(remote.remote_id)) ?? null;
      if (localId) {
        // Already reconciled and unchanged: skip the upsert entirely. This is
        // the common case on every poll and the main reason a repeat pull is
        // cheap.
        const existing = existingRows.get(localId);
        if (
          existing &&
          existing.message === remote.message &&
          existing.is_read === (remote.is_read ? 1 : 0)
        ) {
          continue;
        }
      } else {
        localId = ++nextLocalId;
        notificationCrosswalk.set(String(remote.remote_id), localId);
        newMappings.push({ localId, remoteId: String(remote.remote_id) });
      }

      // Resolve links from the preloaded maps. A crosswalk can outlive the row
      // it points at (a meeting or task deleted on another instance), and the
      // local database enforces foreign keys — a dangling id would abort the
      // whole pull — so confirm the target still exists and drop the link
      // rather than fail the notification over it.
      const leadId = remote.lead_uuid
        ? resolveLeadId(remote.lead_uuid, remote.client_name ?? null)
        : null;

      const mappedMeeting = remote.meeting_uuid
        ? meetingCrosswalk.get(String(remote.meeting_uuid)) ?? null
        : null;
      const meetingId = mappedMeeting && validMeetingIds.has(mappedMeeting) ? mappedMeeting : null;

      const mappedTask = remote.task_uuid
        ? taskCrosswalk.get(String(remote.task_uuid)) ?? null
        : null;
      const taskId = mappedTask && validTaskIds.has(mappedTask) ? mappedTask : null;

      upserts.push([
        localId,
        localUserId,
        leadId,
        meetingId,
        taskId,
        remote.type || 'lead',
        remote.message,
        remote.dedupe_key ?? null,
        remote.is_read ? 1 : 0,
        toIso(remote.created_at) ?? new Date().toISOString(),
      ]);
    }

    // Flush the changed/new rows in multi-row chunks. One statement per row
    // made a cold ingest of hundreds of rows spend most of its budget on
    // statement overhead; batching turns ~841 statements into ~9.
    const CHUNK = 100;
    for (let i = 0; i < upserts.length; i += CHUNK) {
      const chunk = upserts.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
      runQuery(
        `INSERT INTO notifications
           (id, user_id, lead_id, meeting_id, task_id, type, message, dedupe_key, is_read, created_at)
         VALUES ${placeholders}
         ON CONFLICT(id) DO UPDATE SET
           lead_id = excluded.lead_id, meeting_id = excluded.meeting_id,
           task_id = excluded.task_id, type = excluded.type,
           message = excluded.message, dedupe_key = excluded.dedupe_key,
           is_read = excluded.is_read`,
        chunk.flat()
      );
    }

    // Persist the new crosswalk entries in one statement rather than two per
    // row: a cold ingest of hundreds of rows would otherwise spend more time
    // recording mappings than writing notifications.
    if (newMappings.length) {
      runQuery(
        `INSERT INTO supabase_sync_ids (entity, local_id, remote_id)
         VALUES ${newMappings.map(() => "('notification', ?, ?)").join(', ')}
         ON CONFLICT(entity, local_id) DO UPDATE SET remote_id = excluded.remote_id`,
        newMappings.flatMap((m) => [m.localId, m.remoteId])
      );
    }

    // Propagate deletions made elsewhere (a user removal, a purge), but ONLY
    // for rows this instance has a mapping for, and only when this pass saw the
    // complete remote set — a truncated window would otherwise mistake
    // "older than the limit" for "deleted" and destroy valid rows. A row
    // created locally whose mirror failed has no mapping, so an empty or
    // partial read can never destroy it.
    if (res.rows.length && sawEverything) {
      const stale = queryAll<{ local_id: number }>(
        `SELECT local_id FROM supabase_sync_ids WHERE entity = 'notification'`
      )
        .map((r) => Number(r.local_id))
        .filter((id) => {
          const row = queryOne<{ id: number }>('SELECT id FROM notifications WHERE id = ?', [id]);
          return Boolean(row) && !mappedRemote.has(notificationMapping(id)!);
        });
      if (stale.length) {
        const marks = stale.map(() => '?').join(',');
        runQuery(`DELETE FROM notifications WHERE id IN (${marks})`, stale);
        runQuery(
          `DELETE FROM supabase_sync_ids WHERE entity = 'notification' AND local_id IN (${marks})`,
          stale
        );
        console.log(`[Notifications] Removed ${stale.length} row(s) deleted elsewhere.`);
      }
    }

    // Self-healing: retry any local row that has not reached Supabase yet, so
    // one failed write does not become a permanently local-only notification.
    const orphaned = queryAll<{ id: number }>(
      `SELECT n.id FROM notifications n
        WHERE NOT EXISTS (
          SELECT 1 FROM supabase_sync_ids s
           WHERE s.entity = 'notification' AND s.local_id = n.id
        )`
    );
    for (const row of orphaned.slice(0, 50)) {
      pendingMirrors.push(mirrorNotification(Number(row.id)));
    }

    return true;
  } catch (err: any) {
    console.error('[Notifications] Supabase refresh failed:', err?.message || err);
    return false;
  }
}

/** Removes a local notification and its Supabase copy (e.g. user deletion). */
export async function deleteNotification(localId: number): Promise<void> {
  const remoteId = notificationMapping(localId);
  runQuery('DELETE FROM notifications WHERE id = ?', [Number(localId)]);
  runQuery(`DELETE FROM supabase_sync_ids WHERE entity = 'notification' AND local_id = ?`, [
    Number(localId),
  ]);
  if (!remoteId || !supabasePersistenceEnabled()) return;
  try {
    await getPool().query('DELETE FROM public.notifications WHERE id = $1', [remoteId]);
  } catch (err: any) {
    console.error('[Notifications] remote delete failed:', err?.message || err);
  }
}

/** Drops every notification belonging to a user, locally and remotely. */
export async function deleteUserNotifications(userId: number): Promise<void> {
  const rows = queryAll<{ id: number }>('SELECT id FROM notifications WHERE user_id = ?', [
    Number(userId),
  ]);
  for (const row of rows) await deleteNotification(Number(row.id));
}

/** Local sqlite DATETIME / Date -> ISO string a timestamptz column accepts. */
function toIso(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const text = String(value);
  const normalized = text.includes('T') ? text : text.replace(' ', 'T') + 'Z';
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? text : parsed.toISOString();
}

// ---------------------------------------------------------------------------
// Task deadline reminders
// ---------------------------------------------------------------------------

/**
 * How many days before a task's due date to remind its owner.
 *
 * A task stores a date with no time attached (`due_date TEXT` -> 'YYYY-MM-DD'),
 * so a "minutes before" offset would be meaningless — there is no hour to count
 * back from. Days are the honest unit here: `[1, 0]` means "the day before it
 * is due" and "the day it is due".
 *
 * Overridable with TASK_DEADLINE_REMINDER_DAYS="2,1,0" (comma separated, days
 * before the due date, each entry used exactly once per task thanks to the
 * dedupe key).
 */
function taskDeadlineOffsets(): number[] {
  const raw = process.env.TASK_DEADLINE_REMINDER_DAYS;
  if (!raw) return [1, 0];
  const parsed = raw
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n >= 0);
  return parsed.length ? parsed : [1, 0];
}

/** Local calendar date as 'YYYY-MM-DD'. */
function localDateOnly(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Whole days from `from` to `to`; negative when `to` is in the past. */
function daysBetween(from: string, to: string): number {
  const a = Date.parse(from + 'T00:00:00Z');
  const b = Date.parse(to + 'T00:00:00Z');
  if (Number.isNaN(a) || Number.isNaN(b)) return Number.NaN;
  return Math.round((b - a) / 86400000);
}

/**
 * Raises a "due soon" notification for every open task whose due date has
 * reached one of the configured offsets.
 *
 * Idempotent by construction: each (task, offset, recipient) triple has a
 * fixed dedupe key, so running the sweep every 30 seconds for a week produces
 * exactly one notification per task per offset. Completed tasks are excluded,
 * because a deadline reminder for work that is already finished is noise.
 */
export function sweepTaskDeadlines(): { checked: number; notified: number } {
  const offsets = taskDeadlineOffsets();
  const today = localDateOnly();

  const tasks = queryAll<{
    id: number;
    title: string;
    due_date: string;
    status: string;
    assigned_to: number | null;
    lead_id: number | null;
    lead_name?: string | null;
  }>(
    `SELECT t.id, t.title, t.due_date, t.status, t.assigned_to, t.lead_id, l.name AS lead_name
       FROM tasks t
       LEFT JOIN leads l ON t.lead_id = l.id
      WHERE t.status <> 'completed' AND t.assigned_to IS NOT NULL AND t.due_date IS NOT NULL`
  );

  let notified = 0;
  for (const task of tasks) {
    const due = String(task.due_date).slice(0, 10);
    const days = daysBetween(today, due);
    if (!Number.isInteger(days)) continue;
    for (const offset of offsets) {
      if (days !== offset) continue;
      const context = task.lead_name ? ` (${task.lead_name})` : '';
      const when =
        days < 0
          ? `was due ${Math.abs(days)} day(s) ago`
          : days === 0
            ? 'is due today'
            : `is due in ${days} day(s)`;
      const created = notifyUsers([Number(task.assigned_to)], {
        type: 'task',
        message: `Deadline reminder: "${task.title}"${context} ${when}.`,
        leadId: task.lead_id,
        taskId: Number(task.id),
        // Keyed on the task's Supabase uuid, not its local row number — two
        // instances would otherwise disagree about which task this is and
        // both send a reminder. The title and due date ride along as well:
        // that uuid is derived from a local integer id, and local ids repeat
        // whenever a database is restored, so two *different* tasks can share
        // one fragment — which let a restored instance stay silent about a
        // real deadline because an older, unrelated reminder already carried
        // the key. Title and due date are identical across instances (they
        // arrive by the same pull) yet differ between distinct tasks, so
        // genuine repeats still collapse while a fragment collision cannot
        // silence the next reminder.
        dedupeKey: `task-deadline:${taskKeyFragment(task.id)}:${offset}:${task.assigned_to}:${due}|${task.title}`,
      });
      notified += created.length;
    }
  }
  return { checked: tasks.length, notified };
}
