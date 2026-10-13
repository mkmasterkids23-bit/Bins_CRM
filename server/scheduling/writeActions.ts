import { queryOne, runQuery } from '../db.js';
import {
  CreateMeetingInput,
  MeetingRow,
  MeetingView,
  SchedulingActor,
  SchedulingError,
  UpdateMeetingInput,
} from './types.js';
import { assertCanCreateMeeting, assertCanModifyMeeting, isAdmin } from './access.js';
import {
  attachEmployees,
  clientLabelFor,
  getMeetingEmployeeIds,
  logOnLeadTimeline,
  MEETING_SELECT,
  normalizeEmployeeIds,
  notifyUser,
  syncReminders,
  toMeetingView,
} from './store.js';
import {
  formatStampLabel,
  isValidDate,
  isValidTime,
  normalizeReminderOffsets,
} from './time.js';

/**
 * ==========================================
 * ACTION: create_meeting
 * ==========================================
 * Creates the meeting, links it to the client, links it to every selected
 * employee, generates reminders at every selected offset and notifies attendees.
 */
export function create_meeting(
  actor: SchedulingActor,
  input: CreateMeetingInput
): MeetingView {
  assertCanCreateMeeting(actor);

  if (!input.title || !input.title.trim()) {
    throw new SchedulingError('Meeting title / purpose is required');
  }
  if (!isValidDate(input.meetingDate)) {
    throw new SchedulingError('A valid meeting date (YYYY-MM-DD) is required');
  }
  if (!isValidTime(input.startTime)) {
    throw new SchedulingError('A valid meeting start time (HH:MM) is required');
  }
  if (input.endTime && !isValidTime(input.endTime)) {
    throw new SchedulingError('End time must be a valid time (HH:MM)');
  }
  if (input.endTime && input.endTime <= input.startTime) {
    throw new SchedulingError('End time must be after the start time');
  }

  let leadId: number | null = null;
  if (input.leadId) {
    const lead = queryOne<{ id: number }>('SELECT id FROM leads WHERE id = ?', [input.leadId]);
    if (!lead) throw new SchedulingError('Selected client/lead was not found', 404);
    leadId = lead.id;
  }

  // A schedule may be created with or WITHOUT assigning another employee, but
  // it always belongs to the creator's account: whoever is signed in is always
  // attached as a participant. That guarantees the meeting can never be missing
  // from the creator's own calendar and is always tied to a real user id.
  const employeeIds = normalizeEmployeeIds(input.employeeIds);
  if (!employeeIds.includes(actor.id)) employeeIds.push(actor.id);

  const offsets = normalizeReminderOffsets(
    input.reminderOffsetsMinutes,
    input.reminderOffsetMinutes
  );
  if (offsets.length === 0 || offsets.length > 10) {
    throw new SchedulingError('Select between 1 and 10 reminder times');
  }
  const offset = offsets[0] ?? 60;

  const inserted = runQuery(
    `INSERT INTO meetings (
       lead_id, title, purpose, notes, location,
       meeting_date, start_time, end_time, status,
       reminder_offset_minutes, reminder_offsets_minutes,
       created_by, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'scheduled', ?, ?, ?, datetime('now'), datetime('now'))`,
    [
      leadId,
      input.title.trim(),
      input.purpose?.trim() || null,
      input.notes?.trim() || null,
      input.location?.trim() || null,
      input.meetingDate,
      input.startTime,
      input.endTime || null,
      offset,
      JSON.stringify(offsets),
      actor.id,
    ]
  );

  const meetingId = inserted.lastInsertRowid;

  // Link the meeting to every selected employee and arm their reminders.
  attachEmployees(meetingId, employeeIds);
  syncReminders(meetingId, employeeIds, input.meetingDate, input.startTime, offsets);

  if (leadId) {
    logOnLeadTimeline(
      leadId,
      actor.id,
      `Meeting scheduled: "${input.title.trim()}" on ${formatStampLabel(
        input.meetingDate,
        input.startTime
      )}.`
    );
  }

  const meeting = queryOne<MeetingRow>(MEETING_SELECT + ' WHERE m.id = ?', [meetingId]);
  if (!meeting) throw new SchedulingError('Meeting could not be created', 500);

  const when = formatStampLabel(meeting.meeting_date, meeting.start_time);
  for (const userId of employeeIds) {
    if (userId === actor.id) continue; // the scheduler needs no self notification
    notifyUser(
      userId,
      meeting.lead_id,
      meetingId,
      `You have been assigned "${meeting.title}" with ${clientLabelFor(meeting)} on ${when}.`
    );
  }

  return toMeetingView(meeting);
}

