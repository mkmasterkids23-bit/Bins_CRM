import { queryAll, queryOne, runQuery } from '../db.js';
import { MeetingRow, MeetingView, SchedulingActor, SchedulingError } from './types.js';
import { assertCanAccessMeeting } from './access.js';
import { clientLabelFor, getMeetingEmployeeIds, MEETING_SELECT, toMeetingView } from './store.js';
import { formatDayLabel, formatTimeLabel, formatUtcStampAsLocalTime, nowUtcStamp } from './time.js';
import { notifyUsers } from '../notifications.js';
import { meetingMapping } from '../meetingsSync.js';

/**
 * ==========================================
 * ACTION: send_meeting_reminder
 * ==========================================
 * Delivers the reminder for a meeting to its assigned employees.
 *
 * `force` (default true) sends immediately, which is what the "Send reminder"
 * button and the chatbot use. With force false only reminders whose computed
 * time has already arrived are delivered.
 */
export function send_meeting_reminder(
  actor: SchedulingActor,
  meetingId: number,
  options: { force?: boolean } = {}
): { meeting: MeetingView; sent: number; skipped: number } {
  // Employees may remind themselves about their own meetings; admins may remind
  // anyone. Anyone else gets a 404 for meetings they cannot see.
  assertCanAccessMeeting(actor, meetingId);

  const meeting = queryOne<MeetingRow>(MEETING_SELECT + ' WHERE m.id = ?', [meetingId]);
  if (!meeting) throw new SchedulingError('Meeting not found', 404);
  if (meeting.status === 'cancelled') {
    throw new SchedulingError('Cannot send a reminder for a cancelled meeting', 400);
  }

  const force = options.force !== false;
  const nowStamp = nowUtcStamp();

  const reminders = queryAll<{ id: number; user_id: number; remind_at: string }>(
    `SELECT id, user_id, remind_at FROM meeting_reminders
     WHERE meeting_id = ? AND status = 'pending'
     ORDER BY remind_at ASC, id ASC`,
    [meetingId]
  );

  let sent = 0;
  let skipped = 0;

  const usersReminded = new Set<number>();
  for (const reminder of reminders) {
    if (force && usersReminded.has(reminder.user_id)) continue;
    if (!force && reminder.remind_at > nowStamp) {
      skipped += 1;
      continue;
    }
    deliverReminder(meeting, reminder.user_id, reminder.id, reminder.remind_at);
    usersReminded.add(reminder.user_id);
    sent += 1;
  }

  return { meeting: toMeetingView(meeting), sent, skipped };
}

/**
 * Writes one in-app reminder notification and marks the reminder delivered.
 *
 * Goes through the notification module so the row is mirrored to Supabase —
 * an inserted-here-only notification would be the one thing in the system that
 * vanished on the next cold start, which is exactly what a reminder must never
 * do.
 */
function deliverReminder(
  meeting: MeetingRow,
  userId: number,
  reminderId: number,
  remindAt: string
): void {
  const message =
    `Reminder: "${meeting.title}" with ${clientLabelFor(meeting)} starts at ` +
    `${formatTimeLabel(meeting.start_time)} on ${formatDayLabel(meeting.meeting_date)} ` +
    `(reminder time ${formatUtcStampAsLocalTime(remindAt)}).`;

  const created = notifyUsers([userId], {
    type: 'meeting',
    message,
    leadId: meeting.lead_id,
    meetingId: meeting.id,
    // Keyed on identity that is stable on every instance: the meeting's
    // Supabase uuid, the recipient, and the computed reminder time. Local row
    // numbers restart at 1 on each serverless instance, so keying on those
    // would let a second instance deliver the same reminder again.
    dedupeKey: `meeting-reminder:${meetingMapping(meeting.id) ?? `local-${meeting.id}`}:${userId}:${remindAt}`,
  });

  runQuery(
    `UPDATE meeting_reminders
     SET status = 'sent', sent_at = datetime('now'), notification_id = ?
     WHERE id = ?`,
    [created[0] ?? null, reminderId]
  );
}

/**
 * Background sweep driven by the scheduler interval. Sends every reminder whose
 * deadline has passed and that has not been cancelled or already delivered, so
 * the "15 minutes before" notification happens without anyone clicking a
 * button.
 *
 * Safe to run as often as you like: a delivered reminder has its status flipped
 * to 'sent', and an unfinished one is keyed, so the second pass finds nothing
 * to do.
 */
export function processDueReminders(): { sent: number; meetingIds: number[] } {
  const nowStamp = nowUtcStamp();

  const due = queryAll<{ id: number; meeting_id: number; user_id: number; remind_at: string }>(
    `SELECT id, meeting_id, user_id, remind_at
     FROM meeting_reminders
     WHERE status = 'pending' AND remind_at <= ?
     ORDER BY remind_at ASC`,
    [nowStamp]
  );

  let sent = 0;
  const meetingIds = new Set<number>();

  for (const reminder of due) {
    const meeting = queryOne<MeetingRow>(MEETING_SELECT + ' WHERE m.id = ?', [
      reminder.meeting_id,
    ]);

    // Anything that is no longer going to happen stops its reminders: a
    // cancelled meeting must never ping anyone, and a completed one has
    // nothing left to remind about. Only 'scheduled' meetings deliver.
    if (!meeting || meeting.status !== 'scheduled') {
      runQuery("UPDATE meeting_reminders SET status = 'cancelled' WHERE id = ?", [reminder.id]);
      continue;
    }

    deliverReminder(meeting, reminder.user_id, reminder.id, reminder.remind_at);
    sent += 1;
    meetingIds.add(reminder.meeting_id);
  }

  return { sent, meetingIds: [...meetingIds] };
}

/**
 * Upcoming reminders for the reminder centre in the scheduling UI. Employees
 * only ever see their own; admins may filter to any employee.
 */
export function list_reminders(
  actor: SchedulingActor,
  options: { employeeId?: number; limit?: number } = {}
): Array<{
  id: number;
  meeting_id: number;
  user_id: number;
  user_name: string;
  remind_at: string;
  status: string;
  sent_at: string | null;
  meeting_title: string;
  meeting_date: string;
  start_time: string;
  lead_name: string | null;
  lead_company: string | null;
}> {
  const params: any[] = [];

  // Admins see every reminder unless they narrow it to one employee; employees
  // are always pinned to their own account.
  let scope = '';
  if (actor.role !== 'admin' || !options.employeeId) {
    if (actor.role !== 'admin') {
      scope = 'WHERE r.user_id = ?';
      params.push(actor.id);
    }
  } else {
    scope = 'WHERE r.user_id = ?';
    params.push(Number(options.employeeId));
  }

  let sql =
    `SELECT r.id, r.meeting_id, r.user_id, u.name AS user_name,
            r.remind_at, r.status, r.sent_at,
            m.title AS meeting_title, m.meeting_date, m.start_time,
            l.name AS lead_name, l.company AS lead_company
     FROM meeting_reminders r
     JOIN meetings m ON m.id = r.meeting_id
     JOIN users u   ON u.id = r.user_id
     LEFT JOIN leads l ON l.id = m.lead_id
     ${scope}
     ORDER BY r.remind_at ASC`;

  if (options.limit) {
    sql += ' LIMIT ?';
    params.push(options.limit);
  }

  return queryAll(sql, params);
}

/** Convenience for the UI: the employee ids currently assigned to a meeting. */
export function meeting_assignees(meetingId: number): number[] {
  return getMeetingEmployeeIds(meetingId);
}
