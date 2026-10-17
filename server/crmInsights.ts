import { queryAll, queryOne } from './db.js';
import { SchedulingActor, SchedulingError } from './scheduling/types.js';
import { canAccessLead, isAdmin, requireActor } from './scheduling/access.js';
import { listTasksForActor } from './taskAccess.js';

/**
 * ==========================================
 * CRM INSIGHTS (read-only, role-scoped)
 * ==========================================
 * Answers business questions for the chatbot and dashboard widgets.
 *
 * Like the scheduling service, every function takes the authenticated actor and
 * scopes the rows it may see. Employees only ever aggregate over their own leads
 * (primary owner or website-type co-owner); admins see the whole book.
 * Nothing in this module writes.
 */

export interface StatusBreakdownRow {
  status: string;
  client_count: number;
  total_value: number;
}

export interface CrmOverview {
  scope: 'company' | 'mine';
  total_clients: number;
  active_clients: number;
  won_clients: number;
  lost_clients: number;
  unassigned_clients: number;
  /** Sum of estimated_value for Closed Won deals - the CRM's revenue figure. */
  revenue: number;
  /** Sum of estimated_value for deals still open. */
  open_pipeline: number;
  /** Probability-weighted value of open deals. */
  weighted_pipeline: number;
  avg_deal_value: number;
  win_rate: number;
  meetings_total: number;
  meetings_upcoming: number;
  open_tasks: number;
}

/**
 * SQL fragment restricting `leads` rows to what the actor may see.
 * Mirrors the CRM's lead ownership rule (primary owner + co-owners).
 */
export function leadScope(actor: SchedulingActor, alias = 'l'): { clause: string; params: any[] } {
  if (isAdmin(actor)) return { clause: '', params: [] };
  return {
    clause:
      ` AND (${alias}.deleted_at IS NULL AND (${alias}.assigned_to = ? OR EXISTS (` +
      `SELECT 1 FROM lead_co_assignments c WHERE c.lead_id = ${alias}.id AND c.user_id = ?)))`,
    params: [actor.id, actor.id],
  };
}

/** Participant-scoped fragment for the meetings table. */
export function meetingScope(actor: SchedulingActor): { clause: string; params: any[] } {
  if (isAdmin(actor)) return { clause: '', params: [] };
  return {
    clause:
      ' AND EXISTS (SELECT 1 FROM meeting_participants mp WHERE mp.meeting_id = m.id AND mp.user_id = ?)',
    params: [actor.id],
  };
}

export function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export function formatMoney(value: unknown): string {
  return `$${num(value).toLocaleString('en-US')}`;
}

