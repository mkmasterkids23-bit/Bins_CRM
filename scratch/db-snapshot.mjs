// Read-only snapshot of the local CRM database after the auto-task cleanup.
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync('crm.sqlite', { readOnly: true });
const one = (sql) => db.prepare(sql).get().c;

console.log('leads total    :', one('SELECT COUNT(*) c FROM leads'));
console.log('leads live     :', one('SELECT COUNT(*) c FROM leads WHERE deleted_at IS NULL'));
console.log('tasks          :', one('SELECT COUNT(*) c FROM tasks'));
console.log('automation ON  :', one('SELECT COUNT(*) c FROM automation_rules WHERE is_active = 1'));
console.log('companies      :', one('SELECT COUNT(*) c FROM companies'));
console.log('meetings       :', one('SELECT COUNT(*) c FROM meetings'));
console.log('activity_log   :', one('SELECT COUNT(*) c FROM activity_log'));
console.log('\ndeleted leads by day:');
for (const r of db
  .prepare("SELECT substr(deleted_at,1,10) AS d, COUNT(*) AS c FROM leads WHERE deleted_at IS NOT NULL GROUP BY d ORDER BY d DESC LIMIT 6")
  .all()) {
  console.log('   ', JSON.stringify(r));
}
console.log('\nany test residue?');
for (const sql of [
  "SELECT COUNT(*) c FROM leads WHERE name LIKE 'AUTOTASK-VERIFY%'",
  "SELECT COUNT(*) c FROM tasks WHERE title LIKE 'AUTOTASK-VERIFY%' OR title LIKE 'CHATBOT-PROBE%' OR title LIKE 'QA-%' OR title LIKE 'SYNC-%'",
  "SELECT COUNT(*) c FROM companies WHERE name LIKE 'AUTOTASK-VERIFY%'",
]) {
  console.log('   ', sql, '=>', one(sql));
}
db.close();