/**
 * ==========================================
 * ACTION: update_meeting (edit / reschedule)
 * ==========================================
 * Handles both editing the details and moving the date/time. When the time
 * changes the reminders are recomputed so they always fire 1 hour before the
 * NEW start time.
 */
export function update_meeting(
  actor: SchedulingActor,
  meetingId: number,
  input: UpdateMeetingInput
): MeetingView {
  const existing = queryOne<MeetingRow>(MEETING_SELECT + ' WHERE m.id = ?', [meetingId]);
  if (!existing) throw new SchedulingError('Meeting not found', 404);
  assertCanModifyMeeting(actor, existing);
  if (existing.status === 'cancelled') {
    throw new SchedulingError('A cancelled meeting cannot be edited', 400);
  }

  const previousEmployeeIds = getMeetingEmployeeIds(meetingId);
  let nextEmployeeIds: number[] | undefined;
  if (input.employeeIds !== undefined) {
    nextEmployeeIds = normalizeEmployeeIds(input.employeeIds);
    // The schedule always stays attached to the account that created it, and a
    // non-admin editor always keeps themselves on it. Passing an empty list
    // therefore means "creator only", never "nobody" - a meeting can never be
    // orphaned away from its owner.
    if (!nextEmployeeIds.includes(existing.created_by)) {
      nextEmployeeIds.push(existing.created_by);
    }
    if (actor.role !== 'admin' && !nextEmployeeIds.includes(actor.id)) {
      nextEmployeeIds.push(actor.id);
    }
    if (nextEmployeeIds.length === 0) {
      throw new SchedulingError('A meeting must keep at least one assigned employee');
    }
  }

  const updates: string[] = [];
  const params: any[] = [];

  const nextDate = input.meetingDate ?? existing.meeting_date;
  const nextStart = input.startTime ?? existing.start_time;
  const nextEnd = input.endTime === undefined ? existing.end_time : input.endTime;

  if (input.meetingDate !== undefined) {
    if (!isValidDate(input.meetingDate)) throw new SchedulingError('Invalid meeting date');
    updates.push('meeting_date = ?');
    params.push(input.meetingDate);
  }
  if (input.startTime !== undefined) {
    if (!isValidTime(input.startTime)) throw new SchedulingError('Invalid meeting start time');
    updates.push('start_time = ?');
    params.push(input.startTime);
  }
  if (input.endTime !== undefined) {
    if (input.endTime && !isValidTime(input.endTime)) throw new SchedulingError('Invalid end time');
    updates.push('end_time = ?');
    params.push(input.endTime || null);
  }
  if (nextEnd && nextEnd <= nextStart) {
    throw new SchedulingError('End time must be after the start time');
  }
  if (input.title !== undefined) {
    if (!input.title || !input.title.trim()) throw new SchedulingError('Meeting title is required');
    updates.push('title = ?');
    params.push(input.title.trim());
  }
  if (input.purpose !== undefined) {
    updates.push('purpose = ?');
    params.push(input.purpose?.trim() || null);
  }
  if (input.notes !== undefined) {
    updates.push('notes = ?');
    params.push(input.notes?.trim() || null);
  }
  if (input.location !== undefined) {
    updates.push('location = ?');
    params.push(input.location?.trim() || null);
  }
  if (input.leadId !== undefined) {
    if (input.leadId) {
      const lead = queryOne<{ id: number }>('SELECT id FROM leads WHERE id = ?', [input.leadId]);
      if (!lead) throw new SchedulingError('Selected client/lead was not found', 404);
    }
    updates.push('lead_id = ?');
    params.push(input.leadId || null);
  }
  if (input.status !== undefined) {
    if (input.status !== 'scheduled' && input.status !== 'completed') {
      throw new SchedulingError('Status must be "scheduled" or "completed"');
    }
    updates.push('status = ?');
    params.push(input.status);
  }

  const offsets =
    input.reminderOffsetsMinutes !== undefined || input.reminderOffsetMinutes !== undefined
      ? normalizeReminderOffsets(input.reminderOffsetsMinutes, input.reminderOffsetMinutes)
      : normalizeReminderOffsets(existing.reminder_offsets_minutes, existing.reminder_offset_minutes);
  if (offsets.length === 0 || offsets.length > 10) {
    throw new SchedulingError('Select between 1 and 10 reminder times');
  }
  const offset = offsets[0] ?? 60;
  updates.push('reminder_offset_minutes = ?');
  params.push(offset);
  updates.push('reminder_offsets_minutes = ?');
  params.push(JSON.stringify(offsets));

  updates.push("updated_at = datetime('now')");
  params.push(meetingId);

  runQuery('UPDATE meetings SET ' + updates.join(', ') + ' WHERE id = ?', params);

  const employeeIds = nextEmployeeIds ?? previousEmployeeIds;
  if (nextEmployeeIds) attachEmployees(meetingId, nextEmployeeIds);

  // Keep reminders aligned with the current attendees and meeting time.
  syncReminders(meetingId, employeeIds, nextDate, nextStart, offsets);

  const previousEmployeeSet = new Set(previousEmployeeIds);
  const nextEmployeeSet = new Set(employeeIds);
  const when = formatStampLabel(nextDate, nextStart);
  for (const userId of employeeIds) {
    if (previousEmployeeSet.has(userId) || userId === actor.id) continue;
    notifyUser(
      userId,
      existing.lead_id,
      meetingId,
      `You were added to "${input.title?.trim() || existing.title}" with ${clientLabelFor(existing)} on ${when}.`
    );
  }
  for (const userId of previousEmployeeIds) {
    if (nextEmployeeSet.has(userId) || userId === actor.id) continue;
    notifyUser(
      userId,
      existing.lead_id,
      meetingId,
      `You were removed from "${existing.title}" on ${when}.`
    );
  }

  const wasRescheduled = nextDate !== existing.meeting_date || nextStart !== existing.start_time;
  if (wasRescheduled) {
    if (existing.lead_id) {
      logOnLeadTimeline(
        existing.lead_id,
        actor.id,
        `Meeting "${existing.title}" rescheduled from ${formatStampLabel(
          existing.meeting_date,
          existing.start_time
        )} to ${when}.`
      );
    }
    for (const userId of employeeIds) {
      if (userId === actor.id || !previousEmployeeSet.has(userId)) continue;
      notifyUser(
        userId,
        existing.lead_id,
        meetingId,
        `Meeting "${existing.title}" has been rescheduled to ${when}.`
      );
    }
  }

  const updated = queryOne<MeetingRow>(MEETING_SELECT + ' WHERE m.id = ?', [meetingId]);
  if (!updated) throw new SchedulingError('Meeting not found', 404);
  return toMeetingView(updated);
}

