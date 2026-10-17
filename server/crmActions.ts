import { queryAll, queryOne, runQuery } from './db.js';
import { SchedulingActor, SchedulingError } from './scheduling/types.js';
import { canAccessLead, isAdmin, requireActor } from './scheduling/access.js';
import { TASK_STATUSES, userCanAccessTask } from './taskAccess.js';
import { deleteTaskInSupabase, mirrorTaskToSupabase } from './tasksSync.js';
import {
  deleteSupabaseAssignmentRule,
  mirrorLeadAssignmentToSupabase,
  saveSupabaseAssignmentRule,
  supabasePersistenceEnabled,
  syncAssignmentRulesToSupabase,
} from './supabaseStaffSync.js';
import {
  adminUserIds,
  flushNotificationMirrors,
  leadAudience,
  notifyUsers,
  recentKey,
  taskKeyFragment,
} from './notifications.js';
import { triggerEmailWorkflows } from './emailEngine.js';
import { runAutomationsForEvent } from './automationEngine.js';
import { generateWonHandoffDossier } from './aiEngine.js';

/**
 * ==========================================
 * CRM WRITE ACTIONS (role-scoped, chatbot-safe)
 * ==========================================
 * The CRM chatbot can now CREATE and UPDATE records, not just read them. Like
 * the scheduling service (server/scheduling/writeActions.ts) every action here
 * takes the authenticated actor, re-checks the SAME permission rule the REST
 * route uses, writes the local row, mirrors it to Supabase and emits the same
 * notifications/activity-log entries. The route handlers keep their own copies
 * of the guard rails; this module is the single place the chatbot goes through,
 * so it can never be more permissive than the API.
 *
 * Nothing in here trusts the caller: a refused action throws SchedulingError,
 * which the chatbot surfaces verbatim instead of pretending it succeeded.
 */

/** Live staff member (admin or employee), or null when the id is not one. */
function staffMember(id: number) {
  if (!Number.isInteger(id) || id <= 0) return null;
  return queryOne<{ id: number; name: string; email: string; role: string }>(
    `SELECT id, name, email, role FROM users WHERE id = ? AND role IN ('admin','employee')`,
    [id]
  );
}

const VALID_LEAD_STATUSES = [
  'New',
  'Contacted',
  'Demo Scheduled',
  'Negotiation',
  'Closed Won',
  'Closed Lost',
];
const VALID_PRIORITIES = ['High', 'Medium', 'Low'];

function addDaysIso(days: number): string {
  return new Date(Date.now() + days * 86400000).toISOString().split('T')[0];
}

/** Inserts a lead-timeline entry (the same table the UI's notes feed reads). */
function logLeadActivity(leadId: number, authorId: number, note: string): void {
  runQuery(
    `INSERT INTO activity_log (lead_id, author_id, note, created_at)
     VALUES (?, ?, ?, datetime('now'))`,
    [leadId, authorId, note]
  );
}

function taskWithJoins(id: number) {
  return queryOne<any>(
    `SELECT t.*, l.name as lead_name, l.company as lead_company, u.name as assigned_to_name
     FROM tasks t
     LEFT JOIN leads l ON t.lead_id = l.id
     LEFT JOIN users u ON t.assigned_to = u.id
     WHERE t.id = ?`,
    [id]
  );
}

/** Best-effort mirror of a just-written task; a failure must not lose the write. */
async function persistTaskQuietly(taskId: number): Promise<void> {
  if (!supabasePersistenceEnabled()) return;
  try {
    await mirrorTaskToSupabase(taskId);
  } catch (err: any) {
    console.error('[Chatbot] task mirror failed:', err?.message || err);
  }
}

// ===========================================================================
// TASKS
// ===========================================================================

export interface CreateTaskInput {
  title: string;
  due_date?: string | null;
  priority?: string | null;
  assigned_to?: number | null;
  lead_id?: number | null;
}

/**
 * ACTION: create_task
 *
 * Mirrors POST /api/tasks: a lead link needs lead access, employees may only
 * create work for themselves, the row is de-duplicated against a double submit,
 * the Supabase copy is written before we answer and the assignee is told.
 */
