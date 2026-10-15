// Sequential (realistic) check of the "Task not found" fix.
//
// The parallel-burst test saturates Supabase's 15-slot session pooler, which
// makes refreshTasks() itself fail — that confounds the result. A user clicks
// one thing at a time, so this replays the real flow: read the board, then act
// on a task, one request at a time.
//
// It also watches for a second symptom: if GET /api/tasks comes back EMPTY
// while tasks exist in Supabase, the instance's refresh failed and the board is
// silently under-reporting.
const BASE = 'https://leadtrack-crm.vercel.app';
const THROWAWAY = `SEQ-VERIFY-${Date.now()}`;

let token = null;
let passed = 0;
let failed = 0;

const check = (name, ok, detail = '') => {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${detail ? ` -- ${detail}` : ''}`);
};

const api = async (method, path, body) => {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {}
  return { status: res.status, data };
};

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

let throwawayId = null;
try {
  const login = await api('POST', '/api/auth/login', { email: 'Admin@gmail.com', password: 'admin123' });
  token = login.data?.token;
  check('login', Boolean(token));

  // Does the board itself report truthfully?
  const firstList = await api('GET', '/api/tasks?status=all');
  const firstTasks = firstList.data?.tasks || [];
  console.log(`\n  GET /api/tasks -> ${firstTasks.length} task(s): ${JSON.stringify(firstTasks.map((t) => t.title))}`);
  check('the board reports at least one task (Supabase holds 1 real task)', firstTasks.length >= 1,
    `count=${firstTasks.length}`);

  const realBefore = firstTasks.find((t) => t.title === 'test final inshallah') || null;
  check('the real task is on the board', Boolean(realBefore),
    realBefore && `id=${realBefore.id} status=${realBefore.status} due=${realBefore.due_date}`);

  // ---- create a throwaway, then act on it one request at a time ----
  const created = await api('POST', '/api/tasks', { title: THROWAWAY, due_date: '2026-12-31', priority: 'low' });
  throwawayId = created.data?.task?.id || null;
  check('throwaway task created', Boolean(throwawayId), `id=${throwawayId}`);
  if (!throwawayId) throw new Error('could not create the throwaway task');

  await pause(300);
  const listed = await api('GET', '/api/tasks?status=all');
  check('throwaway appears in the list', Boolean((listed.data?.tasks || []).find((t) => t.id === throwawayId)));

  // ---- 10 sequential PATCHes: this is what "checking a task" costs ----
  const N = 10;
  const codes = [];
  for (let i = 0; i < N; i++) {
    const r = await api('PATCH', `/api/tasks/${throwawayId}`, {});
    codes.push(`${r.status}${r.data?.error ? ' ' + r.data.error : ''}`);
    await pause(400);
  }
  const tally = {};
  for (const c of codes) tally[c] = (tally[c] || 0) + 1;
  console.log(`\n  sequential PATCH x${N}: ${JSON.stringify(tally)}`);
  const notFound = codes.filter((c) => c.startsWith('404')).length;
  check(`0 of ${N} sequential PATCH requests answer "Task not found"`, notFound === 0, `${notFound} x 404`);

  // ---- status change, the actual user action ----
  await pause(300);
  const moved = await api('PATCH', `/api/tasks/${throwawayId}`, { status: 'in_progress' });
  check('status change to in_progress succeeds', moved.status === 200,
    `status=${moved.status} ${moved.data?.error || ''}`);
  await pause(300);
  const after = await api('GET', '/api/tasks?status=all');
  const afterRow = (after.data?.tasks || []).find((t) => t.id === throwawayId);
  check('the status change is persisted', afterRow?.status === 'in_progress', `status=${afterRow?.status}`);

  // ---- delete, the other user action ----
  await pause(300);
  const del = await api('DELETE', `/api/tasks/${throwawayId}`);
  check('DELETE succeeds on the first attempt', del.status === 200, `status=${del.status} ${del.data?.error || ''}`);
  await pause(300);
  const finalList = await api('GET', '/api/tasks?status=all');
  const finalTasks = finalList.data?.tasks || [];
  check('the deleted task is gone', !finalTasks.find((t) => t.id === throwawayId));

  // ---- the honest/404 split ----
  // A task that really is absent must still answer 404 (not the new 503); that
  // distinction is what makes both messages trustworthy.
  const missingId = 99999999;
  const p404 = await api('PATCH', `/api/tasks/${missingId}`, { status: 'pending' });
  check('a genuinely missing task still answers 404 on PATCH',
    p404.status === 404, `status=${p404.status} ${p404.data?.error || ''}`);
  const d404 = await api('DELETE', `/api/tasks/${missingId}`);
  check('a genuinely missing task still answers 404 on DELETE',
    d404.status === 404, `status=${d404.status} ${d404.data?.error || ''}`);

  const realAfter = finalTasks.find((t) => t.title === 'test final inshallah') || null;
  check('the real task is still on the board, unmodified',
    Boolean(realAfter) && JSON.stringify(realAfter) === JSON.stringify(realBefore),
    realAfter ? `status=${realAfter.status}` : 'MISSING');
} finally {
  if (throwawayId) {
    for (let i = 0; i < 5; i++) {
      const r = await api('DELETE', `/api/tasks/${throwawayId}`).catch(() => ({ status: 0 }));
      if (r.status === 200 || r.status === 404) break;
      await pause(500);
    }
  }
  const cleanup = await api('GET', '/api/tasks?status=all').catch(() => ({ data: {} }));
  const left = (cleanup.data?.tasks || []).filter((t) => String(t.title || '').startsWith('SEQ-VERIFY'));
  console.log(left.length ? `\n  WARNING: ${left.length} throwaway task(s) left behind` : '\n  no throwaway tasks left behind');

  console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'}: ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}
