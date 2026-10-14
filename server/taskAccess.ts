import { queryAll, queryOne } from './db.js';

/**
 * ==========================================
 * TASK VISIBILITY + LISTING (single source of truth)
 * ==========================================
 * Every surface that reads tasks — the REST API, the CRM chatbot, the standup
 * briefing and the global search — resolves its rows through this module, so
 * the chatbot can never be more permissive than the API (or vice versa).
 *
 * Visibility rules:
 *  - Admin           : every task.
 *  - Employee        : tasks assigned to them, PLUS every task on a lead they
 *                      own or co-own (a deal owner must see the follow-ups on
 *                      their own deal even when the admin assigned them to
 *                      someone else).
 *  - Any other user  : only tasks assigned to them (client portal accounts,
 *                      which must never see the staff task board).
 */

/** Minimal authenticated principal every task action receives. */
export interface TaskActor {
  id: number;
  role: string;
}

/** A task row joined with its lead and assignee names. */
export interface TaskRow {
  id: number;
  lead_id: number | null;
  contact_id: number | null;
  title: string;
  due_date: string;
  status: string;
  priority: string;
  assigned_to: number | null;
  created_at: string;
  completed_at: string | null;
  lead_name?: string | null;
  lead_company?: string | null;
  assigned_to_name?: string | null;
}

