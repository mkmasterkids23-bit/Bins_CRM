import { queryAll, queryOne, runQuery } from '../db.js';
import { MeetingAssignee, MeetingRow, MeetingStatus, MeetingView } from './types.js';
import { computeReminderAt, formatReminderLabel, normalizeReminderOffsets } from './time.js';
import { notifyUsers } from '../notifications.js';

/**
 * Persistence helpers shared by every scheduling action: the canonical meeting
 * query, row mapping, assignment persistence and reminder (re)generation.
 */

// The one SELECT used everywhere so meetings always come back with their client
// and creator context attached.
export const MEETING_SELECT = `
  SELECT m.*,
         l.name    AS lead_name,
         l.company AS lead_company,
         l.email   AS lead_email,
         l.status  AS lead_status,
         cu.name   AS created_by_name
  FROM meetings m
  LEFT JOIN leads l  ON m.lead_id = l.id
  LEFT JOIN users cu ON m.created_by = cu.id
`;

/** Employee ids assigned to a meeting - the authoritative assignment list. */
export function getMeetingEmployeeIds(meetingId: number): number[] {
  return queryAll<{ user_id: number }>(
    'SELECT user_id FROM meeting_participants WHERE meeting_id = ?',
    [meetingId]
  ).map((row) => Number(row.user_id));
}

/** Filters input to real, existing user accounts and de-duplicates them. */
export function normalizeEmployeeIds(ids: number[] | undefined | null): number[] {
  const cleaned = [
    ...new Set((ids || []).map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0)),
  ];
  if (cleaned.length === 0) return [];
  const rows = queryAll<{ id: number }>(
    `SELECT id FROM users WHERE id IN (${cleaned.map(() => '?').join(',')})`,
    cleaned
  );
  return rows.map((r) => Number(r.id));
}

/** Replaces the meeting's assigned employees. */
export function attachEmployees(meetingId: number, employeeIds: number[]): void {
  runQuery('DELETE FROM meeting_participants WHERE meeting_id = ?', [meetingId]);
  for (const userId of employeeIds) {
    runQuery(
      `INSERT OR IGNORE INTO meeting_participants (meeting_id, user_id, created_at)
       VALUES (?, ?, datetime('now'))`,
      [meetingId, userId]
    );
  }
}

/**
 * (Re)creates pending reminders for each employee and selected time offset.
 * Called on create, reschedule and reassignment so reminder times track the
 * meeting's current date/time.
 * Reminders already delivered are preserved as an audit trail.
 */
export function syncReminders(
  meetingId: number,
  employeeIds: number[],
  meetingDate: string,
  startTime: string,
  offsetMinutes: number[]
): void {
  const offsets = normalizeReminderOffsets(offsetMinutes);
  const assigned = [...new Set(employeeIds)];
  const employeeMarks = assigned.map(() => '?').join(',');
  runQuery(
    `UPDATE meeting_reminders SET status = 'cancelled'
     WHERE meeting_id = ? AND status = 'pending'
       AND (offset_minutes NOT IN (${offsets.map(() => '?').join(',')})
         OR user_id NOT IN (${employeeMarks}))`,
    [meetingId, ...offsets, ...assigned]
  );

  for (const userId of assigned) {
    for (const offset of offsets) {
      const remindAt = computeReminderAt(meetingDate, startTime, offset);
      const existing = queryOne<{ id: number; status: string }>(
        `SELECT id, status FROM meeting_reminders
         WHERE meeting_id = ? AND user_id = ? AND offset_minutes = ?`,
        [meetingId, userId, offset]
      );
      if (existing) {
        if (existing.status !== 'sent') {
          runQuery(
            `UPDATE meeting_reminders SET remind_at = ?, status = 'pending'
             WHERE id = ?`,
            [remindAt, existing.id]
          );
        }
      } else {
        runQuery(
          `INSERT INTO meeting_reminders (meeting_id, user_id, remind_at, offset_minutes, status)
           VALUES (?, ?, ?, ?, 'pending')`,
          [meetingId, userId, remindAt, offset]
        );
      }
    }
  }
}