/**
 * ==========================================
 * ACTION: cancel_meeting
 * ==========================================
 * Cancels the meeting and disarms any reminder that has not fired yet.
 */
export function cancel_meeting(
  actor: SchedulingActor,
  meetingId: number,
  reason?: string | null
): MeetingView {
  const existing = queryOne<MeetingRow>(MEETING_SELECT + ' WHERE m.id = ?', [meetingId]);
  if (!existing) throw new SchedulingError('Meeting not found', 404);
  assertCanModifyMeeting(actor, existing);
  if (existing.status === 'cancelled') {
    throw new SchedulingError('Meeting is already cancelled', 400);
  }

  runQuery(
    `UPDATE meetings
     SET status = 'cancelled',
         cancellation_reason = ?,
         cancelled_by = ?,
         updated_at = datetime('now')
     WHERE id = ?`,
    [reason?.trim() || null, actor.id, meetingId]
  );

  // Pending reminders for a cancelled meeting must never fire.
  runQuery(
    "UPDATE meeting_reminders SET status = 'cancelled' WHERE meeting_id = ? AND status = 'pending'",
    [meetingId]
  );

  const when = formatStampLabel(existing.meeting_date, existing.start_time);
  for (const userId of getMeetingEmployeeIds(meetingId)) {
    if (userId === actor.id) continue;
    notifyUser(
      userId,
      existing.lead_id,
      meetingId,
      `Meeting "${existing.title}" on ${when} was cancelled${
        reason?.trim() ? ': ' + reason.trim() : '.'
      }`
    );
  }

  if (existing.lead_id) {
    logOnLeadTimeline(
      existing.lead_id,
      actor.id,
      `Meeting "${existing.title}" on ${when} was cancelled.${
        reason?.trim() ? ' Reason: ' + reason.trim() : ''
      }`
    );
  }

  const cancelled = queryOne<MeetingRow>(MEETING_SELECT + ' WHERE m.id = ?', [meetingId]);
  if (!cancelled) throw new SchedulingError('Meeting not found', 404);
  return toMeetingView(cancelled);
}

