// Read-only: how often does GET /api/tasks report the real task?
//
// The sequential test saw an EMPTY board while Supabase held a task. That can
// be transient (the pull failed, or the row was skipped because its assignee
// was not resolvable yet on a cold instance) or systematic (the task can never
// be imported here). This tells the two apart by sampling repeatedly.
const BASE = 'https://leadtrack-crm.vercel.app';
const REAL = 'test final inshallah';

const login = await fetch(BASE + '/api/auth/login', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: 'Admin@gmail.com', password: 'admin123' }),
});
const { token } = await login.json();
if (!token) {
  console.log('login failed', login.status);
  process.exit(1);
}

const N = 6;
let withReal = 0;
for (let i = 1; i <= N; i++) {
  const res = await fetch(`${BASE}/api/tasks?status=all`, {
    headers: { Authorization: 'Bearer ' + token },
  });
  let data = {};
  try {
    data = await res.json();
  } catch {}
  const tasks = data.tasks || [];
  const hasReal = tasks.some((t) => t.title === REAL);
  if (hasReal) withReal++;
  console.log(
    `  read ${i}: HTTP ${res.status}, ${tasks.length} task(s)` +
      (tasks.length ? ` [${tasks.map((t) => t.title).join(', ')}]` : '  <-- EMPTY') +
      (hasReal ? '  (real task present)' : '  (real task MISSING)')
  );
  await new Promise((r) => setTimeout(r, 1500));
}

console.log(`\nreal task visible on ${withReal}/${N} reads`);
console.log(withReal === N ? 'VERDICT: stable — the board reports it every time'
  : withReal === 0 ? 'VERDICT: SYSTEMATIC BUG — the task can never be seen here'
  : 'VERDICT: intermittent — some instances import it, some do not');