/** Statuses a task may hold. `pending` is the historical default. */
export const TASK_STATUSES = ['pending', 'in_progress', 'completed'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_SELECT = `
  SELECT t.*, l.name as lead_name, l.company as lead_company, u.name as assigned_to_name
  FROM tasks t
  LEFT JOIN leads l ON t.lead_id = l.id
  LEFT JOIN users u ON t.assigned_to = u.id
`;

/**
 * SQL counterpart of the visibility rule, for queries that return many tasks.
 * Returns a no-op clause for admins.
 *
 * The clause is prefixed with ` AND ` so callers append it to a query that
 * already has a WHERE clause — and it references `leadAlias`, so the caller's
 * query must join `leads` (TASK_SELECT does).
 *
 * @param taskAlias alias of the tasks table inside the caller's query.
 * @param leadAlias alias of the leads table inside the caller's query.
 */
export function taskAccessFilter(
  actor: TaskActor,
  taskAlias = 't',
  leadAlias = 'l'
): { clause: string; params: any[] } {
  if (actor.role === 'admin') return { clause: '', params: [] as any[] };
  return {
    clause:
      ` AND (${taskAlias}.assigned_to = ?` +
      ` OR ${leadAlias}.assigned_to = ?` +
      ` OR EXISTS (SELECT 1 FROM lead_co_assignments c WHERE c.lead_id = ${leadAlias}.id AND c.user_id = ?))`,
    params: [actor.id, actor.id, actor.id] as any[],
  };
}

/**
 * Mutation-level check for PATCH/DELETE. Mirrors the read scope: admin always;
 * employees only tasks assigned to them or on leads they own/co-own.
 * Returns false for missing tasks.
 */
export function userCanAccessTask(
  actor: TaskActor,
  task: { assigned_to?: number | null; lead_id?: number | null }
): boolean {
  if (actor.role === 'admin') return true;
  if (task.assigned_to === actor.id) return true;
  if (task.lead_id) {
    const lead = queryOne<{ assigned_to: number | null }>(
      'SELECT assigned_to FROM leads WHERE id = ?',
      [task.lead_id]
    );
    if (lead && lead.assigned_to === actor.id) return true;
    return !!queryOne('SELECT id FROM lead_co_assignments WHERE lead_id = ? AND user_id = ?', [
      task.lead_id,
      actor.id,
    ]);
  }
  return false;
}

/** Filters accepted by the tasks list endpoint (and the chatbot's task view). */
export interface TaskListFilters {
  /** Only tasks on this deal. */
  lead_id?: number | null;
  /** 'all' | 'pending' | 'in_progress' | 'completed' */
  status?: string | null;
  /** 'all' | 'unassigned' | numeric user id */
  assigned_to?: string | number | null;
  /** 'all' | 'high' | 'medium' | 'low' */
  priority?: string | null;
  /** 'all' | 'overdue' | 'today' | 'today_or_overdue' | 'week' | YYYY-MM-DD */
  due?: string | null;
  /** When true, completed tasks are excluded ("still to do" views). */
  open_only?: boolean;
  limit?: number;
}

/**
 * Builds the filtered SELECT for the tasks board. Every filter is applied
 * INSIDE the access scope, so changing a filter can never widen visibility.
 */
export function buildTaskListQuery(
  actor: TaskActor,
  filters: TaskListFilters = {}
): { sql: string; params: any[] } {
  const { lead_id, status, assigned_to, priority, due } = filters;

  let sql = TASK_SELECT + ' WHERE 1=1';
  const access = taskAccessFilter(actor, 't', 'l');
  sql += access.clause;
  const params: any[] = [...access.params];

  if (lead_id) {
    sql += ' AND t.lead_id = ?';
    params.push(Number(lead_id));
  }

  if (status && status !== 'all') {
    sql += ' AND t.status = ?';
    params.push(status);
  }

  // Admin filters (also honored for employees, but always within the access
  // scope above so they can never see another employee's tasks).
  if (assigned_to && assigned_to !== 'all') {
    if (assigned_to === 'unassigned') {
      sql += ' AND (t.assigned_to IS NULL OR t.assigned_to = 0)';
    } else {
      sql += ' AND t.assigned_to = ?';
      params.push(Number(assigned_to));
    }
  }

  if (priority && priority !== 'all') {
    sql += ' AND t.priority = ?';
    params.push(priority);
  }

  if (filters.open_only) {
    sql += " AND t.status != 'completed'";
  }

  if (due && due !== 'all') {
    if (due === 'overdue') {
      // Any task that is still open and already past its due date.
      sql += " AND t.status != 'completed' AND t.due_date < date('now')";
    } else if (due === 'today') {
      sql += " AND t.due_date = date('now')";
    } else if (due === 'today_or_overdue') {
      // "What do I have today?" — today's work plus anything that slipped.
      sql += " AND t.status != 'completed' AND t.due_date <= date('now')";
    } else if (due === 'week') {
      sql += " AND t.due_date BETWEEN date('now') AND date('now', '+7 days')";
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(String(due))) {
      sql += ' AND t.due_date = ?';
      params.push(String(due));
    }
  }

  // Open work first (by due date), completed work last — so the "All" view
  // never buries what still needs doing under a wall of finished tasks.
  sql += " ORDER BY CASE WHEN t.status = 'completed' THEN 1 ELSE 0 END ASC, t.due_date ASC, t.id DESC";
  if (filters.limit) {
    sql += ' LIMIT ?';
    params.push(Number(filters.limit));
  }

  return { sql, params };
}

export interface TaskCounts {
  pending: number;
  inProgress: number;
  completed: number;
  overdue: number;
}

/**
 * Summary counts computed over the SAME access scope but ignoring the list
 * filters, so dashboard cards stay stable and never "lose" data when the user
 * changes filters.
 */
export function taskCountsForActor(actor: TaskActor): TaskCounts {
  const scope = taskAccessFilter(actor, 't', 'l');
  const count = (whereSql: string) =>
    Number(
      queryOne<{ c: number }>(
        `SELECT COUNT(*) as c FROM tasks t LEFT JOIN leads l ON t.lead_id = l.id WHERE ${whereSql}${scope.clause}`,
        scope.params
      )?.c || 0
    );

  return {
    pending: count("t.status = 'pending'"),
    inProgress: count("t.status = 'in_progress'"),
    completed: count("t.status = 'completed'"),
    overdue: count("t.status != 'completed' AND t.due_date < date('now')"),
  };
}

/**
 * One call for "the task board": filtered rows plus scope-wide counts.
 * Used by GET /api/tasks and by the chatbot so both always agree.
 */
export function listTasksForActor(
  actor: TaskActor,
  filters: TaskListFilters = {}
): { tasks: TaskRow[]; counts: TaskCounts } {
  const { sql, params } = buildTaskListQuery(actor, filters);
  return {
    tasks: queryAll<TaskRow>(sql, params),
    counts: taskCountsForActor(actor),
  };
}
