import fs from 'fs';
import { api, check, results, DATE } from './sched-helper.mjs';
const ids = JSON.parse(fs.readFileSync('scratch/sched-ids.json', 'utf8'));
try {
  let r = await api('emp1', 'PATCH', `/api/scheduling/meetings/${ids.emp1Solo?.id}`, { title: 'T-EMP1 solo EDITED', meetingDate: DATE, startTime: '11:30' });
  check('emp1 edit own -> 200 + still owned', r.status === 200 && (r.data.meeting?.title || '').includes('EDITED') && r.data.meeting?.created_by === 2, `status=${r.status} err=${r.data.error || ''}`);
  r = await api('emp2', 'PATCH', `/api/scheduling/meetings/${ids.emp1Solo?.id}`, { title: 'HACKED' });
  check('emp2 edit emp1 meeting -> blocked', r.status === 403 || r.status === 404, `status=${r.status}`);
  r = await api('emp2', 'POST', `/api/scheduling/meetings/${ids.emp1Solo?.id}/cancel`, { reason: 'x' });
  check('emp2 cancel emp1 meeting -> blocked', r.status === 403 || r.status === 404, `status=${r.status}`);
  r = await api('admin1', 'POST', `/api/scheduling/meetings/${ids.adminMeeting?.id}/cancel`, { reason: 'test cleanup' });
  check('admin1 cancel test meeting -> 200 (delete=cancel)', r.status === 200 && r.data.meeting?.status === 'cancelled', `status=${r.status} err=${r.data.error || ''}`);
  r = await api('emp1', 'POST', '/api/chatbot/scheduling', { message: 'show my meetings' });
  check('chatbot emp1 own schedule -> 200', r.status === 200, `status=${r.status} reply=${(r.data.reply || '').slice(0, 90)}`);
  r = await api('emp1', 'POST', '/api/chatbot/scheduling', { message: "show me Employee 2's schedule" });
  const refused = r.status === 403 || /only.*own|not.*permission|denied|cannot/i.test(r.data.reply || r.data.error || '');
  check('chatbot emp1 asks emp2 schedule -> refused', refused, `status=${r.status} reply=${(r.data.reply || r.data.error || '').slice(0, 110)}`);
  r = await api('admin1', 'POST', '/api/chatbot/scheduling', { message: "show me Sarah's schedule" });
  check('chatbot admin asks Sarah schedule -> allowed', r.status === 200 && !/only.*own|denied/i.test(r.data.reply || ''), `status=${r.status} reply=${(r.data.reply || '').slice(0, 110)}`);
  r = await api('emp1', 'POST', '/api/scheduling/meetings', { title: '', meetingDate: 'bad-date', startTime: 'xx' });
  check('invalid create fails honestly (no fake success)', r.status >= 400 && !r.data.meeting, `status=${r.status} err=${r.data.error || ''}`);
  for (const m of [ids.emp1Meeting, ids.emp1Solo, ids.emp2Meeting]) {
    if (m?.id) await api('admin1', 'POST', `/api/scheduling/meetings/${m.id}/cancel`, { reason: 'test cleanup' });
  }
  r = await api('admin1', 'GET', '/api/scheduling/meetings?from=2026-11-01&to=2026-11-30&status=scheduled');
  check('cleanup ok (cancelled, none scheduled left)', !(r.data.meetings || []).some(m => m.id === ids.emp1Meeting?.id), `scheduled remaining=${(r.data.meetings || []).length}`);
} catch (e) { check('part2 harness error', false, String(e?.message || e)); }
const fails = results.filter(x => !x.ok);
console.log(`PART2: ${results.length - fails.length}/${results.length} passed`);
fs.writeFileSync('scratch/sched-part2.json', JSON.stringify(results, null, 2));
