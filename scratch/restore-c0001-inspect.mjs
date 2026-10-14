// Supabase client c...0001 corresponds to local lead id 1 (the deterministic
// `c` prefix mapping from db:import). This session's production probe wrote
// over its name/email/status, so read the local original to restore it.
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync('crm.sqlite', { readOnly: true });
const row = db.prepare('SELECT * FROM leads WHERE id = 1').get();
console.log('local lead id 1:');
console.log(JSON.stringify(row, null, 2));
console.log('\nnearby ids, for context:');
for (const r of db.prepare('SELECT id, name, email, status, deleted_at FROM leads ORDER BY id LIMIT 4').all()) {
  console.log('  ', JSON.stringify(r));
}
db.close();