export async function create_task(
  actor: SchedulingActor,
  input: CreateTaskInput
): Promise<{ task: any; assignedToAnother: boolean }> {
  requireActor(actor);
  const title = (input.title ?? '').trim();
  if (!title) throw new SchedulingError('A task needs a title.', 400);

  const parsedLeadId = input.lead_id ? Number(input.lead_id) : null;

  let leadRow: any = null;
  if (parsedLeadId) {
    leadRow = queryOne(
      'SELECT id, assigned_to, contact_id FROM leads WHERE id = ? AND deleted_at IS NULL',
      [parsedLeadId]
    );
    if (!leadRow) throw new SchedulingError('That client was not found.', 404);
    if (!canAccessLead(actor, leadRow.id, leadRow.assigned_to)) {
      throw new SchedulingError('You do not have access to that client.', 403);
    }
  }

  // Employees may only create tasks assigned to themselves; admins may assign.
  let assignedUserId: number;
  if (isAdmin(actor)) {
    assignedUserId = input.assigned_to ? Number(input.assigned_to) : actor.id;
  } else {
    if (input.assigned_to && Number(input.assigned_to) !== actor.id) {
      throw new SchedulingError('Employees can only create tasks assigned to themselves.', 403);
    }
    assignedUserId = actor.id;
  }

  const assignee = staffMember(assignedUserId);
  if (!assignee) throw new SchedulingError('The assignee must be an active admin or employee.', 400);

  const dueDate = input.due_date && /^\d{4}-\d{2}-\d{2}$/.test(input.due_date)
    ? input.due_date
    : addDaysIso(1);
  const priority = VALID_PRIORITIES.map((p) => p.toLowerCase()).includes(
    (input.priority ?? '').toLowerCase()
  )
    ? (input.priority as string).toLowerCase()
    : 'medium';

  // Identical (lead, title, assignee) pending task from the last 10s = a
  // double submit, not a second piece of work.
  const duplicate = queryOne<any>(
    `SELECT t.*, l.name as lead_name, u.name as assigned_to_name
     FROM tasks t
     LEFT JOIN leads l ON t.lead_id = l.id
     LEFT JOIN users u ON t.assigned_to = u.id
     WHERE t.title = ? AND t.assigned_to = ? AND t.status = 'pending'
       AND t.lead_id IS ?
       AND t.created_at >= datetime('now', '-10 seconds')
     ORDER BY t.id DESC LIMIT 1`,
    [title, assignedUserId, parsedLeadId]
  );
  if (duplicate) return { task: duplicate, assignedToAnother: false };

  const insertRes = runQuery(
    `INSERT INTO tasks (lead_id, contact_id, title, due_date, status, priority, assigned_to)
     VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
    [parsedLeadId, leadRow?.contact_id ?? null, title, dueDate, priority, assignedUserId]
  );
  const taskId = Number(insertRes.lastInsertRowid);
  const task = taskWithJoins(taskId);

  if (parsedLeadId) {
    logLeadActivity(
      parsedLeadId,
      actor.id,
      `Created task: "${title}" (Due: ${dueDate}, Priority: ${priority})`
    );
  }

  await persistTaskQuietly(taskId);

  const assignedToAnother = assignedUserId !== actor.id;
  if (assignedToAnother) {
    const leadContext = parsedLeadId && task?.lead_name ? ` for ${task.lead_name}` : '';
    notifyUsers([assignedUserId], {
      type: 'task',
      message: `You were assigned the task "${title}"${leadContext} (due ${dueDate}).`,
      leadId: parsedLeadId,
      taskId,
      dedupeKey: recentKey(`task-assigned:${taskKeyFragment(taskId)}:${assignedUserId}`),
    });
    await flushNotificationMirrors();
  }

  return { task, assignedToAnother };
}

export interface UpdateTaskInput {
  title?: string | null;
  status?: string | null;
  priority?: string | null;
  due_date?: string | null;
  assigned_to?: number | null;
}

/**
 * ACTION: update_task / complete_task / reopen / reassign
 *
 * Mirrors PATCH /api/tasks including the completed_at stamping and the
 * reassignment/reopen/completion notifications.
 */
export async function update_task(
  actor: SchedulingActor,
  taskId: number,
  patch: UpdateTaskInput
): Promise<{ task: any; changes: string[] }> {
  requireActor(actor);
  const task = queryOne<any>('SELECT * FROM tasks WHERE id = ?', [taskId]);
  if (!task) throw new SchedulingError('Task not found.', 404);
  if (!userCanAccessTask(actor, task)) {
    throw new SchedulingError('You do not have access to that task.', 403);
  }

  const nextStatus = patch.status ?? task.status;
  if (!TASK_STATUSES.includes(nextStatus)) throw new SchedulingError('Invalid task status.', 400);

  const nextPriority = patch.priority ?? task.priority;
  if (!['high', 'medium', 'low'].includes(nextPriority)) {
    throw new SchedulingError('Priority must be high, medium or low.', 400);
  }

  let nextAssignedTo = task.assigned_to;
  if (
    patch.assigned_to !== undefined &&
    patch.assigned_to !== null &&
    Number(patch.assigned_to) !== task.assigned_to
  ) {
    if (!isAdmin(actor)) throw new SchedulingError('Only admins can reassign tasks.', 403);
    nextAssignedTo = Number(patch.assigned_to);
    if (!staffMember(nextAssignedTo)) {
      throw new SchedulingError('The assignee must be an active admin or employee.', 400);
    }
  }

  const changes: string[] = [];
  if (nextStatus !== task.status) changes.push(`status -> ${nextStatus}`);
  if (nextPriority !== task.priority) changes.push(`priority -> ${nextPriority}`);
  if (patch.due_date && patch.due_date !== task.due_date) changes.push(`due -> ${patch.due_date}`);
  if (patch.title && patch.title.trim() && patch.title.trim() !== task.title) changes.push('title');
  if (nextAssignedTo !== task.assigned_to) changes.push('assignee');

  const wasCompleted = task.status === 'completed';
  let nextCompletedAt = task.completed_at || null;
  if (nextStatus === 'completed' && !wasCompleted) nextCompletedAt = new Date().toISOString();
  else if (nextStatus !== 'completed' && wasCompleted) nextCompletedAt = null;

  runQuery(
    `UPDATE tasks
     SET status = ?, due_date = ?, title = ?, priority = ?, assigned_to = ?, completed_at = ?
     WHERE id = ?`,
    [
      nextStatus,
      patch.due_date || task.due_date,
      patch.title && patch.title.trim() ? patch.title.trim() : task.title,
      nextPriority,
      nextAssignedTo,
      nextCompletedAt,
      taskId,
    ]
  );

  const updated = taskWithJoins(taskId);

  if (task.lead_id && patch.status && patch.status !== task.status) {
    logLeadActivity(task.lead_id, actor.id, `Marked task "${task.title}" as ${patch.status}.`);
  }

  await persistTaskQuietly(taskId);

  const taskTitle = String(task.title || 'a task');
  const leadContext = task.lead_id && updated?.lead_name ? ` for ${updated.lead_name}` : '';

  if (nextAssignedTo !== task.assigned_to) {
    notifyUsers([nextAssignedTo], {
      type: 'task',
      message: `You now own the task "${taskTitle}"${leadContext}.`,
      leadId: task.lead_id,
      taskId,
      dedupeKey: recentKey(`task-assigned:${taskKeyFragment(taskId)}:${nextAssignedTo}`),
    });
  }
  if (wasCompleted && nextStatus !== 'completed') {
    notifyUsers([nextAssignedTo], {
      type: 'task',
      message: `The task "${taskTitle}"${leadContext} was reopened and is pending again.`,
      leadId: task.lead_id,
      taskId,
    });
  }
  if (nextStatus === 'completed' && !wasCompleted) {
    const recipients = new Set<number>();
    if (Number(actor.id) !== Number(nextAssignedTo)) recipients.add(Number(nextAssignedTo));
    for (const id of adminUserIds(actor.id)) recipients.add(id);
    if (recipients.size) {
      notifyUsers([...recipients], {
        type: 'task',
        message:
          Number(actor.id) === Number(nextAssignedTo)
            ? `Task completed: "${taskTitle}"${leadContext}.`
            : `Task "${taskTitle}"${leadContext} was marked completed by ${actor.name || 'a team member'}.`,
        leadId: task.lead_id,
        taskId,
        dedupeKey: `task-completed:${taskKeyFragment(taskId)}:${nextCompletedAt ?? ''}`,
      });
    }
  }

  await flushNotificationMirrors();
  return { task: updated, changes };
}

/** ACTION: delete_task — same scope as read/PATCH, plus the Supabase drop. */
export async function delete_task(
  actor: SchedulingActor,
  taskId: number
): Promise<{ task: any }> {
  requireActor(actor);
  const task = queryOne<any>('SELECT * FROM tasks WHERE id = ?', [taskId]);
  if (!task) throw new SchedulingError('Task not found.', 404);
  if (!userCanAccessTask(actor, task)) {
    throw new SchedulingError('You do not have access to that task.', 403);
  }
  runQuery('DELETE FROM tasks WHERE id = ?', [taskId]);
  if (supabasePersistenceEnabled()) {
    try {
      await deleteTaskInSupabase(taskId, task);
    } catch (err: any) {
      console.error('[Chatbot] task delete mirror failed:', err?.message || err);
    }
  }
  const owner = task.assigned_to ? staffMember(Number(task.assigned_to)) : null;
  return { task: { ...task, assigned_to_name: owner?.name ?? null } };
}

// ===========================================================================
// LEADS / CLIENTS
// ===========================================================================

export interface UpdateLeadInput {
  status?: string | null;
  priority?: string | null;
  estimated_value?: number | null;
  probability?: number | null;
  expected_close_date?: string | null;
  region?: string | null;
  message?: string | null;
}

/**
 * ACTION: update_lead
 *
 * Mirrors PATCH /api/leads/:id for the fields that make sense from chat:
 * status, priority, value, probability, close date, region and notes. An
 * employee may only edit a lead they own/co-own; reassignment is a separate,
 * admin-only action. The status transition carries the same email workflow,
 * automation and won-handoff side effects the lead screen runs.
 */
export async function update_lead(
  actor: SchedulingActor,
  leadId: number,
  patch: UpdateLeadInput
): Promise<{ lead: any; changes: string[] }> {
  requireActor(actor);
  const lead = queryOne<any>('SELECT * FROM leads WHERE id = ?', [leadId]);
  if (!lead) throw new SchedulingError('That client was not found.', 404);
  if (!canAccessLead(actor, leadId, lead.assigned_to)) {
    throw new SchedulingError('You can only edit your own clients.', 403);
  }

  const changes: string[] = [];

  let statusChanged = false;
  let newStatus = lead.status;
  if (patch.status && VALID_LEAD_STATUSES.includes(patch.status) && patch.status !== lead.status) {
    newStatus = patch.status;
    statusChanged = true;
    changes.push(`status -> ${newStatus}`);
  }

  let priorityChanged = false;
  let newPriority = lead.priority || 'Medium';
  if (patch.priority && VALID_PRIORITIES.includes(patch.priority) && patch.priority !== lead.priority) {
    newPriority = patch.priority;
    priorityChanged = true;
    changes.push(`priority -> ${newPriority}`);
  }

  let valueChanged = false;
  let newEstimatedValue =
    lead.estimated_value !== undefined && lead.estimated_value !== null
      ? lead.estimated_value
      : 15000;
  if (patch.estimated_value !== undefined && patch.estimated_value !== null && Number(patch.estimated_value) >= 0) {
    const numVal = Math.round(Number(patch.estimated_value));
    if (numVal !== lead.estimated_value) {
      newEstimatedValue = numVal;
      valueChanged = true;
      changes.push(`value -> ${numVal}`);
    }
  }

  const newProbability =
    patch.probability !== undefined && patch.probability !== null
      ? Math.min(100, Math.max(0, Number(patch.probability)))
      : lead.probability || 50;
  if (patch.probability !== undefined && Number(newProbability) !== Number(lead.probability)) {
    changes.push(`probability -> ${newProbability}%`);
  }

  const newCloseDate =
    patch.expected_close_date !== undefined ? patch.expected_close_date : lead.expected_close_date;
  if (patch.expected_close_date !== undefined && patch.expected_close_date !== lead.expected_close_date) {
    changes.push(`close date -> ${patch.expected_close_date || 'cleared'}`);
  }

  const newRegion =
    patch.region !== undefined && patch.region !== null && patch.region.trim()
      ? patch.region.trim()
      : lead.region;
  if (patch.region !== undefined && newRegion !== lead.region) changes.push(`region -> ${newRegion}`);

  const newMessage = patch.message !== undefined ? patch.message : lead.message;

  if (changes.length === 0) {
    throw new SchedulingError(
      'Nothing to change. Try "set <client> status to Closed Won", "change <client> priority to High" or "set <client> value to 50000".',
      400
    );
  }

  if (supabasePersistenceEnabled()) {
    try {
      const assignee = lead.assigned_to
        ? queryOne<{ email: string }>('SELECT email FROM users WHERE id = ?', [lead.assigned_to])
        : null;
      await mirrorLeadAssignmentToSupabase(leadId, assignee?.email || null, {
        status: newStatus,
        priority: newPriority,
        estimated_value: Number(newEstimatedValue),
        probability: Number(newProbability),
        expected_close_date: newCloseDate || null,
        region: newRegion,
        message: newMessage ?? null,
      });
    } catch (error: any) {
      console.error('[Chatbot] lead mirror failed:', error?.message || error);
      throw new SchedulingError('Unable to save the client changes to the database.', 503);
    }
  }

  runQuery(
    `UPDATE leads
     SET status = ?, priority = ?, estimated_value = ?, probability = ?,
         expected_close_date = ?, region = ?, message = ?, updated_at = datetime('now')
     WHERE id = ?`,
    [
      newStatus,
      newPriority,
      newEstimatedValue,
      newProbability,
      newCloseDate,
      newRegion,
      newMessage,
      leadId,
    ]
  );

  if (priorityChanged) {
    logLeadActivity(leadId, actor.id, `Priority updated to ${newPriority} by ${actor.name}.`);
  }
  if (valueChanged) {
    logLeadActivity(leadId, actor.id, `Estimated deal value adjusted to $${Number(newEstimatedValue).toLocaleString()} by ${actor.name}.`);
  }

  if (statusChanged) {
    logLeadActivity(
      leadId,
      actor.id,
      `Status updated from "${lead.status}" to "${newStatus}" by ${actor.name}.`
    );

    notifyUsers(leadAudience(leadId, actor.id), {
      type: 'client',
      message: `${lead.name}${lead.company ? ` (${lead.company})` : ''}: status changed from ${lead.status} to ${newStatus} by ${actor.name}.`,
      leadId,
      dedupeKey: recentKey(`client-status:${leadId}:${lead.status}->${newStatus}:${actor.id}`),
    });

    const statusSlugMap: Record<string, string> = {
      Contacted: 'status_contacted',
      'Demo Scheduled': 'status_demo_scheduled',
      Negotiation: 'status_negotiation',
      'Closed Won': 'status_closed_won',
      'Closed Lost': 'status_closed_lost',
    };
    const triggerKey = statusSlugMap[newStatus];
    if (triggerKey) {
      await triggerEmailWorkflows(triggerKey, {
        id: leadId,
        name: lead.name,
        email: lead.email,
        company: lead.company,
        region: newRegion,
        assigned_to: lead.assigned_to,
      });
      await runAutomationsForEvent(triggerKey, {
        leadId,
        name: lead.name,
        email: lead.email,
        company: lead.company,
        region: newRegion,
        assignedTo: lead.assigned_to,
        estimatedValue: newEstimatedValue,
        status: newStatus,
        authorId: actor.id,
      });
    }

    if (newStatus === 'Closed Won') {
      try {
        const existingNotes = queryAll(
          `SELECT a.*, COALESCE(a.author_name, u.name, 'System') as author_name
           FROM activity_log a LEFT JOIN users u ON a.author_id = u.id WHERE a.lead_id = ?`,
          [leadId]
        );
        const handoff = await generateWonHandoffDossier(
          { ...lead, estimated_value: newEstimatedValue },
          existingNotes,
          actor.name || 'a team member'
        );
        runQuery(`UPDATE leads SET handoff_packet = ? WHERE id = ?`, [JSON.stringify(handoff), leadId]);
        logLeadActivity(
          leadId,
          actor.id,
          `🎉 Deal Won! AI Customer Success Handoff Packet generated with full onboarding context.`
        );
      } catch (err) {
        console.error('[Chatbot] won handoff dossier failed:', err);
      }
    }
  }

  const updatedLead = queryOne<any>(
    `SELECT l.*, u.name as assigned_to_name, u.email as assigned_to_email
     FROM leads l
     LEFT JOIN users u ON l.assigned_to = u.id
     WHERE l.id = ?`,
    [leadId]
  );

  await flushNotificationMirrors();
  return { lead: updatedLead, changes };
}

/** ACTION: add_lead_note — mirrors POST /api/leads/:id/notes. */
export async function add_lead_note(
  actor: SchedulingActor,
  leadId: number,
  note: string
): Promise<{ lead: any; note: any }> {
  requireActor(actor);
  const text = (note ?? '').trim();
  if (!text) throw new SchedulingError('The note cannot be empty.', 400);

  const lead = queryOne<any>('SELECT * FROM leads WHERE id = ? AND deleted_at IS NULL', [leadId]);
  if (!lead) throw new SchedulingError('That client was not found.', 404);
  if (!canAccessLead(actor, leadId, lead.assigned_to)) {
    throw new SchedulingError('You cannot comment on this client.', 403);
  }

  const insertRes = runQuery(
    `INSERT INTO activity_log (lead_id, author_id, note, created_at)
     VALUES (?, ?, ?, datetime('now'))`,
    [leadId, actor.id, text]
  );
  runQuery(`UPDATE leads SET updated_at = datetime('now') WHERE id = ?`, [leadId]);

  const createdNote = queryOne<any>(
    `SELECT a.*, COALESCE(a.author_name, u.name, 'System') as author_name,
            COALESCE(a.author_role, u.role, 'system') as author_role
     FROM activity_log a
     LEFT JOIN users u ON a.author_id = u.id
     WHERE a.id = ?`,
    [insertRes.lastInsertRowid]
  );

  return { lead, note: createdNote };
}

/**
 * ACTION: assign_lead (admin only)
 *
 * Mirrors the lead screen's reassignment: replaces website-type co-ownership,
 * mirrors to Supabase, notifies the new owner + admins and writes the timeline.
 */
export async function assign_lead(
  actor: SchedulingActor,
  leadId: number,
  targetUserId: number | null
): Promise<{ lead: any; assigneeName: string | null; unchanged: boolean }> {
  requireActor(actor);
  if (!isAdmin(actor)) throw new SchedulingError('Only an admin can reassign a client.', 403);

  const lead = queryOne<any>('SELECT * FROM leads WHERE id = ? AND deleted_at IS NULL', [leadId]);
  if (!lead) throw new SchedulingError('That client was not found.', 404);

  const target = targetUserId === null ? null : Number(targetUserId);
  if (target !== null && !staffMember(target)) {
    throw new SchedulingError('The new owner must be an active admin or employee.', 400);
  }
  if (target === lead.assigned_to) {
    return { lead, assigneeName: null, unchanged: true };
  }

  if (supabasePersistenceEnabled()) {
    const assignee =
      target === null ? null : queryOne<{ email: string }>('SELECT email FROM users WHERE id = ?', [target]);
    if (target !== null && !assignee) {
      throw new SchedulingError('The new owner must be active staff.', 400);
    }
    try {
      await mirrorLeadAssignmentToSupabase(leadId, assignee?.email || null, {
        clearCoAssignments: true,
      });
    } catch (error: any) {
      console.error('[Chatbot] lead reassign mirror failed:', error?.message || error);
      throw new SchedulingError('Unable to reassign the client in the database.', 503);
    }
  }

  const clearedCo = runQuery('DELETE FROM lead_co_assignments WHERE lead_id = ?', [leadId]).changes;
  runQuery(`UPDATE leads SET assigned_to = ?, updated_at = datetime('now') WHERE id = ?`, [
    target,
    leadId,
  ]);

  let assigneeName: string | null = null;
  if (target !== null) {
    const newRep = queryOne<{ name: string }>('SELECT name FROM users WHERE id = ?', [target]);
    assigneeName = newRep?.name ?? null;
    const notifMsg = `New lead assigned: ${lead.name} from ${lead.company || 'N/A'}`;
    const audience = new Set<number>([target]);
    for (const adminId of adminUserIds(actor.id)) audience.add(adminId);
    notifyUsers([...audience], {
      type: 'assignment',
      message:
        Number(target) === Number(actor.id)
          ? notifMsg
          : `${notifMsg} (assigned by ${actor.name || 'a team member'}).`,
      leadId,
      dedupeKey: recentKey(`lead-reassigned:${leadId}:${target}`),
    });
    logLeadActivity(
      leadId,
      actor.id,
      `Lead reassigned to ${assigneeName || 'User #' + target} by ${actor.name}.` +
        (clearedCo > 0 ? ` ${clearedCo} co-assignment${clearedCo > 1 ? 's' : ''} cleared.` : '')
    );
  } else {
    logLeadActivity(leadId, actor.id, `Lead unassigned by ${actor.name}.`);
  }

  await flushNotificationMirrors();

  const updated = queryOne<any>(
    `SELECT l.*, u.name as assigned_to_name FROM leads l
     LEFT JOIN users u ON l.assigned_to = u.id WHERE l.id = ?`,
    [leadId]
  );
  return { lead: updated, assigneeName, unchanged: false };
}

// ===========================================================================
// ROUTING RULES (assignment_rules — admin only, Supabase-backed)
// ===========================================================================

export interface CreateRuleInput {
  field_name: string;
  field_value: string;
  assign_to_user_id: number;
  priority?: number | null;
  is_active?: boolean | null;
}

/** ACTION: create_assignment_rule — mirrors POST /api/assignment-rules. */
export async function create_assignment_rule(
  actor: SchedulingActor,
  input: CreateRuleInput
): Promise<{ rule: any }> {
  requireActor(actor);
  if (!isAdmin(actor)) throw new SchedulingError('Only an admin can add routing rules.', 403);

  const fieldName = (input.field_name ?? '').trim();
  const fieldValue = (input.field_value ?? '').trim();
  if (!fieldName || !fieldValue || !input.assign_to_user_id) {
    throw new SchedulingError('A routing rule needs a field, a value and an assignee.', 400);
  }
  if (!staffMember(Number(input.assign_to_user_id))) {
    throw new SchedulingError('The assignee must be an active admin or employee.', 400);
  }
  if (!supabasePersistenceEnabled()) {
    throw new SchedulingError('Routing rules require the Supabase connection, which is not configured.', 503);
  }

  let rulePriority = Number(input.priority);
  if (Number.isNaN(rulePriority)) {
    const maxP = queryOne<{ max_p: number }>('SELECT MAX(priority) as max_p FROM assignment_rules');
    rulePriority = (Number(maxP?.max_p) || 0) + 1;
  }

  const remoteId = await saveSupabaseAssignmentRule({
    field_name: fieldName,
    field_value: fieldValue,
    assign_to_user_id: Number(input.assign_to_user_id),
    priority: rulePriority,
    is_active: input.is_active !== undefined && input.is_active !== null ? Boolean(input.is_active) : true,
  });

  const insertRes = runQuery(
    `INSERT INTO assignment_rules (field_name, field_value, assign_to_user_id, priority, is_active)
     VALUES (?, ?, ?, ?, ?)`,
    [
      fieldName,
      fieldValue,
      Number(input.assign_to_user_id),
      rulePriority,
      input.is_active !== undefined && input.is_active !== null ? (input.is_active ? 1 : 0) : 1,
    ]
  );
  runQuery(
    `INSERT INTO supabase_sync_ids (entity, local_id, remote_id)
     VALUES ('assignment_rule', ?, ?)
     ON CONFLICT(entity, local_id) DO UPDATE SET remote_id = excluded.remote_id`,
    [insertRes.lastInsertRowid, remoteId]
  );

  const rule = queryOne(
    `SELECT r.*, u.name as assign_to_name FROM assignment_rules r
     LEFT JOIN users u ON r.assign_to_user_id = u.id WHERE r.id = ?`,
    [insertRes.lastInsertRowid]
  );
  return { rule };
}

/** ACTION: set_assignment_rule_active — enable/disable a routing rule. */
export async function set_assignment_rule_active(
  actor: SchedulingActor,
  ruleId: number,
  isActive: boolean
): Promise<{ rule: any }> {
  requireActor(actor);
  if (!isAdmin(actor)) throw new SchedulingError('Only an admin can change routing rules.', 403);

  const rule = queryOne<any>('SELECT * FROM assignment_rules WHERE id = ?', [ruleId]);
  if (!rule) throw new SchedulingError('Routing rule not found.', 404);
  if (!supabasePersistenceEnabled()) {
    throw new SchedulingError('Routing rules require the Supabase connection, which is not configured.', 503);
  }

  await saveSupabaseAssignmentRule({
    localId: ruleId,
    field_name: rule.field_name,
    field_value: rule.field_value,
    assign_to_user_id: rule.assign_to_user_id,
    priority: rule.priority,
    is_active: isActive,
  });

  runQuery('UPDATE assignment_rules SET is_active = ? WHERE id = ?', [isActive ? 1 : 0, ruleId]);
  const updated = queryOne(
    `SELECT r.*, u.name as assign_to_name FROM assignment_rules r
     LEFT JOIN users u ON r.assign_to_user_id = u.id WHERE r.id = ?`,
    [ruleId]
  );
  return { rule: updated };
}

/** ACTION: delete_assignment_rule. */
export async function delete_assignment_rule(
  actor: SchedulingActor,
  ruleId: number
): Promise<{ rule: any }> {
  requireActor(actor);
  if (!isAdmin(actor)) throw new SchedulingError('Only an admin can delete routing rules.', 403);

  const rule = queryOne<any>(
    `SELECT r.*, u.name as assign_to_name FROM assignment_rules r
     LEFT JOIN users u ON r.assign_to_user_id = u.id WHERE r.id = ?`,
    [ruleId]
  );
  if (!rule) throw new SchedulingError('Routing rule not found.', 404);
  if (!supabasePersistenceEnabled()) {
    throw new SchedulingError('Routing rules require the Supabase connection, which is not configured.', 503);
  }

  await deleteSupabaseAssignmentRule(ruleId);
  runQuery('DELETE FROM assignment_rules WHERE id = ?', [ruleId]);
  runQuery(`DELETE FROM supabase_sync_ids WHERE entity = 'assignment_rule' AND local_id = ?`, [ruleId]);
  return { rule };
}

/** Async READ: the live routing rules (pulled from Supabase first). */
export async function list_assignment_rules(actor: SchedulingActor): Promise<any[]> {
  requireActor(actor);
  if (!isAdmin(actor)) throw new SchedulingError('Only an admin can view routing rules.', 403);
  if (!supabasePersistenceEnabled()) {
    throw new SchedulingError('Routing rules require the Supabase connection, which is not configured.', 503);
  }
  await syncAssignmentRulesToSupabase();
  return queryAll(
    `SELECT r.*, u.name as assign_to_name, u.email as assign_to_email
     FROM assignment_rules r
     LEFT JOIN users u ON r.assign_to_user_id = u.id
     ORDER BY r.priority ASC`
  );
}

// ===========================================================================
// AUTOMATION RULES (local table, toggle only — mirrors AUTOMATIONS API)
// ===========================================================================

/** ACTION: set_automation_rule_active — turn an automation workflow on/off. */
export function set_automation_rule_active(
  actor: SchedulingActor,
  ruleId: number,
  isActive: boolean
): { rule: any } {
  requireActor(actor);
  if (!isAdmin(actor)) throw new SchedulingError('Only an admin can change automations.', 403);

  const rule = queryOne<any>('SELECT * FROM automation_rules WHERE id = ?', [ruleId]);
  if (!rule) throw new SchedulingError('Automation not found.', 404);

  runQuery('UPDATE automation_rules SET is_active = ? WHERE id = ?', [isActive ? 1 : 0, ruleId]);
  const updated = queryOne<any>('SELECT * FROM automation_rules WHERE id = ?', [ruleId]);
  return { rule: updated };
}
