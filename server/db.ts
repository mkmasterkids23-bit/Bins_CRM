import initSqlJs, { Database } from 'sql.js';
import fs from 'fs';
import path from 'path';
import bcrypt from 'bcryptjs';

// On Vercel, use /tmp for persistence across warm function instances
const DB_PATH = process.env.VERCEL
  ? '/tmp/crm.sqlite'
  : path.join(process.cwd(), 'crm.sqlite');

let dbInstance: Database | null = null;

export async function getDb(): Promise<Database> {
  if (dbInstance) return dbInstance;

  const SQL = await initSqlJs();

  if (fs.existsSync(DB_PATH)) {
    try {
      const buffer = fs.readFileSync(DB_PATH);
      dbInstance = new SQL.Database(buffer);
      console.log('[DB] Loaded existing database from', DB_PATH);
    } catch (err) {
      console.error('Error loading existing db file, creating new:', err);
      dbInstance = new SQL.Database();
    }
  } else {
    dbInstance = new SQL.Database();
    console.log('[DB] Created new database at', DB_PATH);
  }

  // Enable foreign keys
  dbInstance.run('PRAGMA foreign_keys = ON;');
  initSchemaAndSeed(dbInstance);
  repairMissingIntakeActivity(dbInstance);
  saveDb();

  return dbInstance;
}

/**
 * One-shot repair for leads created while the `author_id = 1` FK bug was
 * live: website-form/CSV/sheets leads could be inserted while their
 * "Lead created via Website Form" activity row silently failed, leaving the
 * dashboard Recent Activity feed blind to those clients. Backfill a single
 * system-authored activity row for any intake lead that has none. Idempotent
 * (guarded by NOT EXISTS) and cheap, so it is safe to run on every boot.
 */
function repairMissingIntakeActivity(db: Database): void {
  try {
    const adminRow = db.exec("SELECT id FROM users WHERE role = 'admin' ORDER BY id ASC LIMIT 1");
    const anyUserRow = adminRow[0]?.values?.length
      ? adminRow
      : db.exec('SELECT id FROM users ORDER BY id ASC LIMIT 1');
    const authorId = Number(anyUserRow?.[0]?.values?.[0]?.[0]);
    if (!Number.isFinite(authorId) || authorId <= 0) return; // no users yet

    const orphans = db.exec(`
      SELECT l.id, l.created_at, l.source
      FROM leads l
      WHERE l.deleted_at IS NULL
        AND l.source IN ('Website Form', 'CSV Import')
        AND NOT EXISTS (SELECT 1 FROM activity_log a WHERE a.lead_id = l.id)
    `);
    const rows = orphans[0]?.values ?? [];
    if (!rows.length) return;

    const insert = db.prepare(
      `INSERT INTO activity_log (lead_id, author_id, note, created_at)
       VALUES (?, ?, ?, COALESCE(?, datetime('now')))`
    );
    db.run('BEGIN');
    try {
      for (const [leadId, createdAt, source] of rows) {
        insert.run([
          Number(leadId),
          authorId,
          source === 'CSV Import'
            ? 'Lead imported via bulk CSV import.'
            : 'Lead created via Website Form.',
          createdAt as string | null,
        ]);
      }
      db.run('COMMIT');
    } catch (err) {
      db.run('ROLLBACK');
      throw err;
    } finally {
      insert.free();
    }
    console.log(`[DB] Backfilled ${rows.length} missing intake activity row(s)`);
  } catch (err) {
    // Never let a repair stop the server from booting.
    console.error('[DB] Intake activity repair failed:', err);
  }
}

let txDepth = 0;

export function saveDb(): void {
  if (!dbInstance) return;
  try {
    const data = dbInstance.export();
    const buffer = Buffer.from(data);
    fs.writeFileSync(DB_PATH, buffer);
  } catch (err) {
    console.error('Failed to persist database:', err);
    throw err;
  }
}

/**
 * Executes `fn` inside a single SQLite transaction. Nested calls share the
 * outermost transaction, and `saveDb()` is deferred until the outermost COMMIT
 * so a failed multi-statement write (e.g. a table sync or delete + renumber)
 * rolls back cleanly without ever persisting partial or empty state to disk.
 */
export function withDbTransaction<T>(fn: () => T): T {
  if (!dbInstance) throw new Error('DB not initialized');
  const isOutermost = txDepth === 0;
  if (isOutermost) {
    dbInstance.run('BEGIN');
  }
  txDepth += 1;
  let committed = false;
  try {
    const result = fn();
    if (isOutermost) {
      dbInstance.run('COMMIT');
      committed = true;
    }
    return result;
  } catch (err) {
    if (isOutermost && !committed) {
      try {
        dbInstance.run('ROLLBACK');
      } catch {
        // Ignore rollback error if transaction already closed
      }
    }
    throw err;
  } finally {
    txDepth = Math.max(0, txDepth - 1);
    if (isOutermost && committed) {
      saveDb();
    }
  }
}

// Database helper functions for convenience
export function queryAll<T = any>(sql: string, params: any[] = []): T[] {
  if (!dbInstance) throw new Error('DB not initialized');
  const stmt = dbInstance.prepare(sql);
  stmt.bind(params);
  const rows: T[] = [];
  while (stmt.step()) {
    rows.push(stmt.getAsObject() as unknown as T);
  }
  stmt.free();
  return rows;
}

export function queryOne<T = any>(sql: string, params: any[] = []): T | null {
  const rows = queryAll<T>(sql, params);
  return rows.length > 0 ? rows[0] : null;
}

export function runQuery(sql: string, params: any[] = []): { lastInsertRowid: number; changes: number } {
  if (!dbInstance) throw new Error('DB not initialized');
  dbInstance.run(sql, params);
  let lastInsertRowid = 0;
  let changes = 0;
  try {
    const stmt = dbInstance.prepare('SELECT last_insert_rowid() as id, changes() as changes;');
    if (stmt.step()) {
      const obj = stmt.getAsObject();
      lastInsertRowid = Number(obj.id) || 0;
      changes = Number(obj.changes) || 0;
    }
    stmt.free();
  } catch (e) {
    console.error('Error fetching last_insert_rowid:', e);
  }
  if (txDepth === 0) {
    saveDb();
  }
  return { lastInsertRowid, changes };
}