/** Headline numbers for the whole company (admin) or for my book (employee). */
export function get_crm_overview(actor: SchedulingActor): CrmOverview {
  requireActor(actor);
  const scope = leadScope(actor);

  const totals = queryOne<any>(
    `SELECT
       COUNT(*) AS total_clients,
       COALESCE(SUM(CASE WHEN status = 'Closed Won' THEN 1 ELSE 0 END), 0) AS won_clients,
       COALESCE(SUM(CASE WHEN status = 'Closed Lost' THEN 1 ELSE 0 END), 0) AS lost_clients,
       COALESCE(SUM(CASE WHEN status NOT IN ('Closed Won','Closed Lost') THEN 1 ELSE 0 END), 0) AS active_clients,
       COALESCE(SUM(CASE WHEN assigned_to IS NULL THEN 1 ELSE 0 END), 0) AS unassigned_clients,
       COALESCE(SUM(CASE WHEN status = 'Closed Won' THEN estimated_value ELSE 0 END), 0) AS revenue,
       COALESCE(SUM(CASE WHEN status NOT IN ('Closed Won','Closed Lost') THEN estimated_value ELSE 0 END), 0) AS open_pipeline,
       COALESCE(SUM(CASE WHEN status NOT IN ('Closed Won','Closed Lost')
                         THEN estimated_value * COALESCE(probability, 0) / 100.0 ELSE 0 END), 0) AS weighted_pipeline,
       COALESCE(AVG(estimated_value), 0) AS avg_deal_value
     FROM leads l
     WHERE 1 = 1 ${scope.clause}`,
    scope.params
  );

  const mScope = meetingScope(actor);
  const meetingCounts = queryOne<any>(
    `SELECT
       COUNT(*) AS meetings_total,
       COALESCE(SUM(CASE WHEN m.meeting_date >= date('now','localtime') AND m.status = 'scheduled'
                         THEN 1 ELSE 0 END), 0) AS meetings_upcoming
     FROM meetings m
     WHERE 1 = 1 ${mScope.clause}`,
    mScope.params
  );

  const taskScope = isAdmin(actor)
    ? { clause: '', params: [] as any[] }
    : { clause: ' AND t.assigned_to = ?', params: [actor.id] };

  const openTasks = queryOne<any>(
    `SELECT COUNT(*) AS c FROM tasks t WHERE t.status = 'pending' ${taskScope.clause}`,
    taskScope.params
  );

  const decided = num(totals?.won_clients) + num(totals?.lost_clients);

  return {
    scope: isAdmin(actor) ? 'company' : 'mine',
    total_clients: num(totals?.total_clients),
    active_clients: num(totals?.active_clients),
    won_clients: num(totals?.won_clients),
    lost_clients: num(totals?.lost_clients),
    unassigned_clients: num(totals?.unassigned_clients),
    revenue: num(totals?.revenue),
    open_pipeline: num(totals?.open_pipeline),
    weighted_pipeline: num(totals?.weighted_pipeline),
    avg_deal_value: num(totals?.avg_deal_value),
    win_rate: decided > 0 ? Math.round((num(totals?.won_clients) / decided) * 100) : 0,
    meetings_total: num(meetingCounts?.meetings_total),
    meetings_upcoming: num(meetingCounts?.meetings_upcoming),
    open_tasks: num(openTasks?.c),
  };
}

/** Client count and value grouped by deal status. */
export function get_status_breakdown(actor: SchedulingActor): StatusBreakdownRow[] {
  requireActor(actor);
  const scope = leadScope(actor);

  return queryAll<StatusBreakdownRow>(
    `SELECT l.status AS status,
            COUNT(*) AS client_count,
            COALESCE(SUM(l.estimated_value), 0) AS total_value
     FROM leads l
     WHERE 1 = 1 ${scope.clause}
     GROUP BY l.status
     ORDER BY client_count DESC`,
    scope.params
  );
}

/** Region split, for "how are we doing in the West region?". */
export function get_region_breakdown(actor: SchedulingActor): Array<{
  region: string;
  client_count: number;
  total_value: number;
  revenue: number;
}> {
  requireActor(actor);
  const scope = leadScope(actor);

  return queryAll(
    `SELECT l.region AS region,
            COUNT(*) AS client_count,
            COALESCE(SUM(l.estimated_value), 0) AS total_value,
            COALESCE(SUM(CASE WHEN l.status = 'Closed Won' THEN l.estimated_value ELSE 0 END), 0) AS revenue
     FROM leads l
     WHERE 1 = 1 ${scope.clause}
     GROUP BY l.region
     ORDER BY client_count DESC`,
    scope.params
  );
}

/** Per-employee performance. Admin only - it would otherwise leak other books. */
export function get_employee_performance(actor: SchedulingActor): Array<{
  id: number;
  name: string;
  email: string;
  role: string;
  client_count: number;
  pipeline_value: number;
  revenue: number;
  won_count: number;
  meetings_total: number;
}> {
  requireActor(actor);
  if (!isAdmin(actor)) {
    throw new SchedulingError('Only an admin can view team-wide performance', 403);
  }

  return queryAll(
    `SELECT u.id, u.name, u.email, u.role,
            COUNT(l.id) AS client_count,
            COALESCE(SUM(l.estimated_value), 0) AS pipeline_value,
            COALESCE(SUM(CASE WHEN l.status = 'Closed Won' THEN l.estimated_value ELSE 0 END), 0) AS revenue,
            COALESCE(SUM(CASE WHEN l.status = 'Closed Won' THEN 1 ELSE 0 END), 0) AS won_count,
            (SELECT COUNT(*) FROM meeting_participants mp
              JOIN meetings m ON m.id = mp.meeting_id
              WHERE mp.user_id = u.id) AS meetings_total
     FROM users u
     LEFT JOIN leads l ON l.assigned_to = u.id AND l.deleted_at IS NULL
     GROUP BY u.id
     ORDER BY revenue DESC, pipeline_value DESC`
  );
}

