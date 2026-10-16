import { queryAll, queryOne, runQuery } from './db.js';
import {
  getPool,
  supabasePersistenceEnabled,
  withSupabaseTransaction,
} from './supabaseStaffSync.js';

/**
 * ============================================================================
 * MEETING PERSISTENCE ⇄ SUPABASE
 * ============================================================================
 * The scheduling service reads and writes the local SQLite database. On Vercel
 * that database lives in an ephemeral `/tmp`, so a schedule would vanish the
 * moment a serverless instance recycles. To make schedules durable we mirror
 * every meeting write into Supabase (the durable store) and, on serverless
 * boot, project the Supabase rows back into the local database before serving.
 *
 * Conventions (kept consistent with the rest of the runtime):
 *  - SQLite integers map to deterministic UUIDs. Users resolve by EMAIL via
 *    public.users (never by guessing the UUID shape), clients are probed in both
 *    the hex and decimal layouts so either import style is found.
 *  - `supabase_sync_ids(entity='meeting')` is the authoritative local↔remote id
 *    map, so a meeting is always updated in place rather than duplicated.
 *
 * Every function here is best-effort: a Supabase outage must never abort a local
 * scheduling write. Callers wrap them in try/catch.
 */

const MEETING_PREFIX = 'f';
const CLIENT_PREFIX = 'c';

type LocalMeetingRow = {
  id: number;
  lead_id: number | null;
  title: string;
  purpose: string | null;
  notes: string | null;
  location: string | null;
  meeting_date: string;
  start_time: string;
  end_time: string | null;
  status: string;
  cancellation_reason: string | null;
  reminder_offset_minutes: number;
  reminder_offsets_minutes: string | null;
  created_by: number;
  cancelled_by: number | null;
  created_at: string | null;
  updated_at: string | null;
};