/**
 * A real user id that system-generated activity rows can safely reference.
 *
 * `activity_log.author_id` carries a foreign key to `users(id)` and foreign
 * keys are ON, so hard-coding `author_id = 1` (the old "system" convention)
 * throws whenever user 1 has been deleted — which silently broke unassigned
 * website-form submissions and the public inquiry endpoint. System events
 * (unassigned form leads, sheets sync, automations without an owner) should
 * fall back to the first admin on duty instead. Returns null only when the
 * users table is completely empty; callers should skip the insert in that case.
 */
export function systemAuthorId(): number | null {
  return (
    queryOne<{ id: number }>("SELECT id FROM users WHERE role = 'admin' ORDER BY id ASC LIMIT 1")?.id ??
    queryOne<{ id: number }>('SELECT id FROM users ORDER BY id ASC LIMIT 1')?.id ??
    null
  );
}

function tableExists(db: Database, name: string): boolean {
  try {
    const res = db.exec(`SELECT name FROM sqlite_master WHERE type='table' AND name='${name}';`);
    return Boolean(res[0]?.values?.length);
  } catch {
    return false;
  }
}

function columnExists(db: Database, table: string, column: string): boolean {
  try {
    const res = db.exec(`SELECT name FROM pragma_table_info('${table}');`);
    return Boolean(res[0]?.values?.some((row) => row[0] === column));
  } catch {
    return false;
  }
}

/**
 * True when the `users` table's role CHECK already accepts the given role.
 * Used to decide whether the client-portal migration still has to run.
 */
function userRoleSupports(db: Database, role: string): boolean {
  try {
    const sql = db.exec(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='users';"
    );
    const ddl = String(sql[0]?.values[0]?.[0] || '');
    return ddl.includes(`'${role}'`);
  } catch {
    // If we cannot read the DDL, assume the migration is needed and let the
    // guarded rebuild either succeed or fail harmlessly.
    return false;
  }
}