/** The clients in scope, newest first - powers "list my clients". */
export function list_clients(
  actor: SchedulingActor,
  options: { status?: string; search?: string; limit?: number } = {}
): Array<{
  id: number;
  name: string;
  company: string | null;
  email: string;
  phone: string;
  status: string;
  priority: string;
  region: string;
  estimated_value: number;
  assigned_to_name: string | null;
}> {
  requireActor(actor);
  const scope = leadScope(actor);

  // Only non-empty predicates: an admin scope clause is "", and a blank entry
  // would render "WHERE 1 = 1  ORDER BY", which is invalid SQL.
  const where: string[] = ['1 = 1'];
  if (scope.clause) where.push(scope.clause.trim().replace(/^AND\s+/i, ''));
  const params: any[] = [...scope.params];

  if (options.status && options.status.toLowerCase() !== 'all') {
    where.push('l.status = ?');
    params.push(options.status);
  }

  const term = (options.search ?? '').trim().toLowerCase();
  if (term) {
    where.push("(LOWER(l.name) LIKE ? OR LOWER(COALESCE(l.company, '')) LIKE ?)");
    params.push(`%${term}%`, `%${term}%`);
  }

  params.push(Math.min(options.limit ?? 10, 100));

  return queryAll(
    `SELECT l.id, l.name, l.company, l.email, l.phone, l.status, l.priority,
            l.region, l.estimated_value, u.name AS assigned_to_name
     FROM leads l
     LEFT JOIN users u ON u.id = l.assigned_to
     WHERE ${where.join(' AND ')}
     ORDER BY l.created_at DESC
     LIMIT ?`,
    params
  );
}

/** Finds a client by fuzzy name/company match, scoped to the actor's access. */
export function find_client(actor: SchedulingActor, term: string): any | null {
  requireActor(actor);
  const needle = (term ?? '').trim().toLowerCase();
  if (!needle) return null;

  const matches = list_clients(actor, { search: needle, limit: 25 });
  if (matches.length === 0) return null;

  return (
    matches.find((c) => c.name.toLowerCase() === needle) ||
    matches.find((c) => (c.company ?? '').toLowerCase() === needle) ||
    matches.find((c) => c.name.toLowerCase().includes(needle)) ||
    matches[0]
  );
}

/** A single client's profile, with the meetings and tasks the actor may see. */
export function get_client_profile(
  actor: SchedulingActor,
  leadId: number
): { client: any; meetings: any[]; tasks: any[] } {
  requireActor(actor);

  const client = queryOne<any>(
    `SELECT l.*, u.name AS assigned_to_name
     FROM leads l
     LEFT JOIN users u ON u.id = l.assigned_to
     WHERE l.id = ?`,
    [leadId]
  );

  if (!client) throw new SchedulingError('Client not found', 404);
  if (!canAccessLead(actor, client.id, client.assigned_to)) {
    throw new SchedulingError('You do not have access to this client', 403);
  }

  // Employees only see the meetings they are personally assigned to.
  const mScope = meetingScope(actor);
  const meetings = queryAll(
    `SELECT m.id, m.title, m.meeting_date, m.start_time, m.status, m.location
     FROM meetings m
     WHERE m.lead_id = ? ${mScope.clause}
     ORDER BY m.meeting_date DESC
     LIMIT 20`,
    [client.id, ...mScope.params]
  );

  const taskScope = isAdmin(actor)
    ? { clause: '', params: [] as any[] }
    : { clause: ' AND t.assigned_to = ?', params: [actor.id] };

  const tasks = queryAll(
    `SELECT t.id, t.title, t.due_date, t.status, t.priority
     FROM tasks t
     WHERE t.lead_id = ? ${taskScope.clause}
     ORDER BY t.status ASC, t.due_date ASC
     LIMIT 20`,
    [client.id, ...taskScope.params]
  );

  return { client, meetings, tasks };
}

// ===========================================================================
// ADDITIONAL READS (employees, deals, proposals, automations, analytics)
// ===========================================================================
// Added so the CRM chatbot can answer questions about the whole CRM, not just
// meetings and headline numbers. Same rule as everything above: every function
// takes the actor and scopes the rows to what that actor may see.

