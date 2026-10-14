// Part B verification: with Supabase completely unreachable, the app must keep
// working from its local copy. Before the fix every authenticated route (login
// included) returned 503 the moment listSupabaseStaff() threw.
//
// Run against a server started with SUPABASE_DATABASE_URL pointing nowhere.
const BASE = process.env.BASE || 'http://127.0.0.1:3113';

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`);
};

const call = async (method, path, body, token) => {
  const started = Date.now();
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { status: res.status, data, ms: Date.now() - started };
};

// R1: login must survive the outage (was a hard 503 before).
const login = await call('POST', '/api/auth/login', {
  email: 'Admin@gmail.com',
  password: 'admin123',
});
check(
  'R1 login still succeeds while Supabase is unreachable (was 503)',
  login.status === 200 && Boolean(login.data?.token),
  `status=${login.status} took ${login.ms}ms ${JSON.stringify(login.data)?.slice(0, 80)}`
);
const token = login.data?.token;
if (!token) {
  console.log('\nRESILIENCE: 0/1 - cannot continue without a token');
  process.exit(1);
}

// R2: a wrong password must still be a 401, not a silent success.
const bad = await call('POST', '/api/auth/login', {
  email: 'Admin@gmail.com',
  password: 'definitely-wrong',
});
check('R2 wrong password is still rejected', bad.status === 401, `status=${bad.status}`);

// R3: task reads keep working off local data.
const list = await call('GET', '/api/tasks?status=all', null, token);
check(
  'R3 task list still answers from local data',
  list.status === 200 && Array.isArray(list.data?.tasks),
  `status=${list.status} tasks=${list.data?.tasks?.length} took ${list.ms}ms`
);
check(
  'R3b counts still returned',
  Boolean(list.data?.counts && typeof list.data.counts.pending === 'number'),
  JSON.stringify(list.data?.counts)
);

// R4: task writes must not be lost just because the mirror is unavailable.
const created = await call(
  'POST',
  '/api/tasks',
  { title: 'RESILIENCE-PROBE', due_date: '2026-12-01', priority: 'medium' },
  token
);
check(
  'R4 creating a task still succeeds while Supabase is down',
  created.status === 201 && Boolean(created.data?.task?.id),
  `status=${created.status} id=${created.data?.task?.id}`
);

const patch = await call(
  'PATCH',
  `/api/tasks/${created.data?.task?.id}`,
  { status: 'in_progress' },
  token
);
check(
  'R5 updating a task still succeeds while Supabase is down',
  patch.status === 200 && patch.data?.task?.status === 'in_progress',
  `status=${patch.status}`
);

const del = await call('DELETE', `/api/tasks/${created.data?.task?.id}`, null, token);
check('R6 deleting a task still succeeds while Supabase is down', del.status === 200, `status=${del.status}`);

// R7: the chatbot keeps answering from the local database.
const chat = await call(
  'POST',
  '/api/chatbot/scheduling',
  { message: 'What tasks are overdue?' },
  token
);
check(
  'R7 chatbot still answers task questions during the outage',
  chat.status === 200 && typeof chat.data?.reply === 'string' && chat.data.reply.length > 0,
  `status=${chat.status} reply=${JSON.stringify(chat.data?.reply || '').slice(0, 70)}`
);

// R8: nothing was left behind.
const after = await call('GET', '/api/tasks?status=all', null, token);
const probeLeft = (after.data?.tasks || []).filter((t) => t.title === 'RESILIENCE-PROBE');
check('R8 the probe task is gone (no residue)', probeLeft.length === 0, `left=${probeLeft.length}`);

const fails = results.filter((r) => !r.ok);
console.log(`\nRESILIENCE (Supabase unreachable): ${results.length - fails.length}/${results.length} passed`);
if (fails.length) {
  console.log('FAILURES:\n' + fails.map((f) => '  - ' + f.name).join('\n'));
  process.exit(1);
}
process.exit(0);
