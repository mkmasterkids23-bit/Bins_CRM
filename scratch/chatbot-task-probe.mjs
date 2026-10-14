// Does the CRM chatbot answer task questions specifically, and still leave
// genuine deal questions on the leads path? Creates one task, asks a spread of
// phrasings, deletes the task again.
const BASE = 'http://localhost:4180';
const P = 'CHATBOT-PROBE';
let token = null;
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

for (let i = 0; i < 60; i++) {
  try {
    const r = await fetch(BASE + '/api/auth/login', { method: 'POST' });
    if (r.status < 500) break;
  } catch {}
  await new Promise((r) => setTimeout(r, 1000));
}

const login = await api('POST', '/api/auth/login', { email: 'Admin@gmail.com', password: 'admin123' });
token = login.data?.token;

const created = await api('POST', '/api/tasks', {
  title: `${P} Follow up with Acme about SOC2`,
  due_date: '2026-11-05',
  priority: 'high',
});
const id = created.data?.task?.id;
console.log('created task id:', id, '\n');

const cases = [
  // [question, expected: 'task' | 'leads']
  ['What tasks do I have?', 'task'],
  ['What is due on 2026-11-05?', 'task'],
  ['Which of my tasks are high priority?', 'task'],
  [`Is the "${P} Follow up with Acme about SOC2" done?`, 'task'],
  ['Is the Acme SOC2 follow-up done?', 'task'],
  ['Tell me about the Acme SOC2 task', 'task'],
  ['What did I complete recently?', 'task'],
  ['What is overdue right now?', 'task'],
  ['How many tasks are open?', 'task'],
  // these must NOT be swallowed by the task path
  ['Which deals are due to close this week?', 'leads'],
  ['Which deals are in Negotiation?', 'leads'],
];

const results = [];
for (const [q, expected] of cases) {
  const r = await api('POST', '/api/ai/query', { query: q });
  const a = r.data?.answer || '';
  const looksLikeTasks = /task|Totals —/i.test(a) || /CHATBOT-PROBE/.test(a);
  const got = looksLikeTasks ? 'task' : 'leads';
  const ok = got === expected;
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  [${expected}] ${q}`);
  console.log(`      -> ${JSON.stringify(a.slice(0, 220))}`);
  const names = /CHATBOT-PROBE|Acme|SOC2/i.test(a);
  console.log(`      names the task: ${names}\n`);
}

await api('DELETE', `/api/tasks/${id}`);
const left = await api('GET', '/api/tasks');
console.log('cleanup — tasks left:', (left.data?.tasks || []).length);
console.log(`\n${results.filter(Boolean).length}/${results.length} routing checks passed`);
if (results.some((x) => !x)) process.exitCode = 1;