/** The live staff directory (admins + employees). Visible to any signed-in user. */
export function list_staff(actor: SchedulingActor): Array<{
  id: number;
  name: string;
  email: string;
  role: string;
}> {
  requireActor(actor);
  return queryAll(
    `SELECT id, name, email, role FROM users
     WHERE role IN ('admin','employee') ORDER BY role ASC, name ASC`
  );
}

/**
 * A single employee's workload: the clients they own plus their open tasks.
 * Admins may ask about anyone; an employee only about themselves.
 */
export function get_employee_workload(
  actor: SchedulingActor,
  targetId: number
): {
  employee: { id: number; name: string; email: string; role: string };
  clients: any[];
  tasks: any[];
  counts: { pending: number; inProgress: number; completed: number; overdue: number };
} {
  requireActor(actor);
  if (!isAdmin(actor) && Number(targetId) !== Number(actor.id)) {
    throw new SchedulingError('You can only view your own workload.', 403);
  }

  const employee = queryOne<{ id: number; name: string; email: string; role: string }>(
    `SELECT id, name, email, role FROM users WHERE id = ? AND role IN ('admin','employee')`,
    [targetId]
  );
  if (!employee) throw new SchedulingError('That employee was not found.', 404);

  const clients = queryAll(
    `SELECT l.id, l.name, l.company, l.status, l.priority, l.region, l.estimated_value
     FROM leads l
     WHERE l.assigned_to = ? AND l.deleted_at IS NULL
     ORDER BY l.estimated_value DESC
     LIMIT 25`,
    [targetId]
  );

  const { tasks, counts } = listTasksForActor(actor, { assigned_to: targetId, open_only: true });
  return { employee, clients, tasks, counts };
}

/** Open deals by value - "what are my biggest deals?". */
export function list_top_deals(
  actor: SchedulingActor,
  limit = 10
): Array<{
  id: number;
  name: string;
  company: string | null;
  status: string;
  estimated_value: number;
  probability: number;
  expected_close_date: string | null;
  assigned_to_name: string | null;
}> {
  requireActor(actor);
  const scope = leadScope(actor);
  return queryAll(
    `SELECT l.id, l.name, l.company, l.status, l.estimated_value, l.probability,
            l.expected_close_date, u.name AS assigned_to_name
     FROM leads l
     LEFT JOIN users u ON u.id = l.assigned_to
     WHERE l.deleted_at IS NULL
       AND l.status NOT IN ('Closed Won','Closed Lost') ${scope.clause}
     ORDER BY l.estimated_value DESC
     LIMIT ?`,
    [...scope.params, Math.min(Math.max(limit, 1), 50)]
  );
}

/** Open deals whose expected close date falls in the next N days. */
export function list_deals_closing_soon(
  actor: SchedulingActor,
  days = 30
): Array<{
  id: number;
  name: string;
  company: string | null;
  status: string;
  estimated_value: number;
  probability: number;
  expected_close_date: string;
  assigned_to_name: string | null;
}> {
  requireActor(actor);
  const scope = leadScope(actor);
  return queryAll(
    `SELECT l.id, l.name, l.company, l.status, l.estimated_value, l.probability,
            l.expected_close_date, u.name AS assigned_to_name
     FROM leads l
     LEFT JOIN users u ON u.id = l.assigned_to
     WHERE l.deleted_at IS NULL
       AND l.status NOT IN ('Closed Won','Closed Lost')
       AND l.expected_close_date IS NOT NULL
       AND l.expected_close_date >= date('now','localtime')
       AND l.expected_close_date <= date('now','localtime','+' || ? || ' days') ${scope.clause}
     ORDER BY l.expected_close_date ASC
     LIMIT 25`,
    [Math.max(1, days), ...scope.params]
  );
}