/**
 * ==========================================
 * ACTION: assign_employee (change assigned employees)
 * ==========================================
 * Replaces the meeting's assigned employees. Accepts either a full replacement
 * list or { add: [...], remove: [...] } so the UI can toggle individuals.
 * Reminders are regenerated so newly added employees get one too.
 */
export function assign_employee(
  actor: SchedulingActor,
  meetingId: number,
  payload: { employeeIds?: number[]; add?: number[]; remove?: number[] } = {}
): MeetingView {
  const meeting = queryOne<MeetingRow>(MEETING_SELECT + ' WHERE m.id = ?', [meetingId]);
  if (!meeting) throw new SchedulingError('Meeting not found', 404);
  assertCanModifyMeeting(actor, meeting);
  if (meeting.status === 'cancelled') {
    throw new SchedulingError('A cancelled meeting cannot be reassigned', 400);
  }

  // Changing WHO handles a meeting is admin-only: an employee may edit their own
  // meeting details, but only an admin can move it onto other people's calendars.
  if (!isAdmin(actor)) {
    throw new SchedulingError(
      'Only an admin can change which employees are assigned to a meeting',
      403
    );
  }

  let nextIds: number[];

  if (payload.employeeIds) {
    nextIds = normalizeEmployeeIds(payload.employeeIds);
  } else {
    const current = getMeetingEmployeeIds(meetingId);
    const remove = new Set((payload.remove ?? []).map((n) => Number(n)));
    const add = normalizeEmployeeIds(payload.add);
    nextIds = [...new Set([...current.filter((id) => !remove.has(id)), ...add])];
  }

  // Reassigning never detaches the schedule from the account that created it:
  // it stays visible on the creator's own calendar no matter who else is
  // added or removed.
  if (!nextIds.includes(meeting.created_by)) nextIds.push(meeting.created_by);

  if (nextIds.length === 0) {
    throw new SchedulingError('A meeting must keep at least one assigned employee');
  }

  const previous = getMeetingEmployeeIds(meetingId);
  const previousSet = new Set(previous);

  attachEmployees(meetingId, nextIds);
  syncReminders(
    meetingId,
    nextIds,
    meeting.meeting_date,
    meeting.start_time,
    normalizeReminderOffsets(meeting.reminder_offsets_minutes, meeting.reminder_offset_minutes)
  );

  const when = formatStampLabel(meeting.meeting_date, meeting.start_time);
  const added = nextIds.filter((id) => !previousSet.has(id));
  const removed = previous.filter((id) => !nextIds.includes(id));

  for (const userId of added) {
    if (userId === actor.id) continue;
    notifyUser(
      userId,
      meeting.lead_id,
      meetingId,
      `You were assigned to "${meeting.title}" with ${clientLabelFor(meeting)} on ${when}.`
    );
  }
  for (const userId of removed) {
    if (userId === actor.id) continue;
    const emp = queryOne<{ name: string }>('SELECT name FROM users WHERE id = ?', [userId]);
    notifyUser(
      userId,
      meeting.lead_id,
      meetingId,
      `You were removed from "${meeting.title}" on ${when}.`
    );
    if (emp?.name) {
      // let the removed employee know through their own notification as well
      notifyUser(
        actor.id,
        meeting.lead_id,
        meetingId,
        `${emp.name} was removed from "${meeting.title}" on ${when}.`
      );
    }
  }

  runQuery("UPDATE meetings SET updated_at = datetime('now') WHERE id = ?", [meetingId]);

  const updated = queryOne<MeetingRow>(MEETING_SELECT + ' WHERE m.id = ?', [meetingId]);
  if (!updated) throw new SchedulingError('Meeting not found', 404);
  return toMeetingView(updated);
}
