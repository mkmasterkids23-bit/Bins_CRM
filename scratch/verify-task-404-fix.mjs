// Production regression test for the "Task not found" fix.
//
// Before the fix, a task that existed and was visible in the list answered
//   PATCH  burst of 24:  6 x 200, 18 x 404 "Task not found"
//   DELETE retries:      0 x 200, 12 x 404 "Task not found"
// because GET /api/tasks refreshed from Supabase first while the single-task
// PATCH/DELETE handlers read the local (per-instance, disposable) sqlite with
// no refresh.
//
// This replays exactly that flow against production and asserts both paths now
// resolve. It runs entirely on a throwaway task it creates itself: the real
// task already on the board is only ever read, never written or deleted.
const BASE = 'https://leadtrack-crm.vercel.app';
const THROWAWAY = `FIX-VERIFY-${Date.now()}`;
const REAL_TASK = 'test final inshallah';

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

const findTask = async (title) => {
  const listed = await api('GET', '/api/tasks?status=all');
  return (listed.data?.tasks || []).find((t) => t.title === title) || null;
};

let throwawayId = null;
try {
  const login = await api('POST', '/api/auth/login', { email: 'Admin@gmail.com', password: 'admin123' });
  token = login.data?.token;
  check('login', Boolean(token));

  // ---- the real task must be visible, untouched ----
  const realBefore = await findTask(REAL_TASK);
  check('the existing task is visible in the list', Boolean(realBefore),
    realBefore && `id=${realBefore.id} status=${realBefore.status} due=${realBefore.due_date}`);

  // ---- create a throwaway to exercise the mutating paths ----
  const created = await api('POST', '/api/tasks', { title: THROWAWAY, due_date: '2026-12-31', priority: 'low' });
  throwawayId = created.data?.task?.id || null;
  check('throwaway task created', Boolean(throwawayId), `id=${throwawayId}`);
  if (!throwawayId) throw new Error('could not create the throwaway task');

  // Model the user's flow: see it in the list, then act on it.
  check('throwaway is visible in GET /api/tasks', Boolean(await findTask(THROWAWAY)));

  // ---- the exact burst that produced 18 x 404 before the fix ----
  const BURST = 24;
  const outcomes = await Promise.all(
    Array.from({ length: BURST }, () => api('PATCH', `/api/tasks/${throwawayId}`, {}))
  );
  const tally = {};
  for (const o of outcomes) {
    const key = `${o.status} ${o.data?.error || ''}`.trim();
    tally[key] = (tally[key] || 0) + 1;
  }
  console.log(`\n  PATCH burst of ${BURST}:`);
  for (const [k, v] of Object.entries(tally)) console.log(`     ${v} x ${k}`);

  const notFound = outcomes.filter((o) => o.status === 404).length;
  check(`0 of ${BURST} PATCH requests answer "Task not found"`, notFound === 0, `${notFound} x 404`);

  const work = outcomes.filter((o) => o.status === 200).length;
  check(`all ${BURST} PATCH requests succeed`, work === BURST, `${work} x 200`);

  // ---- status change works end to end ----
  const moved = await api('PATCH', `/api/tasks/${throwawayId}`, { status: 'in_progress' });
  check('status change to in_progress succeeds', moved.status === 200, `status=${moved.status}`);
  const afterMove = await findTask(THROWAWAY);
  check('status change is persisted', afterMove?.status === 'in_progress', `status=${afterMove?.status}`);

  // ---- delete must work first try (it failed 12/12 before) ----
  const del = await api('DELETE', `/api/tasks/${throwawayId}`);
  check('DELETE succeeds on the first attempt', del.status === 200, `status=${del.status} ${del.data?.error || ''}`);
  const gone = await findTask(THROWAWAY);
  check('the deleted task stays deleted after a refresh', !gone, gone ? 'still present' : 'gone');

  // ---- repeated deletes (a second click) ----
  const delAgain = await api('DELETE', `/api/tasks/${throwawayId}`);
  check('deleting an already-gone task is a clean 404, not a crash',
    delAgain.status === 404, `status=${delAgain.status}`);

  // ---- the real task must be exactly as it was ----
  const realAfter = await findTask(REAL_TASK);
  check('the existing task is still present after all of the above', Boolean(realAfter));
  check('the existing task was not modified',
    JSON.stringify(realBefore) === JSON.stringify(realAfter),
    realAfter && `status=${realAfter.status} title=${realAfter.title}`);
} finally {
  // Belt and braces: never leave a throwaway behind, whatever happened above.
  if (throwawayId) {
    for (let i = 0; i < 5; i++) {
      const r = await api('DELETE', `/api/tasks/${throwawayId}`).catch(() => ({ status: 0 }));
      if (r.status === 200 || r.status === 404) break;
      await new Promise((res) => setTimeout(res, 400));
    }
    const left = await findTask(THROWAWAY).catch(() => null);
    if (left) console.log(`\n  WARNING: throwaway task ${throwawayId} is still on the board`);
    else console.log('\n  throwaway task cleaned up');
  }

  console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'}: ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}
