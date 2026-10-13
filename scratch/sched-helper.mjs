import jwt from 'jsonwebtoken';
const BASE = 'http://127.0.0.1:3111';
const SECRET = process.env.JWT_SECRET || 'crm-super-secret-production-key-2026';
const tok = (id, email, name, role) => jwt.sign({ id, email, name, role }, SECRET, { expiresIn: '1h' });
const T = {
  admin1: tok(5, 'admin@gmail.com', 'Admin', 'admin'),
  admin2: tok(6, 'mkmasterkids23@gmail.com', 'Maheen', 'admin'),
  emp1: tok(2, 'sarah@company.com', 'Sarah', 'employee'),
  emp2: tok(3, 'emp2@company.com', 'Employee 2', 'employee'),
};
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`); };
async function api(who, method, path, body) {
  const res = await fetch(BASE + path, {
    method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + T[who] },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
}
const DATE = '2026-11-05';
export { T, api, check, results, DATE };