/** Pipeline grouped by stage with the probability-weighted forecast. */
export function get_pipeline_forecast(actor: SchedulingActor): Array<{
  status: string;
  deal_count: number;
  total_value: number;
  weighted_value: number;
}> {
  requireActor(actor);
  const scope = leadScope(actor);
  return queryAll(
    `SELECT l.status AS status,
            COUNT(*) AS deal_count,
            COALESCE(SUM(l.estimated_value), 0) AS total_value,
            COALESCE(SUM(l.estimated_value * COALESCE(l.probability, 0) / 100.0), 0) AS weighted_value
     FROM leads l
     WHERE l.deleted_at IS NULL
       AND l.status NOT IN ('Closed Won','Closed Lost') ${scope.clause}
     GROUP BY l.status
     ORDER BY total_value DESC`,
    scope.params
  );
}

/** Win/loss conversion for the whole book (admin) or the caller's book. */
export function get_conversion_stats(actor: SchedulingActor): {
  won_count: number;
  lost_count: number;
  open_count: number;
  won_value: number;
  lost_value: number;
  win_rate: number;
} {
  requireActor(actor);
  const scope = leadScope(actor);
  const row = queryOne<any>(
    `SELECT
       COALESCE(SUM(CASE WHEN l.status = 'Closed Won' THEN 1 ELSE 0 END), 0) AS won_count,
       COALESCE(SUM(CASE WHEN l.status = 'Closed Lost' THEN 1 ELSE 0 END), 0) AS lost_count,
       COALESCE(SUM(CASE WHEN l.status NOT IN ('Closed Won','Closed Lost') THEN 1 ELSE 0 END), 0) AS open_count,
       COALESCE(SUM(CASE WHEN l.status = 'Closed Won' THEN l.estimated_value ELSE 0 END), 0) AS won_value,
       COALESCE(SUM(CASE WHEN l.status = 'Closed Lost' THEN l.estimated_value ELSE 0 END), 0) AS lost_value
     FROM leads l
     WHERE l.deleted_at IS NULL ${scope.clause}`,
    scope.params
  );
  const won = num(row?.won_count);
  const lost = num(row?.lost_count);
  const decided = won + lost;
  return {
    won_count: won,
    lost_count: lost,
    open_count: num(row?.open_count),
    won_value: num(row?.won_value),
    lost_value: num(row?.lost_value),
    win_rate: decided > 0 ? Math.round((won / decided) * 100) : 0,
  };
}

/** Proposals in scope, newest first - "show me the proposals". */
export function list_proposals(
  actor: SchedulingActor,
  options: { status?: string; limit?: number } = {}
): Array<{
  id: number;
  title: string | null;
  status: string;
  total_amount: number | null;
  lead_name: string | null;
  company_name: string | null;
  created_by_name: string | null;
  created_at: string;
}> {
  requireActor(actor);
  const where: string[] = ['1 = 1'];
  const params: any[] = [];
  if (options.status && options.status.toLowerCase() !== 'all') {
    where.push('p.status = ?');
    params.push(options.status);
  }
  // Employees only see proposals for leads they own or co-own; global,
  // lead-less proposals stay visible to everyone (same rule as GET /api/proposals).
  if (!isAdmin(actor)) {
    where.push(
      'p.lead_id IS NULL OR EXISTS (SELECT 1 FROM leads l WHERE l.id = p.lead_id AND ' +
        '(l.assigned_to = ? OR EXISTS (SELECT 1 FROM lead_co_assignments c WHERE c.lead_id = l.id AND c.user_id = ?)))'
    );
    params.push(actor.id, actor.id);
  }
  params.push(Math.min(options.limit ?? 15, 100));
  return queryAll(
    `SELECT p.id, p.title, p.status, p.total_amount,
            l.name AS lead_name, c.name AS company_name, u.name AS created_by_name, p.created_at
     FROM proposals p
     LEFT JOIN leads l ON p.lead_id = l.id
     LEFT JOIN companies c ON p.company_id = c.id
     LEFT JOIN users u ON p.created_by = u.id
     WHERE ${where.join(' AND ')}
     ORDER BY p.created_at DESC
     LIMIT ?`,
    params
  );
}

/** The automation workflows and whether each is currently switched on (admin). */
export function list_automation_rules(actor: SchedulingActor): any[] {
  requireActor(actor);
  if (!isAdmin(actor)) throw new SchedulingError('Only an admin can view automations.', 403);
  return queryAll('SELECT * FROM automation_rules ORDER BY id ASC');
}
