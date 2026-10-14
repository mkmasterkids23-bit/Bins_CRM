// Live production verification for "tasks are only added by people".
// Everything it creates is removed again at the end.
const BASE = process.env.BASE || 'https://leadtrack-crm.vercel.app';
let token = null;

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`);
};

const api = async (method, path, body, auth = true) => {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(auth && token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {}
  return { status: res.status, data };
};

const P = 'PROD-AUTOTASK-VERIFY';
let leadId = null;
let taskId = null;

try {
  const login = await api('POST', '/api/auth/login', { email: 'Admin@gmail.com', password: 'admin123' });
  token = login.data?.token;
  check('1  admin login', Boolean(token), `status=${login.status}`);

  const before = await api('GET', '/api/tasks');
  check('2  production starts with an empty task list', (before.data?.tasks || []).length === 0, `count=${(before.data?.tasks || []).length}`);

  const rules = await api('GET', '/api/automations/rules');
  const activeRules = (rules.data?.rules || []).filter((r) => r.is_active);
  check('3  every automation rule is switched off', rules.status === 200 && activeRules.length === 0, `active=${activeRules.length} of ${(rules.data?.rules || []).length}`);

  // A new lead arriving through the public website form — the path that used
  // to generate an "Initial Outreach" task on the spot.
  const inquiry = await api('POST', '/api/public/inquiry', { name: `${P} Lead`, email: 'verify@example.com', estimated_value: 50000 }, false);
  leadId = inquiry.data?.leadId || null;
  check('4  public inquiry created a lead', Boolean(leadId), `status=${inquiry.status}, leadId=${leadId}`);

  const afterLead = await api('GET', '/api/tasks');
  check('5  that new lead created NO task', (afterLead.data?.tasks || []).length === 0, `count=${(afterLead.data?.tasks || []).length}`);

  for (const stage of ['Contacted', 'Demo Scheduled', 'Negotiation']) {
    const r = await api('PATCH', `/api/leads/${leadId}`, { status: stage });
    const c = (await api('GET', '/api/tasks')).data?.tasks || [];
    check(`6.${stage}  stage change created no task`, r.status === 200 && c.length === 0, `status=${r.status}, count=${c.length}`);
  }

  // A task a person creates must still work end to end.
  const created = await api('POST', '/api/tasks', { lead_id: leadId, title: `${P} Manual Task`, due_date: '2026-12-30', priority: 'high' });
  taskId = created.data?.task?.id || null;
  check('7  manually creating a task succeeds', Boolean(taskId), `status=${created.status}, id=${taskId}`);

  const list = await api('GET', '/api/tasks');
  const tasks = list.data?.tasks || [];
  const mine = tasks.find((t) => t.id === taskId);
  check('8  it is the only task in production', tasks.length === 1, `count=${tasks.length}`);
  check(
    '9  it carries its due date, priority, lead and owner',
    Boolean(mine) && mine.due_date === '2026-12-30' && mine.priority === 'high' && Number(mine.lead_id) === Number(leadId) && Boolean(mine.assigned_to),
    JSON.stringify(mine && { due: mine.due_date, priority: mine.priority, lead: mine.lead_id, owner: mine.assigned_to_name || mine.assigned_to })
  );

  await api('PATCH', `/api/tasks/${taskId}`, { status: 'in_progress' });
  const prog = (await api('GET', '/api/tasks')).data?.tasks || [];
  check('10 In Progress sticks in production', prog.filter((t) => t.status === 'in_progress').length === 1, JSON.stringify(prog.map((t) => t.status)));

  await api('PATCH', `/api/tasks/${taskId}`, { status: 'completed' });
  const done = (await api('GET', '/api/tasks?status=completed')).data?.tasks || [];
  check('11 completed task moves to the Completed tab (kept, not deleted)', done.some((t) => t.id === taskId), `count=${done.length}`);

  const bot = await api('POST', '/api/ai/query', { query: `Is the "${P} Manual Task" done?` });
  const answer = bot.data?.answer || '';
  check('12 chatbot answers from the live task list', answer.length > 0 && new RegExp(P).test(answer), JSON.stringify(answer.slice(0, 200)));

  await api('DELETE', `/api/tasks/${taskId}`);
  taskId = null;
  const afterDelete = await api('GET', '/api/tasks');
  check('13 deleting it empties the list again', (afterDelete.data?.tasks || []).length === 0, `count=${(afterDelete.data?.tasks || []).length}`);
} finally {
  if (taskId) await api('DELETE', `/api/tasks/${taskId}`).catch(() => {});
  if (leadId) await api('DELETE', `/api/leads/${leadId}`).catch(() => {});
  console.log(`\ncleanup: removed the test task and test lead (leadId=${leadId})`);
}

const failed = results.filter((r) => !r.ok);
console.log(`\nPRODUCTION: ${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log('FAILED:');
  for (const f of failed) console.log('   -', f.name);
  process.exitCode = 1;
}