function initSchemaAndSeed(db: Database) {
  // Detect pre-existing tables BEFORE running CREATE TABLE IF NOT EXISTS.
  // We only seed defaults when a table is created for the very first time.
  // If the admin later deletes every row, we must NOT re-seed on restart —
  // deletions have to be permanent.
  const hadClientFormFields = tableExists(db, 'client_form_fields');
  const hadWebsiteChecklist = tableExists(db, 'website_checklist');

  // Create tables according to schema.md
  db.run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'employee')),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS leads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      phone TEXT NOT NULL,
      company TEXT,
      message TEXT,
      region TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'Website Form',
      status TEXT NOT NULL DEFAULT 'New',
      assigned_to INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (assigned_to) REFERENCES users(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS activity_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER NOT NULL,
      author_id INTEGER NOT NULL,
      note TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE,
      FOREIGN KEY (author_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      lead_id INTEGER NOT NULL,
      message TEXT NOT NULL,
      is_read INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS complaints (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER NOT NULL UNIQUE,
      assigned_to INTEGER,
      status TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'Resolved')),
      client_access_token_hash TEXT UNIQUE,
      resolved_at DATETIME,
      reopened_count INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE,
      FOREIGN KEY (assigned_to) REFERENCES users(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_complaints_assignee_status
      ON complaints(assigned_to, status, updated_at DESC);
    CREATE TRIGGER IF NOT EXISTS trg_complaints_sync_lead_assignment
      AFTER UPDATE OF assigned_to ON leads
      WHEN OLD.assigned_to IS NOT NEW.assigned_to
    BEGIN
      UPDATE complaints
      SET assigned_to = NEW.assigned_to, updated_at = datetime('now')
      WHERE lead_id = NEW.id;
    END;

    CREATE TABLE IF NOT EXISTS complaint_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      complaint_id INTEGER NOT NULL,
      sender_type TEXT NOT NULL CHECK (sender_type IN ('staff', 'client')),
      sender_user_id INTEGER,
      body TEXT NOT NULL,
      -- JSON list of { name, type, size, data } where data is a base64 data
      -- URL; NULL/[] when the message has no attachments.
      attachments TEXT,
      read_by_staff INTEGER NOT NULL DEFAULT 0,
      read_by_client INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (complaint_id) REFERENCES complaints(id) ON DELETE CASCADE,
      FOREIGN KEY (sender_user_id) REFERENCES users(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_complaint_messages_created
      ON complaint_messages(complaint_id, created_at);

    -- Full audit trail for complaint lifecycle transitions:
    -- opened / reassigned / closed / reopened. Conversations themselves live in
    -- complaint_messages; this table records WHEN the status or handler changed
    -- so the admin can replay the complete history, not just the latest state.
    CREATE TABLE IF NOT EXISTS complaint_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      complaint_id INTEGER NOT NULL,
      event_type TEXT NOT NULL
        CHECK (event_type IN ('opened', 'reassigned', 'closed', 'reopened')),
      actor_type TEXT NOT NULL DEFAULT 'system'
        CHECK (actor_type IN ('staff', 'client', 'system')),
      actor_user_id INTEGER,
      from_status TEXT,
      to_status TEXT,
      from_assignee INTEGER,
      to_assignee INTEGER,
      note TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (complaint_id) REFERENCES complaints(id) ON DELETE CASCADE,
      FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_complaint_events_complaint
      ON complaint_events(complaint_id, created_at);

    -- Reassignment reaches the complaint table through the lead-assignment
    -- trigger above (and through the complaint reassign endpoint), so the audit
    -- row is written here to cover every path with a single source of truth.
    CREATE TRIGGER IF NOT EXISTS trg_complaint_events_reassign
      AFTER UPDATE OF assigned_to ON complaints
      WHEN OLD.assigned_to IS NOT NEW.assigned_to
    BEGIN
      INSERT INTO complaint_events
        (complaint_id, event_type, actor_type, from_assignee, to_assignee, note)
      VALUES
        (NEW.id, 'reassigned', 'system', OLD.assigned_to, NEW.assigned_to,
         'Complaint handler changed.');
    END;

    -- Backfill lifecycle events for complaints that predate this table.
    -- Guarded with NOT EXISTS so re-running the bootstrap stays idempotent.
    INSERT INTO complaint_events
      (complaint_id, event_type, actor_type, to_status, note, created_at)
    SELECT c.id, 'opened', 'system', 'Active', 'Complaint opened.', c.created_at
    FROM complaints c
    WHERE NOT EXISTS (
      SELECT 1 FROM complaint_events e
      WHERE e.complaint_id = c.id AND e.event_type = 'opened'
    );

    INSERT INTO complaint_events
      (complaint_id, event_type, actor_type, from_status, to_status, note, created_at)
    SELECT c.id, 'closed', 'system', 'Active', 'Resolved',
           'Complaint marked as resolved.', c.resolved_at
    FROM complaints c
    WHERE c.status = 'Resolved' AND c.resolved_at IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM complaint_events e
        WHERE e.complaint_id = c.id AND e.event_type = 'closed'
      );

    CREATE TABLE IF NOT EXISTS assignment_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      field_name TEXT NOT NULL,
      field_value TEXT NOT NULL,
      assign_to_user_id INTEGER NOT NULL,
      priority INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER DEFAULT 1,
      FOREIGN KEY (assign_to_user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS email_workflows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      trigger_event TEXT NOT NULL,
      subject TEXT NOT NULL,
      body_template TEXT NOT NULL,
      is_active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS email_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER NOT NULL,
      workflow_id INTEGER,
      recipient_email TEXT NOT NULL,
      recipient_name TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'delivered',
      sent_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE,
      FOREIGN KEY (workflow_id) REFERENCES email_workflows(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS companies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      domain TEXT,
      industry TEXT,
      size TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS contacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      phone TEXT,
      role_title TEXT,
      tags TEXT,
      notes TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER,
      contact_id INTEGER,
      title TEXT NOT NULL,
      due_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      priority TEXT NOT NULL DEFAULT 'medium',
      assigned_to INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      completed_at DATETIME,
      FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE,
      FOREIGN KEY (contact_id) REFERENCES contacts(id) ON DELETE SET NULL,
      FOREIGN KEY (assigned_to) REFERENCES users(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_leads_assigned ON leads(assigned_to);
    CREATE INDEX IF NOT EXISTS idx_leads_status ON leads(status);
    CREATE INDEX IF NOT EXISTS idx_leads_region ON leads(region);
    CREATE INDEX IF NOT EXISTS idx_activity_lead ON activity_log(lead_id);
    CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, is_read);
    CREATE INDEX IF NOT EXISTS idx_tasks_lead ON tasks(lead_id);
    CREATE INDEX IF NOT EXISTS idx_tasks_assigned ON tasks(assigned_to);

    -- Tombstones for leads an admin deleted in the CRM. The Google Sheet is
    -- the source of truth for Agent Leads, so without this a lead deleted in
    -- the CRM would simply reappear on the next sync because its row is still
    -- in the sheet. Matching is by sheet_row_id when known, otherwise by
    -- lower-cased lead name, which is how sheet rows map to CRM leads.
    CREATE TABLE IF NOT EXISTS lead_suppressions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sheet_row_id TEXT,
      lead_name TEXT NOT NULL,
      lead_id INTEGER,
      deleted_by TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_suppress_name
      ON lead_suppressions (LOWER(TRIM(lead_name)));

    CREATE TABLE IF NOT EXISTS proposals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER,
      company_id INTEGER,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Draft',
      total_amount REAL DEFAULT 0,
      currency TEXT DEFAULT 'USD',
      valid_until TEXT,
      scope_of_work TEXT,
      line_items TEXT,
      terms TEXT,
      client_contact_name TEXT,
      client_contact_email TEXT,
      company_signer_name TEXT,
      created_by INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE,
      FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE SET NULL,
      FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_proposals_lead ON proposals(lead_id);
    CREATE INDEX IF NOT EXISTS idx_proposals_company ON proposals(company_id);

    CREATE TABLE IF NOT EXISTS sheets_sync_config (
      id INTEGER PRIMARY KEY,
      sheet_url TEXT,
      sheet_name TEXT DEFAULT 'Leads',
      worksheet_name TEXT DEFAULT 'sheet 1',
      auto_sync INTEGER DEFAULT 1,
      show_agent_leads_menu INTEGER DEFAULT 0,
      last_synced_at DATETIME,
      total_synced INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS sheets_sync_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rows_found INTEGER,
      new_leads INTEGER,
      status TEXT,
      message TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS sheets_buffer (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sheet_row_id TEXT,
      date TEXT,
      name TEXT NOT NULL,
      contact_source TEXT,
      main_features TEXT,
      mark_lead TEXT,
      email TEXT,
      phone TEXT,
      company TEXT,
      role_title TEXT,
      industry TEXT,
      region TEXT DEFAULT 'Other',
      estimated_value INTEGER DEFAULT 25000,
      message TEXT,
      synced INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS automation_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      trigger_event TEXT NOT NULL,
      action_type TEXT NOT NULL,
      description TEXT NOT NULL,
      is_active INTEGER DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS automation_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rule_name TEXT NOT NULL,
      lead_id INTEGER,
      lead_name TEXT,
      action_taken TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS client_form_fields (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      label TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'text',
      required INTEGER DEFAULT 0,
      placeholder TEXT,
      options TEXT,
      enabled INTEGER DEFAULT 1,
      sort_order INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS website_checklist (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      label TEXT NOT NULL,
      enabled INTEGER DEFAULT 1,
      sort_order INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Admin-managed routing: which employee(s) handle which website type.
    -- One type may be handled by several employees and one employee may
    -- handle several types (M:N). Rows are replaced wholesale by the admin
    -- Employees page whenever the matrix is saved.
    CREATE TABLE IF NOT EXISTS website_type_assignments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      checklist_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (checklist_id, user_id),
      FOREIGN KEY (checklist_id) REFERENCES website_checklist(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS supabase_sync_ids (
      entity TEXT NOT NULL,
      local_id INTEGER NOT NULL,
      remote_id TEXT NOT NULL,
      PRIMARY KEY (entity, local_id),
      UNIQUE (entity, remote_id)
    );

    -- Snapshot of the website types a client picked on the intake form, so the
    -- requirements survive later edits/renames of the checklist itself.
    CREATE TABLE IF NOT EXISTS lead_requirements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER NOT NULL,
      checklist_id INTEGER NOT NULL,
      label TEXT NOT NULL,
      UNIQUE (lead_id, checklist_id),
      FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE
    );

    -- Employees responsible for a lead BEYOND leads.assigned_to (the primary
    -- owner). Created when a client picks requirements spanning several
    -- employees. Cleared whenever an admin manually reassigns the lead.
    CREATE TABLE IF NOT EXISTS lead_co_assignments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      UNIQUE (lead_id, user_id),
      FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    -- ==========================================
    -- SCHEDULING & MEETING MANAGEMENT
    -- ==========================================
    -- A meeting is the shared record. It is always linked to a client/lead so
    -- the admin can review a full meeting history per client.
    CREATE TABLE IF NOT EXISTS meetings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER,
      title TEXT NOT NULL,
      purpose TEXT,
      notes TEXT,
      location TEXT,
      meeting_date TEXT NOT NULL,          -- YYYY-MM-DD (local business date)
      start_time TEXT NOT NULL,            -- HH:MM (24h)
      end_time TEXT,                       -- HH:MM (24h), optional
      status TEXT NOT NULL DEFAULT 'scheduled'
        CHECK (status IN ('scheduled', 'completed', 'cancelled')),
      cancellation_reason TEXT,
      reminder_offset_minutes INTEGER NOT NULL DEFAULT 15,
      reminder_offsets_minutes TEXT NOT NULL DEFAULT '[15]',
      created_by INTEGER NOT NULL,
      cancelled_by INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE,
      FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (cancelled_by) REFERENCES users(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_meetings_date ON meetings(meeting_date);
    CREATE INDEX IF NOT EXISTS idx_meetings_lead ON meetings(lead_id);
    CREATE INDEX IF NOT EXISTS idx_meetings_status ON meetings(status);

    -- M:N link between meetings and the employees attending/handling them.
    -- A meeting with NO row here must never surface on an employee's calendar —
    -- that is the single source of truth for "is this employee assigned?".
    CREATE TABLE IF NOT EXISTS meeting_participants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      meeting_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (meeting_id, user_id),
      FOREIGN KEY (meeting_id) REFERENCES meetings(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_meeting_participants_meeting ON meeting_participants(meeting_id);
    CREATE INDEX IF NOT EXISTS idx_meeting_participants_user ON meeting_participants(user_id);

    -- One reminder row per (meeting, employee, offset).
    CREATE TABLE IF NOT EXISTS meeting_reminders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      meeting_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      remind_at TEXT NOT NULL,             -- ISO-ish 'YYYY-MM-DD HH:MM:SS' local
      offset_minutes INTEGER NOT NULL DEFAULT 60,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'sent', 'cancelled')),
      notification_id INTEGER,             -- link into notifications once sent
      sent_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (meeting_id, user_id, offset_minutes),
      FOREIGN KEY (meeting_id) REFERENCES meetings(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_meeting_reminders_due ON meeting_reminders(status, remind_at);
  `);

  const hadMultipleReminderConfig = columnExists(db, 'meetings', 'reminder_offsets_minutes');
  if (!hadMultipleReminderConfig) {
    db.run(`ALTER TABLE meetings ADD COLUMN reminder_offsets_minutes TEXT NOT NULL DEFAULT '[60]'`);
    db.run(`
      UPDATE meetings
      SET reminder_offsets_minutes = '[' || COALESCE(
        (SELECT group_concat(DISTINCT offset_minutes)
         FROM meeting_reminders WHERE meeting_id = meetings.id),
        reminder_offset_minutes
      ) || ']'
    `);
  }

  const reminderIndexes = db.exec(`PRAGMA index_list('meeting_reminders')`)[0];
  const hasLegacyReminderUnique = reminderIndexes?.values.some((index) => {
    if (Number(index[2]) !== 1) return false;
    const indexName = String(index[1]).replace(/'/g, "''");
    const details = db.exec(`PRAGMA index_info('${indexName}')`)[0];
    const columns = details?.values.map((column) => String(column[2])) || [];
    return columns.length === 2 && columns.includes('meeting_id') && columns.includes('user_id');
  });
  if (hasLegacyReminderUnique) {
    db.run(`
      CREATE TABLE meeting_reminders_migrated (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        meeting_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        remind_at TEXT NOT NULL,
        offset_minutes INTEGER NOT NULL DEFAULT 60,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'sent', 'cancelled')),
        notification_id INTEGER,
        sent_at DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (meeting_id, user_id, offset_minutes),
        FOREIGN KEY (meeting_id) REFERENCES meetings(id) ON DELETE CASCADE,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
      INSERT INTO meeting_reminders_migrated
        (id, meeting_id, user_id, remind_at, offset_minutes, status,
         notification_id, sent_at, created_at)
      SELECT id, meeting_id, user_id, remind_at, offset_minutes, status,
             notification_id, sent_at, created_at
      FROM meeting_reminders;
      DROP TABLE meeting_reminders;
      ALTER TABLE meeting_reminders_migrated RENAME TO meeting_reminders;
      CREATE INDEX idx_meeting_reminders_due ON meeting_reminders(status, remind_at);
    `);
  }

  // The original `notifications` table hard-required a lead_id, so a meeting
  // reminder (a meeting does not have to be tied to a lead) could never be
  // delivered through the existing bell. SQLite cannot relax a NOT NULL column
  // in place, so rebuild the table once with a nullable lead_id plus meeting_id
  // and a discriminator column. Guarded so it runs exactly once.
  if (!columnExists(db, 'notifications', 'meeting_id')) {
    try {
      db.run(`
        CREATE TABLE notifications_migrated (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          lead_id INTEGER,
          meeting_id INTEGER,
          type TEXT NOT NULL DEFAULT 'lead',
          message TEXT NOT NULL,
          is_read INTEGER DEFAULT 0,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (user_id) REFERENCES users(id),
          FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE,
          FOREIGN KEY (meeting_id) REFERENCES meetings(id) ON DELETE CASCADE
        );
        INSERT INTO notifications_migrated (id, user_id, lead_id, message, is_read, created_at, type)
          SELECT id, user_id, lead_id, message, is_read, created_at, 'lead' FROM notifications;
        DROP TABLE notifications;
        ALTER TABLE notifications_migrated RENAME TO notifications;
        CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, is_read);
        CREATE INDEX IF NOT EXISTS idx_notif_meeting ON notifications(meeting_id);
      `);
      console.log('[DB] notifications table migrated to support meeting reminders');
    } catch (e) {
      console.error('Error migrating notifications table:', e);
    }
  }

  // Notifications now also fire for tasks and for deadline/assignment events,
  // so a row needs to point at the task it is about (lead_id and meeting_id
  // already cover everything else), and a stable key so replaying the same
  // event — a retried request, a second sweep, a reconnect — cannot produce a
  // second copy. SQLite cannot add a NOT NULL column later, so all additions
  // here are nullable and guarded by the migration's own failure.
  try {
    db.run(`ALTER TABLE notifications ADD COLUMN task_id INTEGER;`);
  } catch (e) {}
  try {
    db.run(`ALTER TABLE notifications ADD COLUMN dedupe_key TEXT;`);
  } catch (e) {}
  try {
    db.run(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_notif_dedupe ON notifications(user_id, dedupe_key) WHERE dedupe_key IS NOT NULL;`
    );
  } catch (e) {}
  try {
    db.run(`CREATE INDEX IF NOT EXISTS idx_notif_unread ON notifications(user_id, is_read, created_at DESC);`);
  } catch (e) {}

  // Migrate columns safely if not present
  try {
    db.run(`ALTER TABLE leads ADD COLUMN priority TEXT DEFAULT 'Medium';`);
  } catch (e) {}
  try {
    db.run(`ALTER TABLE leads ADD COLUMN estimated_value INTEGER DEFAULT 15000;`);
  } catch (e) {}
  try {
    db.run(`ALTER TABLE leads ADD COLUMN probability INTEGER DEFAULT 50;`);
  } catch (e) {}
  try {
    db.run(`ALTER TABLE leads ADD COLUMN expected_close_date TEXT;`);
  } catch (e) {}
  try {
    db.run(`ALTER TABLE leads ADD COLUMN company_id INTEGER;`);
  } catch (e) {}
  try {
    db.run(`ALTER TABLE leads ADD COLUMN contact_id INTEGER;`);
  } catch (e) {}
  try {
    db.run(`ALTER TABLE leads ADD COLUMN ai_score INTEGER DEFAULT 75;`);
  } catch (e) {}
  try {
    db.run(`ALTER TABLE leads ADD COLUMN risk_level TEXT DEFAULT 'Low';`);
  } catch (e) {}
  try {
    db.run(`ALTER TABLE leads ADD COLUMN risk_reasons TEXT;`);
  } catch (e) {}
  try {
    db.run(`ALTER TABLE leads ADD COLUMN timeline_summary TEXT;`);
  } catch (e) {}
  try {
    db.run(`ALTER TABLE leads ADD COLUMN handoff_packet TEXT;`);
  } catch (e) {}

  // Soft delete support
  try {
    db.run(`ALTER TABLE leads ADD COLUMN deleted_at DATETIME;`);
  } catch (e) {}

  // Final Leads: admin-picked leads to actively work on (see migrations/
  // 20261012000000_final-leads.sql for the Supabase mirror).
  try {
    db.run(`ALTER TABLE leads ADD COLUMN is_final INTEGER DEFAULT 0;`);
  } catch (e) {}

  try {
    db.run(`ALTER TABLE activity_log ADD COLUMN type TEXT DEFAULT 'note';`);
  } catch (e) {}
  try {
    db.run(`ALTER TABLE activity_log ADD COLUMN sentiment TEXT DEFAULT 'neutral';`);
  } catch (e) {}
  try {
    db.run(`ALTER TABLE activity_log ADD COLUMN summary TEXT;`);
  } catch (e) {}
  try {
    db.run(`ALTER TABLE activity_log ADD COLUMN action_items TEXT;`);
  } catch (e) {}
  try {
    db.run(`ALTER TABLE activity_log ADD COLUMN author_name TEXT;`);
  } catch (e) {}
  try {
    db.run(`ALTER TABLE activity_log ADD COLUMN author_role TEXT;`);
  } catch (e) {}

  // Google Sheets integration table migrations
  try {
    db.run(`ALTER TABLE sheets_sync_config ADD COLUMN worksheet_name TEXT DEFAULT 'sheet 1';`);
  } catch (e) {}
  try {
    db.run(`ALTER TABLE sheets_sync_config ADD COLUMN show_agent_leads_menu INTEGER DEFAULT 0;`);
  } catch (e) {}
  try {
    db.run(`ALTER TABLE sheets_buffer ADD COLUMN sheet_row_id TEXT;`);
  } catch (e) {}
  try {
    db.run(`ALTER TABLE sheets_buffer ADD COLUMN date TEXT;`);
  } catch (e) {}
  try {
    db.run(`ALTER TABLE sheets_buffer ADD COLUMN contact_source TEXT;`);
  } catch (e) {}
  try {
    db.run(`ALTER TABLE sheets_buffer ADD COLUMN main_features TEXT;`);
  } catch (e) {}
  try {
    db.run(`ALTER TABLE sheets_buffer ADD COLUMN mark_lead TEXT;`);
  } catch (e) {}
  // Message attachments (screenshots, PDFs, logs) ride inline on complaint
  // messages as a JSON list of base64 data URLs. Added for databases created
  // before the column existed; harmless no-op once present.
  try {
    db.run(`ALTER TABLE complaint_messages ADD COLUMN attachments TEXT;`);
  } catch (e) {}

  // The `users.role` CHECK constraint originally allowed only 'admin' and
  // 'employee'. The client-facing portal needs a third role, and SQLite cannot
  // relax a CHECK in place, so rebuild the table once with the wider set.
  // Rebuilding preserves ids (leads/assignments reference them) and passwords.
  if (!userRoleSupports(db, 'client')) {
    try {
      // A previous run may have crashed midway through this rebuild and left a
      // `users_migrated` table behind. CREATE TABLE (without IF NOT EXISTS)
      // would then throw and abort the rebuild forever, leaving the role
      // CHECK stuck on the old ('admin','employee') set. Clear any leftover
      // staging table first so the migration is re-runnable.
      db.run(`DROP TABLE IF EXISTS users_migrated;`);

      // `DROP TABLE users` fails with "FOREIGN KEY constraint failed" because
      // child tables (leads.assigned_to, assignment_rules.assign_to_user_id,
      // etc.) reference it by id. Enforcing mode must be suspended for the
      // swap; `legacy_alter_table` additionally stops the rename from
      // repointing those child FK definitions at the staging table. Ids are
      // copied verbatim, so every existing reference stays valid afterwards.
      // NOTE: PRAGMA foreign_keys is a no-op inside a transaction, so both
      // pragmas are issued as their own statements before the rebuild.
      db.run(`PRAGMA foreign_keys = OFF;`);
      db.run(`PRAGMA legacy_alter_table = ON;`);
      db.run(`
        CREATE TABLE users_migrated (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          email TEXT NOT NULL UNIQUE,
          password_hash TEXT NOT NULL,
          role TEXT NOT NULL CHECK (role IN ('admin', 'employee', 'client')),
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO users_migrated (id, name, email, password_hash, role, created_at)
          SELECT id, name, email, password_hash, role, created_at FROM users;
        DROP TABLE users;
        ALTER TABLE users_migrated RENAME TO users;
      `);
      db.run(`PRAGMA foreign_keys = ON;`);
      db.run(`PRAGMA legacy_alter_table = OFF;`);
      console.log('[DB] users table migrated to support the client portal role');
    } catch (e) {
      console.error('Error migrating users role constraint:', e);
    }
  }

  // Ensure Google Sheet config points to sheet "Leads" and worksheet "sheet 1"
  try {
    db.run(`
      UPDATE sheets_sync_config 
      SET sheet_name = 'Leads', 
          worksheet_name = 'sheet 1' 
      WHERE id = 1 AND (sheet_name != 'Leads' OR worksheet_name IS NULL OR worksheet_name = '');
    `);
  } catch (e) {}

  // Demo/sample data is only ever seeded outside production. On Vercel the
  // database lives in an ephemeral /tmp that is wiped whenever a serverless
  // instance recycles, so re-seeding on every cold start would repopulate the
  // site with fabricated clients that then silently vanish. The schema
  // migrations below always run; only the sample rows are skipped.
  const IS_SERVERLESS = Boolean(process.env.VERCEL);

  // Seed the user's exact Google Sheet rows for "Leads" (worksheet "sheet 1")
  // Local/dev only: these are placeholder rows, not real sheet content.
  try {
    if (!IS_SERVERLESS) {
      const wassanCheck = db.exec("SELECT COUNT(*) FROM sheets_buffer WHERE name LIKE '%Wassan Dental%';");
      const hasWassan = Number(wassanCheck[0]?.values[0]?.[0] || 0);

      if (hasWassan === 0) {
      db.run(`DELETE FROM sheets_buffer;`);
      db.run(`
        INSERT INTO sheets_buffer (
          sheet_row_id, date, name, contact_source, main_features, mark_lead,
          email, phone, company, role_title, industry, region, estimated_value, message, synced
        ) VALUES
        (
          '1',
          'Sep 20, 2026',
          'Wassan Dental Specialty Center',
          'Website: www.wassandental.com | Phone: +968-244 89469 / +968-9800 7799 | Email: wassandental@gmail.com',
          'Award-winning multi-specialty dental clinic in Muscat, Oman. Est. 2003. Specializes in Orthodontics, Invisalign, Dental Implants, Cosmetic Dentistry, Paediatric Care. Ministry of Health Best Dental Clinic award winner (twice). 3D imaging, CAD/CAM, iTero scanning. Location: Al Khuwair Tower, Behind Zawawi Mosque, Al Khuwair, Muscat.',
          'Qualified',
          'wassandental@gmail.com',
          '+968-244 89469',
          'Wassan Dental Specialty Center',
          'Clinic Director / Lead Orthodontist',
          'Healthcare & Dentistry',
          'Other',
          55000,
          'Award-winning multi-specialty dental clinic in Muscat, Oman. Est. 2003. Specializes in Orthodontics, Invisalign, Dental Implants, Cosmetic Dentistry, Paediatric Care. Location: Al Khuwair Tower, Muscat.',
          0
        ),
        (
          '2',
          'Sep 20, 2026',
          'Smile Dental Clinic',
          'Website: smiledentalclinicoman.com | Phone: +968 91020215 | WhatsApp: +968 99785613',
          'Family dental clinic in Al Ghubrah, Muscat. Services: Orthodontics, Root Canal, Restorative, Preventive, Cosmetic Dentistry, Teeth Whitening, Pediatric Dentistry, Emergency Dental Care. Team: Dr. Manoj Thomas (Prosthodontist), Dr. Murugesh S.B (Orthodontist), Dr. Honey George (General Dentist). Uses digital X-rays and intraoral cameras.',
          'Qualified',
          'contact@smiledentalclinicoman.com',
          '+968 91020215',
          'Smile Dental Clinic',
          'Clinic Lead',
          'Healthcare & Dentistry',
          'Other',
          42000,
          'Family dental clinic in Al Ghubrah, Muscat. Team: Dr. Manoj Thomas (Prosthodontist), Dr. Murugesh S.B (Orthodontist), Dr. Honey George (General Dentist). Uses digital X-rays and intraoral cameras.',
          0
        ),
        (
          'LEAD-001',
          'Sep 20, 2026',
          'Lopez Plumbing & Heating Mechanical',
          'Yellow Pages / Google Maps',
          '30+ years experience, 24/7 service, boiler specialists, NYC area, WordPress website (basic), phone: (646) 765-6232, website: lopezplumbing.com, address: 530 W 144th St, New York, NY 10031, only 2 reviews online',
          'Warm Lead',
          'service@lopezplumbing.com',
          '(646) 765-6232',
          'Lopez Plumbing & Heating Mechanical',
          'Owner & Master Plumber',
          'Commercial & Residential Services',
          'East',
          32000,
          '30+ years experience, 24/7 service, boiler specialists, NYC area, WordPress website (basic), phone: (646) 765-6232, website: lopezplumbing.com, address: 530 W 144th St, New York, NY 10031, only 2 reviews online',
          0
        );
      `);
      }
    }
  } catch (e) {
    console.error('Error seeding updated Google Sheets rows:', e);
  }

  // Ensure default values are populated for any existing nulls
  try {
    db.run(`UPDATE leads SET priority = 'High', estimated_value = 48000 WHERE id = 1 AND (priority IS NULL OR priority = 'Medium');`);
    db.run(`UPDATE leads SET priority = 'Medium', estimated_value = 24500 WHERE id = 2 AND (priority IS NULL OR priority = 'Medium');`);
    db.run(`UPDATE leads SET priority = 'High', estimated_value = 72000 WHERE id = 3 AND (priority IS NULL OR priority = 'Medium');`);
    db.run(`UPDATE leads SET priority = 'Medium', estimated_value = 35000 WHERE id = 4 AND (priority IS NULL OR priority = 'Medium');`);
    db.run(`UPDATE leads SET priority = 'Low', estimated_value = 18000 WHERE id = 5 AND (priority IS NULL OR priority = 'Medium');`);
  } catch (e) {
    // Ignore migration update errors
  }

  // Check if users exist; if not, seed default admin & reps
  const userCountRes = db.exec('SELECT COUNT(*) FROM users;');
  const userCount = Number(userCountRes[0]?.values[0]?.[0] || 0);

  if (userCount === 0 && !IS_SERVERLESS) {
    console.log('Initializing user accounts and assignment rules...');

    // Passwords per the client's stated access list:
    //   Admin panel   : Admin@gmail.com  / admin123
    //   Staff demo    : (each employee account) / employee123
    // The old demo logins (employee@gmail.com, admin@company.com) and the
    // shared client-portal account (CRM@gmail.com) were removed: staff only.
    const adminHash = bcrypt.hashSync('admin123', 10);
    const empHash = bcrypt.hashSync('employee123', 10);

    db.run(
      `INSERT INTO users (id, name, email, password_hash, role) VALUES 
       (1, 'Admin', 'Admin@gmail.com', ?, 'admin'),
       (2, 'Sarah', 'sarah@company.com', ?, 'employee'),
       (3, 'Employee 2', 'emp2@company.com', ?, 'employee'),
       (4, 'Employee 3', 'emp3@company.com', ?, 'employee');`,
      [adminHash, empHash, empHash, empHash]
    );

    // Seed assignment rules
    db.run(
      `INSERT INTO assignment_rules (field_name, field_value, assign_to_user_id, priority, is_active) VALUES
       ('region', 'West', 2, 1, 1),
       ('region', 'East', 3, 2, 1),
       ('region', 'North', 4, 3, 1),
       ('region', 'South', 4, 4, 1);`
    );

    // Seed email marketing workflows templates
    db.run(
      `INSERT INTO email_workflows (name, trigger_event, subject, body_template, is_active) VALUES
       ('Inbound Lead Welcome & Intro', 'lead_created', 'Thank you for reaching out to us, {{name}}!', 'Hi {{name}},\n\nThank you for contacting our team at {{company}}. We have received your inquiry regarding our solutions.\n\nYour dedicated account representative is {{rep_name}} ({{rep_email}}), who will reach out shortly to discuss your requirements.\n\nBest regards,\nThe Growth Team', 1),
       ('Product Demo Scheduled', 'status_demo_scheduled', 'Demo Confirmed: Exploring Solutions for {{company}}', 'Hi {{name}},\n\nGreat news! Your product walkthrough and interactive demo has been scheduled with {{rep_name}}.\n\nWe look forward to demonstrating how our platform accelerates operations for {{company}}.\n\nSee you soon!\n{{rep_name}} ({{rep_email}})', 1),
       ('Negotiation & Proposal Review', 'status_negotiation', 'Tailored Proposal & Next Steps for {{company}}', 'Hi {{name}},\n\nFollowing our productive discussions, we have outlined the custom proposal for {{company}}.\n\nPlease let us know if you have any questions before we finalize terms.\n\nSincerely,\n{{rep_name}}', 1),
       ('Customer Onboarding Welcome Kit', 'status_closed_won', 'Welcome aboard to the platform, {{name}}!', 'Hi {{name}},\n\nWelcome to our customer community! We are thrilled to partner with {{company}}.\n\nOur customer success team and {{rep_name}} are setting up your access and onboarding kick-off.\n\nWelcome!\nThe Customer Success Team', 1);`
    );
  }

  // ---------------------------------------------------------------
  // Canonical login account (idempotent).
  //
  // The original seed above only runs when the users table is completely
  // empty, so on an established database the account the client
  // actually signs in with (Admin@gmail.com) would never exist. This block
  // reconciles it on every boot without touching ids, so existing lead
  // assignments survive:
  //   - missing account  -> created
  //   - existing account -> password re-synced to the canonical value
  // Email lookup is case-insensitive because SQLite's `=` is case-sensitive
  // for text, and the client's list mixes casing (Admin@gmail.com).
  //
  // NOTE: the old employee@gmail.com demo account was removed at the client's
  // request and must NOT be recreated here.
  // ---------------------------------------------------------------
  try {
    const canonicalAccounts: Array<{
      name: string;
      email: string;
      password: string;
      role: string;
    }> = [
      { name: 'Admin', email: 'Admin@gmail.com', password: 'admin123', role: 'admin' },
    ];

    for (const account of canonicalAccounts) {
      const existing = db.exec(
        `SELECT id FROM users WHERE LOWER(email) = LOWER('${account.email.replace(/'/g, "''")}');`
      );
      const hash = bcrypt.hashSync(account.password, 10);

      if (existing[0]?.values?.[0]?.[0] != null) {
        // Re-sync the password only; name/role are left as the admin set them.
        db.run(`UPDATE users SET password_hash = ? WHERE id = ?;`, [
          hash,
          existing[0].values[0][0],
        ]);
      } else {
        db.run(
          `INSERT INTO users (name, email, password_hash, role, created_at)
           VALUES (?, ?, ?, ?, datetime('now'));`,
          [account.name, account.email, hash, account.role]
        );
        console.log(`[DB] Created canonical login account ${account.email}`);
      }
    }
  } catch (e) {
    console.error('Error reconciling canonical login accounts:', e);
  }

  // Ensure default automation rules exist.
  // NOTE: these seed DISABLED (is_active = 0). The engine that acted on them
  // created tasks automatically on lead intake and stage changes, and those
  // tasks were indistinguishable from work a person assigned. Tasks are added
  // by people now, so nothing is seeded as switched-on — a fresh database (or
  // a production cold start, where /tmp/crm.sqlite starts empty) must not turn
  // automation back on by itself. An admin can still flip a rule on from the
  // Automations page; that is a deliberate human action.
  try {
    const autoCountRes = db.exec('SELECT COUNT(*) FROM automation_rules;');
    const autoCount = Number(autoCountRes[0]?.values[0]?.[0] || 0);

    if (autoCount === 0) {
      db.run(`
        INSERT INTO automation_rules (id, name, trigger_event, action_type, description, is_active) VALUES
        (1, 'New Lead Follow-up Automation', 'lead_created', 'create_task_and_log', 'Disabled: would create a follow-up task due in 24 hours whenever a lead arrives via Website Inquiry or Google Sheets.', 0),
        (2, 'Stage Transition: Contacted', 'status_contacted', 'create_task_and_log', 'Disabled: would create a qualification recap task when a lead moves to Contacted.', 0),
        (3, 'Stage Transition: Demo Scheduled', 'status_demo_scheduled', 'create_task_and_log', 'Disabled: would create a demo preparation task when a demo is booked.', 0),
        (4, 'Stage Transition: Negotiation', 'status_negotiation', 'create_task_and_log', 'Disabled: would create a proposal and contract review task.', 0),
        (5, 'Deal Won: Customer Success Kickoff', 'status_closed_won', 'create_task_and_log', 'Disabled: would create a customer success onboarding task when a deal is won.', 0);
      `);

      db.run(`
        INSERT INTO sheets_sync_config (id, sheet_url, sheet_name, worksheet_name, auto_sync, show_agent_leads_menu, last_synced_at, total_synced) VALUES
        (1, 'https://docs.google.com/spreadsheets/d/1kkl4-WhhSAjASfw_5fKfhp3P-zABcbu-JRGefsls2RY/edit?usp=sharing', 'Leads', 'sheet 1', 1, 1, NULL, 0);
      `);
    }
  } catch (err) {
    console.error('Error initializing automation rules:', err);
  }

  // Seed default client form fields and website-type checklist.
  // ONLY on first-time table creation (see had* flags above) AND ONLY when
  // Supabase is not the backing store — when Supabase is configured, cold
  // serverless instances must not seed phantom default rows that the admin
  // already deleted in Supabase.
  const supabaseBacked = Boolean(
    process.env.SUPABASE_DATABASE_URL || process.env.DATABASE_URL || process.env.PG_URL
  );
  try {
    if (!hadClientFormFields && !supabaseBacked) {
      db.run(`
        INSERT INTO client_form_fields (label, type, required, placeholder, options, enabled, sort_order) VALUES
        ('Website Languages Needed', 'select', 0, 'Select languages', 'English,Arabic,Bilingual (English + Arabic),Other', 1, 1),
        ('Estimated Number of Pages', 'select', 0, 'Select a range', '1 - 5 pages,6 - 10 pages,11 - 20 pages,20+ pages', 1, 2),
        ('Social Media / Branding Notes', 'textarea', 0, 'Share any brand colors, logos, or social media profiles we should design around...', NULL, 1, 3),
        ('Do you need an AI Chatbot?', 'select', 0, 'Select an option', 'Yes - AI Chatbot,Not sure yet,No', 1, 4);
      `);
    }

    if (!hadWebsiteChecklist && !supabaseBacked) {
      db.run(`
        INSERT INTO website_checklist (label, enabled, sort_order) VALUES
        ('Corporate / Company Website', 1, 1),
        ('E-commerce / Online Store', 1, 2),
        ('Custom Web Application / Portal', 1, 3),
        ('Booking & Scheduling Website', 1, 4),
        ('Portfolio / Showcase Website', 1, 5),
        ('Restaurant & Food Ordering Website', 1, 6),
        ('Real Estate / Listings Website', 1, 7),
        ('Landing Page / Campaign Microsite', 1, 8),
        ('Blog / News Website', 1, 9),
        ('Donation / Non-profit Website', 1, 10),
        ('Other / Not Sure', 1, 11);
      `);
    }
  } catch (err) {
    console.error('Error seeding client form config:', err);
  }
}

export function clearAllBusinessData(): { success: boolean; message: string } {
  if (!dbInstance) return { success: false, message: 'DB not initialized' };
  try {
    console.log('Clearing all CRM business data...');
    dbInstance.run(`
      DELETE FROM tasks;
      DELETE FROM activity_log;
      DELETE FROM notifications;
      DELETE FROM proposals;
      DELETE FROM email_logs;
      DELETE FROM lead_requirements;
      DELETE FROM lead_co_assignments;
      DELETE FROM leads;
      DELETE FROM contacts;
      DELETE FROM companies;
      DELETE FROM sheets_buffer;
      DELETE FROM sheets_sync_logs;
      DELETE FROM automation_logs;
      DELETE FROM meeting_reminders;
      DELETE FROM meeting_participants;
      DELETE FROM meetings;
      UPDATE sheets_sync_config SET total_synced = 0, last_synced_at = NULL;
    `);
    try {
      // website_type_assignments is admin configuration (like assignment_rules)
      // and deliberately survives a business-data wipe.
      dbInstance.run(`DELETE FROM sqlite_sequence WHERE name IN ('tasks', 'activity_log', 'notifications', 'proposals', 'email_logs', 'lead_requirements', 'lead_co_assignments', 'leads', 'contacts', 'companies', 'sheets_buffer', 'sheets_sync_logs', 'automation_logs', 'meeting_reminders', 'meeting_participants', 'meetings');`);
    } catch (e) {}
    saveDb();
    console.log('CRM business data cleared successfully.');
    return { success: true, message: 'All CRM data has been wiped clean.' };
  } catch (err: any) {
    console.error('Failed to clear database:', err);
    return { success: false, message: err.message };
  }
}
