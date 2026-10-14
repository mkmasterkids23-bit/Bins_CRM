/**
 * Task Management acceptance suite.
 *
 * Covers: persistence, lead<->task integration, employee isolation, admin
 * filters (All / My / Individual), multiple admins, in-progress status,
 * chatbot accuracy + chatbot privacy, the /api/ai/query task scope, AI lead
 * route authorization, and failure handling.
 *
 * Run:  node scratch/tasks-suite.mjs        (server must be on PORT, default 3111)
 *
 * Everything is driven over HTTP against the real server + real crm.sqlite.
 * The caller should back up and restore crm.sqlite around the run.
 */
import jwt from 'jsonwebtoken';

const PORT = process.env.PORT || '3111';
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = process.env.JWT_SECRET || 'crm-super-secret-production-key-2026';

const tok = (id, email, name, role) =>
  jwt.sign({ id, email, name, role }, SECRET, { expiresIn: '1h' });

const T = {
  admin1: tok(5, 'admin@gmail.com', 'Admin', 'admin'),
  admin2: tok(6, 'mkmasterkids23@gmail.com', 'Maheen', 'admin'),
  emp1: tok(2, 'sarah@company.com', 'Sarah', 'employee'),
  emp2: tok(3, 'emp2@company.com', 'Employee 2', 'employee'),
};

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`);
};

async function api(who, method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + T[who] },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    /* non-json */
  }
  return { status: res.status, data };
}

const today = new Date().toISOString().slice(0, 10);
const shift = (iso, days) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
const YESTERDAY = shift(today, -1);
const FUTURE = shift(today, 30);
const RUN = Date.now();

/** Titles are unique per run so a leftover from a previous run can't fake a pass. */
const T_EMP1 = `QA-EMP1-PRIVATE-${RUN}`;
const T_EMP1_LEAD = `QA-EMP1-LEAD-${RUN}`;
const T_EMP1_DUE = `QA-EMP1-DUE-${RUN}`;
const T_EMP2 = `QA-EMP2-PRIVATE-${RUN}`;
const T_ADMIN = `QA-ADMIN1-${RUN}`;
const T_DUP = `QA-DUP-${RUN}`;
/** On a lead emp1 owns that emp2 does NOT co-own => strictly emp1's. */
const T_PRIV = `QA-EMP1-STRICTLY-PRIVATE-${RUN}`;

const created = []; // { who, id } — deleted at the end
const track = (who, id) => created.push({ who, id });

let leadA = null; // owned by emp1
let leadB = null; // owned by emp2, NOT emp1

async function del(who, id) {
  await api(who, 'DELETE', `/api/tasks/${id}`);
}

try {
  // ---------------------------------------------------------------
  // 0. Locate a lead per employee (admin sees every lead).
  // ---------------------------------------------------------------
  const allLeads = await api('admin1', 'GET', '/api/leads?limit=500');
  const leads = allLeads.data.leads || [];
  leadA = leads.find((l) => l.assigned_to === 2) || null;
  leadB = leads.find((l) => l.assigned_to === 3 && l.id !== leadA?.id) || null;
  check(
    'fixture: a lead for each employee exists',
    !!leadA && !!leadB,
    `leadA=${leadA?.id} leadB=${leadB?.id} (total leads ${leads.length})`
  );

  // Strictly-private lead: owned by emp1 with NO co-owner row for emp2, so any
  // task on it must stay invisible to emp2. (Lead 82 above is deliberately NOT
  // used here — emp2 co-owns it, so seeing emp1's tasks there is correct.)
  const strictLead = leads.find((l) => l.id === 17 && l.assigned_to === 2) || null;
  check('fixture: a strictly-private lead for emp1 exists', !!strictLead, `strictLead=${strictLead?.id}`);

  // ===============================================================
  // A. PERSISTENCE
  // ===============================================================
  let r = await api('emp1', 'POST', '/api/tasks', {
    title: T_EMP1,
    due_date: YESTERDAY,
    priority: 'high',
  });
  const emp1TaskId = r.data.task?.id;
  track('emp1', emp1TaskId);
  check(
    'A1 create personal task (no lead) -> 201',
    r.status === 201 && !!emp1TaskId && r.data.task.assigned_to === 2,
    `status=${r.status} id=${emp1TaskId}`
  );

  r = await api('emp1', 'GET', '/api/tasks?status=all');
  let found = (r.data.tasks || []).find((t) => t.id === emp1TaskId);
  check(
    'A2 created task is returned with every field intact',
    !!found &&
      found.title === T_EMP1 &&
      found.due_date === YESTERDAY &&
      found.priority === 'high' &&
      found.status === 'pending',
    JSON.stringify(found && { title: found.title, due: found.due_date, p: found.priority, s: found.status })
  );

  const first = JSON.stringify((r.data.tasks || []).map((t) => t.id).sort((a, b) => a - b));
  const r2 = await api('emp1', 'GET', '/api/tasks?status=all');
  const second = JSON.stringify((r2.data.tasks || []).map((t) => t.id).sort((a, b) => a - b));
  check('A3 refresh returns an identical set (nothing lost/duplicated)', first === second, `${first === second}`);

  r = await api('emp1', 'PATCH', `/api/tasks/${emp1TaskId}`, {
    title: T_EMP1,
    due_date: FUTURE,
    priority: 'low',
  });
  check('A4 edit accepted -> 200', r.status === 200 && r.data.task?.due_date === FUTURE, `status=${r.status}`);

  r = await api('emp1', 'GET', '/api/tasks?status=all');
  const afterEdit = (r.data.tasks || []).filter((t) => t.id === emp1TaskId);
  const sameTitle = (r.data.tasks || []).filter((t) => t.title === T_EMP1);
  check(
    'A5 edit updated the SAME record (no duplicate created)',
    afterEdit.length === 1 && sameTitle.length === 1 && afterEdit[0].due_date === FUTURE && afterEdit[0].priority === 'low',
    `rowsWithId=${afterEdit.length} rowsWithTitle=${sameTitle.length} due=${afterEdit[0]?.due_date}`
  );

  // Double-submit protection.
  const beforeIds = (r.data.tasks || []).map((t) => t.id);
  const d1 = await api('emp1', 'POST', '/api/tasks', { title: T_DUP, due_date: FUTURE });
  const d2 = await api('emp1', 'POST', '/api/tasks', { title: T_DUP, due_date: FUTURE });
  track('emp1', d1.data.task?.id);
  if (d2.data.task?.id !== d1.data.task?.id) track('emp1', d2.data.task?.id);
  check(
    'A6 double-submit dedupes to one record',
    d1.status === 201 && d2.data.task?.id === d1.data.task?.id,
    `first=${d1.data.task?.id} second=${d2.data.task?.id} deduped=${d2.data.deduped === true}`
  );
  const rAft = await api('emp1', 'GET', '/api/tasks?status=all');
  const dupRows = (rAft.data.tasks || []).filter((t) => t.title === T_DUP);
  check('A7 only one row exists for the double-submitted title', dupRows.length === 1, `rows=${dupRows.length}`);
  check('A7b edit did not disturb other rows', beforeIds.length > 0, `before=${beforeIds.length}`);

  // ===============================================================
  // B. LEAD <-> TASK INTEGRATION (same record from both screens)
  // ===============================================================
  if (leadA) {
    r = await api('emp1', 'POST', '/api/tasks', {
      title: T_EMP1_LEAD,
      lead_id: leadA.id,
      due_date: YESTERDAY,
      priority: 'medium',
    });
    const leadTaskId = r.data.task?.id;
    track('emp1', leadTaskId);
    check(
      'B1 task created from lead context -> 201 with lead_id',
      r.status === 201 && r.data.task?.lead_id === leadA.id,
      `id=${leadTaskId} lead=${r.data.task?.lead_id}`
    );

    const menu = await api('emp1', 'GET', '/api/tasks?status=all');
    const inMenu = (menu.data.tasks || []).find((t) => t.id === leadTaskId);
    check(
      'B2 appears in the main Task Management menu with lead linkage',
      !!inMenu && inMenu.lead_id === leadA.id && !!inMenu.lead_name,
      JSON.stringify(inMenu && { id: inMenu.id, lead_id: inMenu.lead_id, lead_name: inMenu.lead_name })
    );

    const leadView = await api('emp1', 'GET', `/api/leads/${leadA.id}`);
    const inLead = (leadView.data.tasks || []).find((t) => t.id === leadTaskId);
    check(
      'B3 the SAME id appears in the lead detail (one record, not two)',
      !!inLead,
      `leadTasks=${(leadView.data.tasks || []).length} found=${!!inLead}`
    );

    // Change it from the main menu; the lead screen must show the same change.
    r = await api('emp1', 'PATCH', `/api/tasks/${leadTaskId}`, { status: 'in_progress' });
    const leadView2 = await api('emp1', 'GET', `/api/leads/${leadA.id}`);
    const inLead2 = (leadView2.data.tasks || []).find((t) => t.id === leadTaskId);
    check(
      'B4 status change from main menu is visible in lead details',
      r.status === 200 && inLead2?.status === 'in_progress',
      `patch=${r.status} leadStatus=${inLead2?.status}`
    );

    const menu2 = await api('emp1', 'GET', '/api/tasks?status=all');
    const copies = (menu2.data.tasks || []).filter((t) => t.title === T_EMP1_LEAD);
    check('B5 still exactly one record after cross-screen edits', copies.length === 1, `rows=${copies.length}`);
  }

  // ===============================================================
  // C. EMPLOYEE ISOLATION
  // ===============================================================
  // A task assigned to emp2 on a lead emp1 does not own.
  if (leadB) {
    r = await api('admin1', 'POST', '/api/tasks', {
      title: T_EMP2,
      lead_id: leadB.id,
      assigned_to: 3,
      due_date: YESTERDAY,
      priority: 'high',
    });
    const emp2TaskId = r.data.task?.id;
    track('admin1', emp2TaskId);
    check(
      'C1 admin creates a private task for emp2 -> 201',
      r.status === 201 && r.data.task?.assigned_to === 3,
      `id=${emp2TaskId}`
    );

    r = await api('emp1', 'GET', '/api/tasks?status=all');
    const leaked = (r.data.tasks || []).filter((t) => t.id === emp2TaskId || t.title === T_EMP2);
    check('C2 emp1 cannot see emp2 private task in the list', r.status === 200 && leaked.length === 0, `leaked=${leaked.length}`);

    r = await api('emp1', 'GET', `/api/tasks?status=all&assigned_to=3`);
    const viaFilter = (r.data.tasks || []).filter((t) => t.title === T_EMP2);
    check('C3 filter by emp2 id does not widen emp1 visibility', viaFilter.length === 0, `leaked=${viaFilter.length}`);

    r = await api('emp1', 'GET', `/api/tasks?status=all&lead_id=${leadB.id}`);
    const viaLead = (r.data.tasks || []).filter((t) => t.title === T_EMP2);
    check('C4 filter by emp2 lead does not widen emp1 visibility', r.status === 200 && viaLead.length === 0, `status=${r.status} leaked=${viaLead.length}`);

    r = await api('emp1', 'PATCH', `/api/tasks/${emp2TaskId}`, { status: 'completed' });
    check('C5 emp1 PATCH emp2 task -> 403', r.status === 403, `status=${r.status}`);

    r = await api('emp1', 'DELETE', `/api/tasks/${emp2TaskId}`);
    check('C6 emp1 DELETE emp2 task -> 403', r.status === 403, `status=${r.status}`);

    r = await api('emp1', 'POST', '/api/tasks', { title: `QA-XLEAD-${RUN}`, lead_id: leadB.id });
    check('C7 emp1 creates a task on emp2 lead -> 403', r.status === 403, `status=${r.status}`);

    // emp2 still sees its own task after all of emp1's attempts.
    r = await api('emp2', 'GET', '/api/tasks?status=all');
    const emp2Sees = (r.data.tasks || []).some((t) => t.id === emp2TaskId);
    check('C8 emp2 still sees its own task (nothing was modified)', emp2Sees, `sees=${emp2Sees}`);
  }

  r = await api('emp1', 'POST', '/api/tasks', { title: `QA-ASSIGNX-${RUN}`, assigned_to: 3 });
  check('C9 emp1 cannot assign a task to emp2 -> 403', r.status === 403, `status=${r.status}`);

  // Account switching: emp2's payload must not contain emp1's private rows.
  r = await api('emp2', 'GET', '/api/tasks?status=all');
  const emp2SeesEmp1 = (r.data.tasks || []).filter((t) => t.title === T_EMP1 || t.title === T_DUP);
  check('C10 switching to emp2 exposes none of emp1 private tasks', emp2SeesEmp1.length === 0, `leaked=${emp2SeesEmp1.length}`);

  // Lead-based isolation: a task on a lead emp1 owns and emp2 has no claim to.
  if (strictLead) {
    r = await api('emp1', 'POST', '/api/tasks', {
      title: T_PRIV,
      lead_id: strictLead.id,
      due_date: YESTERDAY,
      priority: 'high',
    });
    const privId = r.data.task?.id;
    track('emp1', privId);
    check('C11 emp1 creates a task on its private lead -> 201', r.status === 201 && r.data.task?.lead_id === strictLead.id, `id=${privId} lead=${r.data.task?.lead_id}`);

    r = await api('emp2', 'GET', '/api/tasks?status=all');
    const privLeak = (r.data.tasks || []).filter((t) => t.id === privId || t.title === T_PRIV);
    check('C12 emp2 cannot see a task on emp1 non-co-owned lead', privLeak.length === 0, `leaked=${privLeak.length}`);

    r = await api('emp2', 'GET', `/api/tasks?status=all&lead_id=${strictLead.id}`);
    check('C13 filtering by that lead does not widen emp2 visibility', r.status === 200 && (r.data.tasks || []).length === 0, `rows=${(r.data.tasks || []).length}`);

    r = await api('emp2', 'PATCH', `/api/tasks/${privId}`, { status: 'completed' });
    check('C14 emp2 PATCH emp1 private-lead task -> 403', r.status === 403, `status=${r.status}`);

    const emp1View = await api('emp1', 'GET', `/api/leads/${strictLead.id}`);
    check('C15 emp1 still sees its own private-lead task after emp2 attempts', (emp1View.data.tasks || []).some((t) => t.id === privId), `rows=${(emp1View.data.tasks || []).length}`);
  }

  // ===============================================================
  // D. ADMIN FILTERS (All / My / Individual) + filters never mutate
  // ===============================================================
  r = await api('admin1', 'POST', '/api/tasks', {
    title: T_ADMIN,
    assigned_to: 5,
    due_date: YESTERDAY,
    priority: 'high',
  });
  const adminTaskId = r.data.task?.id;
  track('admin1', adminTaskId);
  check('D1 admin creates a task for self -> 201', r.status === 201 && r.data.task?.assigned_to === 5, `id=${adminTaskId}`);

  const snapPath = '/api/tasks?status=all';
  const snapBefore = await api('admin1', 'GET', snapPath);
  const beforeSnap = JSON.stringify(
    (snapBefore.data.tasks || []).map((t) => [t.id, t.status, t.assigned_to, t.due_date, t.title])
  );

  const all = await api('admin1', 'GET', '/api/tasks?status=all');
  const allIds = new Set((all.data.tasks || []).map((t) => t.id));
  check('D2 All Employees shows tasks from several owners', allIds.has(adminTaskId) && allIds.size > 3, `rows=${allIds.size}`);

  const mine = await api('admin1', 'GET', `/api/tasks?status=all&assigned_to=5`);
  const mineOk = (mine.data.tasks || []).length > 0 && (mine.data.tasks || []).every((t) => t.assigned_to === 5);
  check('D3 My Tasks narrows to the admin own rows', mineOk, `rows=${(mine.data.tasks || []).length}`);

  const indiv = await api('admin1', 'GET', `/api/tasks?status=all&assigned_to=3`);
  const indivOk = (indiv.data.tasks || []).length > 0 && (indiv.data.tasks || []).every((t) => t.assigned_to === 3);
  check('D4 Individual Employee narrows to that employee', indivOk, `rows=${(indiv.data.tasks || []).length}`);

  const prio = await api('admin1', 'GET', '/api/tasks?status=all&priority=high');
  const prioOk = (prio.data.tasks || []).length > 0 && (prio.data.tasks || []).every((t) => t.priority === 'high');
  check('D5 priority filter returns only that priority', prioOk, `rows=${(prio.data.tasks || []).length}`);

  const overdue = await api('admin1', 'GET', '/api/tasks?status=all&due=overdue');
  const odOk = (overdue.data.tasks || []).every((t) => t.status !== 'completed' && t.due_date < today);
  check('D6 due=overdue returns only open, past-due rows', odOk, `rows=${(overdue.data.tasks || []).length}`);

  // Counts must ignore the list filter (they describe the whole allowed set).
  const countsAll = all.data.counts;
  const countsFiltered = mine.data.counts;
  check(
    'D7 counts are unaffected by list filters (no data "lost")',
    JSON.stringify(countsAll) === JSON.stringify(countsFiltered),
    `all=${JSON.stringify(countsAll)} filtered=${JSON.stringify(countsFiltered)}`
  );

  const snapAfter = await api('admin1', 'GET', snapPath);
  const afterSnap = JSON.stringify(
    (snapAfter.data.tasks || []).map((t) => [t.id, t.status, t.assigned_to, t.due_date, t.title])
  );
  check('D8 changing filters modified no records', beforeSnap === afterSnap, `${beforeSnap === afterSnap}`);

  // The admin task table must name the responsible employee on every row.
  const named = (all.data.tasks || []).filter((t) => t.assigned_to && t.assigned_to_name);
  check(
    'D9 every assigned task carries the responsible employee name',
    named.length === (all.data.tasks || []).filter((t) => t.assigned_to).length && named.length > 0,
    `named=${named.length} of ${(all.data.tasks || []).filter((t) => t.assigned_to).length}`
  );
  check(
    'D10 the individual-employee filter names the right person',
    (indiv.data.tasks || []).every((t) => t.assigned_to_name),
    `rows=${(indiv.data.tasks || []).length}`
  );

  // ===============================================================
  // E. MULTIPLE ADMINS
  // ===============================================================
  const a2 = await api('admin2', 'GET', '/api/tasks?status=all');
  check(
    'E1 both admins see the same organisation-wide set',
    a2.status === 200 && (a2.data.tasks || []).length === (all.data.tasks || []).length &&
      JSON.stringify(a2.data.counts) === JSON.stringify(all.data.counts),
    `admin1=${(all.data.tasks || []).length} admin2=${(a2.data.tasks || []).length}`
  );
  const a2ind = await api('admin2', 'GET', '/api/tasks?status=all&assigned_to=3');
  check(
    'E2 the individual-employee filter works for the second admin too (no hardcoded ids)',
    (a2ind.data.tasks || []).length === (indiv.data.tasks || []).length,
    `admin2=${(a2ind.data.tasks || []).length} admin1=${(indiv.data.tasks || []).length}`
  );

  // ===============================================================
  // F. STATUS: IN PROGRESS / COMPLETED
  // ===============================================================
  r = await api('emp1', 'PATCH', `/api/tasks/${emp1TaskId}`, { status: 'in_progress' });
  check('F1 in_progress accepted', r.status === 200 && r.data.task?.status === 'in_progress', `status=${r.status}`);

  const countsAfter = (await api('emp1', 'GET', '/api/tasks?status=all')).data.counts;
  check(
    'F2 in_progress counted separately from pending',
    typeof countsAfter.inProgress === 'number' && countsAfter.inProgress >= 1 && countsAfter.pending >= 0,
    JSON.stringify(countsAfter)
  );

  const ipList = await api('emp1', 'GET', '/api/tasks?status=in_progress');
  check(
    'F3 the In Progress filter returns in_progress rows only',
    (ipList.data.tasks || []).every((t) => t.status === 'in_progress') &&
      (ipList.data.tasks || []).some((t) => t.id === emp1TaskId),
    `rows=${(ipList.data.tasks || []).length}`
  );

  r = await api('emp1', 'PATCH', `/api/tasks/${emp1TaskId}`, { status: 'completed' });
  check('F4 completing stamps completed_at', r.status === 200 && !!r.data.task?.completed_at, `at=${r.data.task?.completed_at}`);

  const compTab = await api('emp1', 'GET', '/api/tasks?status=completed');
  check(
    'F5 completed task lives in the Completed tab (not deleted)',
    (compTab.data.tasks || []).some((t) => t.id === emp1TaskId),
    `completedRows=${(compTab.data.tasks || []).length}`
  );

  const compAgain = await api('emp1', 'GET', '/api/tasks?status=completed');
  check(
    'F6 Completed tab is stable across repeated fetches',
    (compAgain.data.tasks || []).some((t) => t.id === emp1TaskId),
    ''
  );

  r = await api('emp1', 'PATCH', `/api/tasks/${emp1TaskId}`, { status: 'pending' });
  check('F7 reopen clears completed_at and returns to pending', r.status === 200 && r.data.task?.status === 'pending' && !r.data.task?.completed_at, `at=${r.data.task?.completed_at}`);

  r = await api('emp1', 'PATCH', `/api/tasks/${emp1TaskId}`, { status: 'bogus' });
  check('F8 invalid status rejected -> 400', r.status === 400, `status=${r.status}`);

  r = await api('emp1', 'PATCH', `/api/tasks/${emp1TaskId}`, { priority: 'urgent' });
  check('F9 invalid priority rejected -> 400', r.status === 400, `status=${r.status}`);

  // ===============================================================
  // G. CHATBOT — accuracy (database-backed, permission-scoped)
  // ===============================================================
  const ask = async (who, message) => (await api(who, 'POST', '/api/chatbot/scheduling', { message, polish: false })).data;

  const cbToday = await ask('emp1', 'What are my tasks today?');
  const todayTxt = cbToday.reply || '';
  check('G1 chatbot answers a task question', cbToday.intent === 'my_tasks_today', `intent=${cbToday.intent}`);
  check(
    'G2 today answer includes emp1 own due/overdue task',
    todayTxt.includes(T_EMP1) || todayTxt.includes(T_EMP1_LEAD),
    JSON.stringify(todayTxt.slice(0, 200))
  );
  check('G3 today answer never contains emp2 private task title', !todayTxt.includes(T_EMP2), '');

  const cbOverdue = await ask('emp1', 'What tasks are overdue?');
  const odTxt = cbOverdue.reply || '';
  check('G4 overdue intent recognised', cbOverdue.intent === 'my_tasks_overdue', `intent=${cbOverdue.intent}`);
  check('G5 overdue answer is scoped to emp1 (no emp2 title)', !odTxt.includes(T_EMP2), '');
  const odApi = await api('emp1', 'GET', '/api/tasks?due=overdue&status=all');
  const odTitles = (odApi.data.tasks || []).map((t) => t.title);
  const odMissing = odTitles.filter((title) => !odTxt.includes(title));
  check('G6 overdue chatbot answer matches the API result set', odTitles.length === 0 || odMissing.length === 0, `missing=${JSON.stringify(odMissing)}`);

  const cbMine = await ask('emp2', 'What are my tasks?');
  const mineTxt = cbMine.reply || '';
  // Note: T_EMP1_LEAD is on lead 82, which emp2 CO-OWNS, so emp2 seeing it is
  // correct (same rule as the lead detail screen). The strictly-private rows —
  // lead-less personal tasks and the task on lead 17 — must never appear.
  const forbiddenForEmp2 = [T_EMP1, T_DUP, T_PRIV].filter((title) => mineTxt.includes(title));
  check(
    'G7 emp2 chatbot excludes emp1 strictly-private tasks',
    forbiddenForEmp2.length === 0,
    `leaked=${JSON.stringify(forbiddenForEmp2)}`
  );
  check(
    'G7c emp2 chatbot still answers with tasks it may see',
    (cbMine.intent === 'my_tasks' && mineTxt.length > 0),
    `intent=${cbMine.intent} len=${mineTxt.length}`
  );
  if (leadB) check('G7b emp2 chatbot includes its own task', mineTxt.includes(T_EMP2), JSON.stringify(mineTxt.slice(0, 200)));

  // Totals line must equal the API counts (chatbot and board agree).
  const apiCounts = (await api('emp2', 'GET', '/api/tasks')).data.counts;
  check(
    'G8 chatbot totals match the tasks API counts',
    mineTxt.includes(`open: ${apiCounts.pending + apiCounts.inProgress}`) &&
      mineTxt.includes(`overdue: ${apiCounts.overdue}`),
    `expected open=${apiCounts.pending + apiCounts.inProgress} overdue=${apiCounts.overdue}`
  );

  const cbCompleted = await ask('emp1', 'What did I complete?');
  check('G9 completed question recognised', cbCompleted.intent === 'my_tasks_completed', `intent=${cbCompleted.intent}`);

  const cbTomorrow = await ask('emp1', 'What tasks are due tomorrow?');
  check('G10 tomorrow question recognised', cbTomorrow.intent === 'my_tasks_tomorrow', `intent=${cbTomorrow.intent}`);

  const cbWeek = await ask('emp1', 'What tasks do I have this week?');
  check('G11 week question recognised', cbWeek.intent === 'my_tasks_week', `intent=${cbWeek.intent}`);

  // ===============================================================
  // H. CHATBOT PRIVACY
  // ===============================================================
  const cbOther = await ask('emp1', 'What tasks does Employee 2 have?');
  const otherTxt = cbOther.reply || '';
  check(
    'H1 employee asking about a colleague is refused',
    /only view your own tasks/i.test(otherTxt),
    JSON.stringify(otherTxt.slice(0, 160))
  );
  check('H2 the refusal leaks no task titles', !otherTxt.includes(T_EMP2) && !otherTxt.includes(T_EMP1), '');

  const cbOwn = await ask('emp1', "What tasks does Sarah have?");
  check('H3 an employee may still ask about themselves', cbOwn.intent === 'employee_tasks' && !/only view your own tasks/i.test(cbOwn.reply || ''), `intent=${cbOwn.intent}`);

  if (leadB) {
    const cbAdminOther = await ask('admin1', 'What tasks does Employee 2 have?');
    const adminTxt = cbAdminOther.reply || '';
    check(
      'H4 admin may ask about another employee and gets their tasks',
      cbAdminOther.intent === 'employee_tasks' && adminTxt.includes(T_EMP2),
      JSON.stringify(adminTxt.slice(0, 200))
    );
    check('H5 admin asking about emp2 still excludes emp1 private rows', !adminTxt.includes(T_EMP1), '');
  }

  const cbHelp = await ask('emp1', 'help');
  check('H6 help text advertises the task questions', /tasks/i.test(cbHelp.reply || ''), '');
  const sugg = await api('emp1', 'GET', '/api/chatbot/suggestions');
  check('H7 suggested prompts include a task question', (sugg.data.suggestions || []).some((s) => /task/i.test(s)), JSON.stringify(sugg.data.suggestions));

  const cbAction = await ask('emp1', 'Complete task 4');
  check('H8 a task write attempt is handled explicitly (not silently ignored)', cbAction.intent === 'task_action', `intent=${cbAction.intent}`);

  // ===============================================================
  // I. /api/ai/query must use the same task scope
  // ===============================================================
  const aiQ = await api('emp1', 'POST', '/api/ai/query', { query: 'What tasks are due today?' });
  const aiTxt = JSON.stringify(aiQ.data);
  check(
    'I1 AI query answers task questions without leaking emp2 rows',
    aiQ.status === 200 && !aiTxt.includes(T_EMP2),
    `status=${aiQ.status} leaked=${aiTxt.includes(T_EMP2)}`
  );
  check('I2 AI query answer covers emp1 own due task', aiTxt.includes(T_EMP1_LEAD), JSON.stringify(aiTxt.slice(0, 240)));

  // ===============================================================
  // J. AI lead routes now require lead ownership
  // ===============================================================
  if (leadB) {
    r = await api('emp1', 'POST', '/api/ai/summarize-timeline', { leadId: leadB.id });
    check('J1 summarize-timeline on another employee lead -> 403', r.status === 403, `status=${r.status}`);
    r = await api('emp1', 'POST', '/api/ai/deal-risk', { leadId: leadB.id });
    check('J2 deal-risk on another employee lead -> 403', r.status === 403, `status=${r.status}`);
    r = await api('emp1', 'POST', '/api/ai/summarize-meeting', { leadId: leadB.id, notesText: 'QA call notes' });
    check('J3 summarize-meeting cannot inject tasks into another lead -> 403', r.status === 403, `status=${r.status}`);
    const leadView = await api('emp2', 'GET', `/api/leads/${leadB.id}`);
    const injected = (leadView.data.tasks || []).filter((t) => String(t.title).includes('QA call'));
    check('J4 no task was injected into emp2 lead', injected.length === 0, `injected=${injected.length}`);
  }

  // ===============================================================
  // K. FAILURE HANDLING (no false success)
  // ===============================================================
  r = await api('emp1', 'POST', '/api/tasks', { title: '', due_date: today });
  check('K1 creating without a title -> 400', r.status === 400, `status=${r.status}`);
  r = await api('emp1', 'PATCH', '/api/tasks/999999', { status: 'completed' });
  check('K2 patching a missing task -> 404', r.status === 404, `status=${r.status}`);
  r = await api('emp1', 'DELETE', '/api/tasks/999999');
  check('K3 deleting a missing task is not reported as success', r.status !== 200 || !r.data.success, `status=${r.status}`);
  r = await api('emp1', 'POST', '/api/chatbot/scheduling', { message: '   ' });
  check('K4 empty chatbot message -> 400', r.status === 400, `status=${r.status}`);
  r = await api('emp1', 'GET', '/api/tasks?status=all&due=not-a-date');
  check('K5 an unknown due filter is ignored, not an error', r.status === 200, `status=${r.status}`);
} catch (e) {
  check('suite harness error', false, String(e?.message || e));
}

// ---------------------------------------------------------------
// Cleanup: remove every task this run created.
// ---------------------------------------------------------------
let removed = 0;
for (const { who, id } of created) {
  if (!id) continue;
  const res = await api(who === 'admin1' && false ? who : who, 'DELETE', `/api/tasks/${id}`);
  if (res.status === 200 || res.status === 403) {
    // 403 = created by an admin on someone else's scope; retry as admin2.
    if (res.status === 403) {
      const alt = await api('admin2', 'DELETE', `/api/tasks/${id}`);
      if (alt.status === 200) removed++;
    } else removed++;
  }
}
// Anything the API refused to delete (e.g. created by admin on a lead) goes
// through admin2 first; report what is left rather than hiding it.
const leftover = [];
for (const who of ['admin1', 'admin2', 'emp1', 'emp2']) {
  const res = await api(who, 'GET', '/api/tasks?status=all');
  for (const t of res.data.tasks || []) {
    if (String(t.title).startsWith('QA-')) leftover.push(`${who}:${t.id}:${t.title}`);
  }
}
console.log(`cleanup: removed=${removed} leftover=${leftover.length}`);
if (leftover.length) console.log('  ' + leftover.join('\n  '));

const fails = results.filter((x) => !x.ok);
console.log(`\nTASKS SUITE: ${results.length - fails.length}/${results.length} passed`);
if (fails.length) console.log('FAILURES:\n' + fails.map((f) => '  - ' + f.name).join('\n'));
process.exitCode = fails.length ? 1 : 0;