/** Serverless check: on Vercel the local DB is disposable and Supabase is the source of truth. */
function serverlessDatabase(): boolean {
  return Boolean(process.env.VERCEL) || process.env.MEETINGS_SYNC_FROM_SUPABASE === '1';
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

function parseOffsets(raw: string | null, fallback: number): number[] {
  try {
    const parsed = JSON.parse(raw ?? '');
    if (Array.isArray(parsed)) {
      const cleaned = [...new Set(parsed.map(Number).filter((n) => Number.isFinite(n) && n > 0))];
      if (cleaned.length) return cleaned;
    }
  } catch {
    /* fall through to the single-offset default */
  }
  return [Number.isFinite(fallback) && fallback > 0 ? fallback : 60];
}

function localEmail(localId: number): string | null {
  return (
    queryOne<{ email: string }>('SELECT email FROM users WHERE id = ?', [localId])?.email?.toLowerCase() ??
    null
  );
}
function localIdByEmail(email: string | null | undefined): number | null {
  if (!email) return null;
  return (
    queryOne<{ id: number }>('SELECT id FROM users WHERE lower(email) = lower(?)', [email])?.id ?? null
  );
}

/** local user id -> auth.users uuid (via public.users by email). */
async function authIdsForEmails(emails: string[]): Promise<Map<string, string>> {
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

export function meetingMapping(localId: number): string | null {
  return (
    queryOne<{ remote_id: string }>(
      `SELECT remote_id FROM supabase_sync_ids WHERE entity = 'meeting' AND local_id = ?`,
      [localId]
    )?.remote_id ?? null
  );
}
export function mappedLocalMeetingId(remoteId: string): number | null {
  const row = queryOne<{ local_id: number }>(
    `SELECT local_id FROM supabase_sync_ids WHERE entity = 'meeting' AND remote_id = ?`,
    [remoteId]
  );
  return row ? Number(row.local_id) : null;
}
function setMeetingMapping(localId: number, remoteId: string): void {
  runQuery(
    `DELETE FROM supabase_sync_ids WHERE entity = 'meeting' AND remote_id = ? AND local_id <> ?`,
    [remoteId, localId]
  );
  runQuery(
    `INSERT INTO supabase_sync_ids (entity, local_id, remote_id) VALUES ('meeting', ?, ?)
     ON CONFLICT(entity, local_id) DO UPDATE SET remote_id = excluded.remote_id`,
    [localId, remoteId]
  );
}

function nextLocalMeetingId(used: Set<number>): number {
  const max =
    queryOne<{ id: number }>('SELECT MAX(id) AS id FROM meetings')?.id ?? 0;
  let id = Number(max) + 1;
  while (used.has(id)) id += 1;
  used.add(id);
  return id;
}

/** The Supabase clients uuid for a local lead id, probing both id layouts. */
async function resolveClientUuid(localLeadId: number | null): Promise<string | null> {
  if (!localLeadId) return null;
  const candidates = [hexUuid(CLIENT_PREFIX, localLeadId), decUuid(CLIENT_PREFIX, localLeadId)];
  const res = await getPool().query<{ id: string }>(
    `SELECT id::text FROM public.clients WHERE id = ANY($1::uuid[]) LIMIT 1`,
    [candidates]
  );
  return res.rows[0]?.id ?? null;
}

/** A Supabase clients uuid -> local lead id, probing both id layouts. */
function resolveLocalLeadId(uuid: string | null): number | null {
  if (!uuid) return null;
  for (const id of [uuidLocalId(uuid, CLIENT_PREFIX, 16), uuidLocalId(uuid, CLIENT_PREFIX, 10)]) {
    if (id && queryOne('SELECT id FROM leads WHERE id = ?', [id])) return id;
  }
  return null;
}

const toIso = (value: unknown): string | null =>
  value instanceof Date ? value.toISOString() : value == null ? null : String(value);
const timeHm = (value: unknown): string | null =>
  value == null ? null : String(value).slice(0, 5);
/**
 * 'YYYY-MM-DD' for a value read from a Supabase `date` column.
 *
 * node-postgres builds that Date at LOCAL midnight, so taking the UTC parts
 * would report the previous day anywhere ahead of UTC — measured against the
 * live backend: server text `2026-10-02` arrives as `2026-10-01T20:00:00Z` in
 * UTC+4, whose `toISOString().slice(0,10)` is `2026-10-01`. Calendar parts are
 * correct in every timezone, including Vercel's UTC where this used to work by
 * accident.
 */
const dateYmd = (value: unknown): string => {
  if (value instanceof Date) {
    return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
  }
  const raw = String(value);
  const match = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : raw;
};

/**
 * Mirrors one local meeting (plus its participants and reminders) into Supabase.
 * Idempotent: the remote row id comes from the sync map, so repeated edits
 * update the same row instead of piling up duplicates.
 */
export async function mirrorMeetingToSupabase(localMeetingId: number): Promise<void> {
  if (!supabasePersistenceEnabled()) return;

  const meeting = queryOne<LocalMeetingRow>('SELECT * FROM meetings WHERE id = ?', [localMeetingId]);
  if (!meeting) return;

  const participants = queryAll<{ user_id: number }>(
    'SELECT user_id FROM meeting_participants WHERE meeting_id = ?',
    [localMeetingId]
  ).map((row) => Number(row.user_id));

  const reminders = queryAll<{
    user_id: number;
    remind_at: string;
    offset_minutes: number;
    status: string;
    sent_at: string | null;
  }>(
    `SELECT user_id, remind_at, offset_minutes, status, sent_at
     FROM meeting_reminders WHERE meeting_id = ?`,
    [localMeetingId]
  );

  const neededLocalIds = new Set<number>([
    Number(meeting.created_by),
    ...participants,
    ...reminders.map((r) => Number(r.user_id)),
  ]);
  if (meeting.cancelled_by) neededLocalIds.add(Number(meeting.cancelled_by));

  const emailByLocal = new Map<number, string>();
  const emails: string[] = [];
  for (const id of neededLocalIds) {
    const email = localEmail(id);
    if (email) {
      emailByLocal.set(id, email);
      emails.push(email);
    }
  }
  const authIds = await authIdsForEmails(emails);
  const authFor = (localId: number): string | null => {
    const email = emailByLocal.get(localId);
    return email ? authIds.get(email) ?? null : null;
  };

  const createdBy = authFor(Number(meeting.created_by));
  if (!createdBy) {
    console.error(
      `[Meetings] Cannot mirror meeting ${localMeetingId}: creator is not present in Supabase (public.users).`
    );
    return;
  }
  const cancelledBy = meeting.cancelled_by ? authFor(Number(meeting.cancelled_by)) : null;
  const leadUuid = await resolveClientUuid(meeting.lead_id);
  const remoteId = meetingMapping(localMeetingId) ?? hexUuid(MEETING_PREFIX, localMeetingId);
  const offsets = parseOffsets(meeting.reminder_offsets_minutes, meeting.reminder_offset_minutes);

  const participantAuth = participants
    .map((id) => ({ localId: id, authId: authFor(id) }))
    .filter((p): p is { localId: number; authId: string } => Boolean(p.authId));
  const reminderAuth = reminders
    .map((r) => ({ ...r, authId: authFor(Number(r.user_id)) }))
    .filter((r): r is typeof r & { authId: string } => Boolean(r.authId));

  await withSupabaseTransaction(async (client) => {
    await client.query(
      `INSERT INTO public.meetings
         (id, lead_id, title, purpose, notes, location, meeting_date, start_time, end_time,
          status, cancellation_reason, reminder_offset_minutes, reminder_offsets_minutes,
          created_by, cancelled_by, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::int[],$14,$15,
               COALESCE($16::timestamptz, now()), now())
       ON CONFLICT (id) DO UPDATE SET
         lead_id = EXCLUDED.lead_id, title = EXCLUDED.title, purpose = EXCLUDED.purpose,
         notes = EXCLUDED.notes, location = EXCLUDED.location,
         meeting_date = EXCLUDED.meeting_date, start_time = EXCLUDED.start_time,
         end_time = EXCLUDED.end_time, status = EXCLUDED.status,
         cancellation_reason = EXCLUDED.cancellation_reason,
         reminder_offset_minutes = EXCLUDED.reminder_offset_minutes,
         reminder_offsets_minutes = EXCLUDED.reminder_offsets_minutes,
         created_by = EXCLUDED.created_by, cancelled_by = EXCLUDED.cancelled_by,
         updated_at = now()`,
      [
        remoteId,
        leadUuid,
        meeting.title,
        meeting.purpose,
        meeting.notes,
        meeting.location,
        meeting.meeting_date,
        meeting.start_time,
        meeting.end_time,
        meeting.status,
        meeting.cancellation_reason,
        meeting.reminder_offset_minutes,
        offsets,
        createdBy,
        cancelledBy,
        meeting.created_at,
      ]
    );

    await client.query(
      `DELETE FROM public.meeting_participants
        WHERE meeting_id = $1 AND user_id <> ALL($2::uuid[])`,
      [remoteId, participantAuth.map((p) => p.authId)]
    );
    for (const p of participantAuth) {
      await client.query(
        `INSERT INTO public.meeting_participants (meeting_id, user_id) VALUES ($1, $2)
         ON CONFLICT (meeting_id, user_id) DO NOTHING`,
        [remoteId, p.authId]
      );
    }

    await client.query(
      `UPDATE public.meeting_reminders SET status = 'cancelled'
        WHERE meeting_id = $1 AND status = 'pending'
          AND (offset_minutes <> ALL($2::int[]) OR user_id <> ALL($3::uuid[]))`,
      [remoteId, offsets, reminderAuth.map((r) => r.authId)]
    );
    for (const r of reminderAuth) {
      await client.query(
        `INSERT INTO public.meeting_reminders (meeting_id, user_id, remind_at, offset_minutes, status, sent_at)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (meeting_id, user_id, offset_minutes)
         DO UPDATE SET remind_at = EXCLUDED.remind_at, status = EXCLUDED.status,
                       sent_at = EXCLUDED.sent_at`,
        [remoteId, r.authId, r.remind_at, r.offset_minutes, r.status, r.sent_at]
      );
    }
  });

  setMeetingMapping(localMeetingId, remoteId);
}

/**
 * Projects Supabase meetings/participants/reminders into the local database.
 * Only runs where Supabase is the source of truth (serverless), so a local dev
 * database is never clobbered. Upsert-only: a local meeting that has not yet
 * been mirrored is never deleted.
 */
export async function syncSupabaseMeetingsToSqlite(force = false): Promise<number> {
  if (!supabasePersistenceEnabled()) return 0;
  if (!force && !serverlessDatabase()) return 0;

  const pool = getPool();
  const meetings = await pool.query<{
    id: string;
    lead_id: string | null;
    title: string;
    purpose: string | null;
    notes: string | null;
    location: string | null;
    meeting_date: string;
    start_time: string;
    end_time: string | null;
    status: string;
    cancellation_reason: string | null;
    reminder_offset_minutes: number;
    reminder_offsets_minutes: number[] | null;
    created_by_email: string | null;
    cancelled_by_email: string | null;
    created_at: string | Date | null;
    updated_at: string | Date | null;
  }>(
    `SELECT m.id::text, m.lead_id::text, m.title, m.purpose, m.notes, m.location,
            m.meeting_date::text, m.start_time::text, m.end_time::text, m.status,
            m.cancellation_reason, m.reminder_offset_minutes,
            COALESCE(m.reminder_offsets_minutes, ARRAY[m.reminder_offset_minutes]) AS reminder_offsets_minutes,
            (SELECT lower(u.email) FROM public.users u
              WHERE u.auth_user_id = m.created_by OR u.id = m.created_by LIMIT 1) AS created_by_email,
            (SELECT lower(u.email) FROM public.users u
              WHERE u.auth_user_id = m.cancelled_by OR u.id = m.cancelled_by LIMIT 1) AS cancelled_by_email,
            m.created_at, m.updated_at
     FROM public.meetings m
     ORDER BY m.meeting_date ASC, m.start_time ASC`
  );

  const used = new Set<number>();
  const syncedLocalIds: number[] = [];

  for (const row of meetings.rows) {
    const remoteId = row.id;
    let localId = mappedLocalMeetingId(remoteId);
    if (!localId) {
      const derived = uuidLocalId(remoteId, MEETING_PREFIX, 10);
      const existing = derived
        ? queryOne<{ id: number; title: string; meeting_date: string; start_time: string }>(
            'SELECT id, title, meeting_date, start_time FROM meetings WHERE id = ?',
            [derived]
          )
        : null;
      if (derived && !used.has(derived) && !existing) {
        localId = derived;
      } else if (
        derived &&
        existing &&
        !used.has(derived) &&
        existing.title === row.title &&
        existing.meeting_date === dateYmd(row.meeting_date) &&
        timeHm(existing.start_time) === timeHm(row.start_time)
      ) {
        // Same meeting already present locally under the imported id layout.
        localId = derived;
      } else {
        localId = nextLocalMeetingId(used);
      }
      setMeetingMapping(localId, remoteId);
    }
    used.add(localId);
    syncedLocalIds.push(localId);

    const createdBy = localIdByEmail(row.created_by_email);
    if (!createdBy) {
      // Without a creator the meeting cannot satisfy the NOT NULL local FK; it
      // will be picked up on a later sync once the staff directory has loaded.
      console.warn(
        `[Meetings] Skipping Supabase meeting ${remoteId}: creator "${row.created_by_email ?? 'unknown'}" is not a known staff member yet.`
      );
      continue;
    }
    const cancelledBy = localIdByEmail(row.cancelled_by_email);
    const leadId = resolveLocalLeadId(row.lead_id);
    const offsets = parseOffsets(JSON.stringify(row.reminder_offsets_minutes ?? []), row.reminder_offset_minutes);

    runQuery(
      `INSERT INTO meetings
         (id, lead_id, title, purpose, notes, location, meeting_date, start_time, end_time,
          status, cancellation_reason, reminder_offset_minutes, reminder_offsets_minutes,
          created_by, cancelled_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')), COALESCE(?, datetime('now')))
       ON CONFLICT(id) DO UPDATE SET
         lead_id = excluded.lead_id, title = excluded.title, purpose = excluded.purpose,
         notes = excluded.notes, location = excluded.location,
         meeting_date = excluded.meeting_date, start_time = excluded.start_time,
         end_time = excluded.end_time, status = excluded.status,
         cancellation_reason = excluded.cancellation_reason,
         reminder_offset_minutes = excluded.reminder_offset_minutes,
         reminder_offsets_minutes = excluded.reminder_offsets_minutes,
         created_by = excluded.created_by, cancelled_by = excluded.cancelled_by,
         updated_at = excluded.updated_at`,
      [
        localId,
        leadId,
        row.title,
        row.purpose,
        row.notes,
        row.location,
        dateYmd(row.meeting_date),
        timeHm(row.start_time),
        timeHm(row.end_time),
        row.status,
        row.cancellation_reason,
        row.reminder_offset_minutes,
        JSON.stringify(offsets),
        createdBy,
        cancelledBy,
        toIso(row.created_at),
        toIso(row.updated_at),
      ]
    );
  }

  if (syncedLocalIds.length) {
    const placeholders = syncedLocalIds.map(() => '?').join(',');

    const participants = await pool.query<{ meeting_id: string; email: string }>(
      `SELECT mp.meeting_id::text, lower(u.email) AS email
       FROM public.meeting_participants mp
       JOIN public.users u ON u.auth_user_id = mp.user_id OR u.id = mp.user_id`
    );
    const reminders = await pool.query<{
      meeting_id: string;
      email: string;
      remind_at: string | Date;
      offset_minutes: number;
      status: string;
      sent_at: string | Date | null;
    }>(
      `SELECT mr.meeting_id::text, lower(u.email) AS email,
              mr.remind_at, mr.offset_minutes, mr.status, mr.sent_at
       FROM public.meeting_reminders mr
       JOIN public.users u ON u.auth_user_id = mr.user_id OR u.id = mr.user_id`
    );

    const localIdForRemote = (remoteId: string): number | null => {
      const localId = mappedLocalMeetingId(remoteId);
      return localId && syncedLocalIds.includes(localId) ? localId : null;
    };

    runQuery(`DELETE FROM meeting_participants WHERE meeting_id IN (${placeholders})`, syncedLocalIds);
    for (const p of participants.rows) {
      const localId = localIdForRemote(p.meeting_id);
      const userId = localIdByEmail(p.email);
      if (localId && userId) {
        runQuery(
          'INSERT OR IGNORE INTO meeting_participants (meeting_id, user_id) VALUES (?, ?)',
          [localId, userId]
        );
      }
    }

    runQuery(`DELETE FROM meeting_reminders WHERE meeting_id IN (${placeholders})`, syncedLocalIds);
    for (const r of reminders.rows) {
      const localId = localIdForRemote(r.meeting_id);
      const userId = localIdByEmail(r.email);
      if (localId && userId) {
        runQuery(
          `INSERT OR IGNORE INTO meeting_reminders
             (meeting_id, user_id, remind_at, offset_minutes, status, sent_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [localId, userId, toIso(r.remind_at), r.offset_minutes, r.status, toIso(r.sent_at)]
        );
      }
    }
  }

  return syncedLocalIds.length;
}