/**
 * Sends one in-app notification about a meeting; best effort so it cannot
 * abort a write.
 *
 * Routed through the notification module rather than inserting a row by hand:
 * a raw INSERT stays on this instance, and on serverless this instance's
 * database is thrown away at the end of the request. `handleSchedulingAsync`
 * flushes the mirror before it answers.
 */
export function notifyUser(
  userId: number,
  leadId: number | null,
  meetingId: number,
  message: string
): void {
  try {
    notifyUsers([userId], {
      type: 'meeting',
      message,
      leadId,
      meetingId,
    });
  } catch (e) {
    console.error('Failed to create meeting notification:', e);
  }
}

/** Timeline write is best-effort: never block scheduling on it. */
export function logOnLeadTimeline(leadId: number, authorId: number, note: string): void {
  try {
    runQuery(
      `INSERT INTO activity_log (lead_id, author_id, note, type, created_at)
       VALUES (?, ?, ?, 'meeting', datetime('now'))`,
      [leadId, authorId, note]
    );
  } catch (e) {
    console.error('Failed to write meeting entry on lead timeline:', e);
  }
}

export function clientLabelFor(meeting: MeetingRow): string {
  return meeting.lead_name
    ? `${meeting.lead_name}${meeting.lead_company ? ` (${meeting.lead_company})` : ''}`
    : 'an internal client';
}

/** Maps a raw joined row into the API/chatbot shape. */
export function toMeetingView(row: MeetingRow): MeetingView {
  const employeeIds = getMeetingEmployeeIds(row.id);

  const employees: MeetingAssignee[] = employeeIds.length
    ? queryAll<MeetingAssignee>(
        `SELECT id, name, email, role FROM users
         WHERE id IN (${employeeIds.map(() => '?').join(',')})
         ORDER BY role ASC, name ASC`,
        employeeIds
      )
    : [];

  const reminder = queryOne<{ status: string; sent_at: string | null }>(
    `SELECT status, sent_at FROM meeting_reminders
     WHERE meeting_id = ? AND offset_minutes = ?
     ORDER BY user_id LIMIT 1`,
    [row.id, row.reminder_offset_minutes ?? 60]
  );

  const offset = row.reminder_offset_minutes ?? 60;
  let configuredOffsets: number[] = [offset];
  try {
    configuredOffsets = normalizeReminderOffsets(JSON.parse(row.reminder_offsets_minutes));
  } catch {
    configuredOffsets = normalizeReminderOffsets(undefined, offset);
  }
  const reminderAt = computeReminderAt(row.meeting_date, row.start_time, offset);

  return {
    id: row.id,
    lead_id: row.lead_id,
    lead_name: row.lead_name ?? null,
    lead_company: row.lead_company ?? null,
    lead_email: row.lead_email ?? null,
    lead_status: row.lead_status ?? null,
    title: row.title,
    purpose: row.purpose ?? null,
    notes: row.notes ?? null,
    location: row.location ?? null,
    meeting_date: row.meeting_date,
    start_time: row.start_time,
    end_time: row.end_time ?? null,
    status: (row.status ?? 'scheduled') as MeetingStatus,
    cancellation_reason: row.cancellation_reason ?? null,
    reminder_offset_minutes: offset,
    reminder_offsets_minutes: configuredOffsets,
    reminder_at: reminderAt,
    reminder_time_label: formatReminderLabel(row.meeting_date, reminderAt),
    created_by: row.created_by,
    created_by_name: row.created_by_name ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    employee_ids: employeeIds,
    employees,
    reminder_status: reminder?.status ?? null,
    reminder_sent_at: reminder?.sent_at ?? null,
  };
}

/** Loads a single meeting with its client context, or null. */
export function loadMeetingRow(meetingId: number): MeetingRow | null {
  return queryOne<MeetingRow>(MEETING_SELECT + ' WHERE m.id = ?', [meetingId]);
}
