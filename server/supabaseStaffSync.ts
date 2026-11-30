import { Pool, PoolClient } from 'pg';
import { queryAll, queryOne, runQuery, withDbTransaction } from './db.js';

export class SupabaseNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SupabaseNotFoundError';
  }
}

export class SupabaseConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SupabaseConflictError';
  }
}

type StaffRow = {
  id: string;
  auth_user_id: string | null;
  name: string;
  email: string;
  role: 'admin' | 'employee';
  password_hash: string | null;
  created_at: string | Date;
};

type RemoteRule = {
  id: string;
  field_name: string;
  field_value: string;
  assign_to_user_id: string;
  priority: number;
  is_active: boolean;
  assign_to_name: string;
  assign_to_email: string;
};

let pool: Pool | null = null;

export function supabasePersistenceEnabled(): boolean {
  return Boolean(
    process.env.SUPABASE_DATABASE_URL || process.env.DATABASE_URL || process.env.PG_URL
  );
}

/**
 * Supabase's pooler always speaks TLS, so the pool forces it on. A Postgres
 * listening on this machine (local development, or a self-hosted instance) has
 * no TLS listener, and negotiating TLS against it fails the handshake outright.
 * Only non-loopback hosts therefore require TLS; everything else keeps the
 * previous behaviour.
 */
function requiresTls(connectionString: string): boolean {
  let host: string;
  try {
    host = new URL(connectionString).hostname;
  } catch {
    return true; // unparseable DSN: keep the old, TLS-forcing behaviour
  }
  if (!host) return false; // unix-socket style DSN, no TLS to negotiate
  return host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== '[::1]';
}

export function getPool(): Pool {
  if (pool) return pool;
  const connectionString =
    process.env.SUPABASE_DATABASE_URL || process.env.DATABASE_URL || process.env.PG_URL;
  if (!connectionString) {
    throw new Error('Supabase persistence is not configured; set SUPABASE_DATABASE_URL.');
  }
  pool = new Pool({
    connectionString,
    ssl: requiresTls(connectionString) ? { rejectUnauthorized: false } : false,
    connectionTimeoutMillis: 10000,
    idleTimeoutMillis: 30000,
    max: 5,
  });
  return pool;
}

export async function withSupabaseTransaction<T>(
  action: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await action(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function listSupabaseStaff(): Promise<StaffRow[]> {
  const result = await getPool().query<StaffRow>(
    `SELECT id::text, auth_user_id::text, name, email, role, password_hash, created_at
     FROM public.users
     WHERE role IN ('admin', 'employee') AND is_active = true
     ORDER BY role ASC, name ASC`
  );
  return result.rows;
}

export async function getSupabaseStaffByEmail(email: string): Promise<StaffRow | null> {
  const result = await getPool().query<StaffRow>(
    `SELECT id::text, auth_user_id::text, name, email, role, password_hash, created_at
     FROM public.users
     WHERE lower(email) = lower($1) AND role IN ('admin', 'employee') AND is_active = true
     LIMIT 1`,
    [email]
  );
  return result.rows[0] || null;
}

function sqliteIdFromRemoteUuid(uuid: string): number | null {
  const match = uuid.match(/^[bB]0000000-0000-4000-8000-([0-9a-fA-F]{12})$/);
  if (!match) return null;
  const id = Number.parseInt(match[1], 16);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function nextLocalUserId(): number {
  const max = queryOne<{ id: number }>('SELECT COALESCE(MAX(id), 0) AS id FROM users');
  return Number(max?.id || 0) + 1;
}

export function syncSupabaseStaffToSqlite(remoteStaff: StaffRow[]): void {
  for (const staff of remoteStaff) {
    syncSupabaseStaffRecord(staff);
  }
}

export function syncSupabaseStaffRecord(staff: StaffRow): void {
    const createdAt =
      staff.created_at instanceof Date
        ? staff.created_at.toISOString()
        : staff.created_at;
    const local = queryOne<{ id: number; email: string; name: string; role: string; password_hash: string }>(
      `SELECT u.id, u.email, u.name, u.role, u.password_hash FROM users u
       LEFT JOIN supabase_sync_ids s ON s.entity = 'user' AND s.local_id = u.id
       WHERE lower(u.email) = lower(?) OR s.remote_id = ?
       ORDER BY CASE WHEN s.remote_id = ? THEN 0 ELSE 1 END LIMIT 1`,
      [staff.email, staff.id, staff.id]
    );
    let localId = local?.id ?? sqliteIdFromRemoteUuid(staff.id) ?? nextLocalUserId();
    const idOwner = queryOne<{ email: string }>('SELECT email FROM users WHERE id = ?', [localId]);
    if (idOwner && idOwner.email.toLowerCase() !== staff.email.toLowerCase()) {
      localId = nextLocalUserId();
    }

    if (local) {
      const passwordHash = staff.password_hash || '!supabase-auth-managed!';
      if (
        local.name !== staff.name ||
        local.email !== staff.email.toLowerCase() ||
        local.role !== staff.role ||
        local.password_hash !== passwordHash
      ) {
        runQuery(
          'UPDATE users SET name = ?, email = ?, role = ?, password_hash = ? WHERE id = ?',
          [staff.name, staff.email.toLowerCase(), staff.role, passwordHash, local.id]
        );
      }
    } else {
      runQuery(
        `INSERT INTO users (id, name, email, password_hash, role, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          localId,
          staff.name,
          staff.email.toLowerCase(),
          staff.password_hash || '!supabase-auth-managed!',
          staff.role,
          createdAt,
        ]
      );
    }
    const mapping = queryOne<{ remote_id: string }>(
      `SELECT remote_id FROM supabase_sync_ids WHERE entity = 'user' AND local_id = ?`,
      [localId]
    );
    if (mapping?.remote_id !== staff.id) {
      runQuery(
        `INSERT INTO supabase_sync_ids (entity, local_id, remote_id)
         VALUES ('user', ?, ?)
         ON CONFLICT(entity, local_id) DO UPDATE SET remote_id = excluded.remote_id`,
        [localId, staff.id]
      );
    }
}

export async function createSupabaseStaff(input: {
  minId: number;
  name: string;
  email: string;
  role: 'admin' | 'employee';
  passwordHash: string;
}): Promise<number> {
  return withSupabaseTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(721409, 1)');
    const ids = await client.query<{ id: string }>(
      `SELECT id::text FROM public.users WHERE id::text LIKE 'b0000000-%'`
    );
    const remoteMax = ids.rows.reduce((max, row) => {
      const suffix = Number.parseInt(row.id.slice(-12), 16);
      return Number.isSafeInteger(suffix) ? Math.max(max, suffix) : max;
    }, 0);
    const localId = Math.max(input.minId, remoteMax + 1);
    const uuid = `b0000000-0000-4000-8000-${localId.toString(16).padStart(12, '0')}`;
    const existing = await client.query(
      'SELECT 1 FROM public.users WHERE lower(email) = lower($1) LIMIT 1',
      [input.email]
    );
    if (existing.rowCount) throw new Error('A user with this email already exists in Supabase.');

    await client.query(
      `INSERT INTO auth.users
         (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at,
          raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
       VALUES ($1, '00000000-0000-0000-0000-000000000000', 'authenticated',
          'authenticated', $2, $3, now(),
          '{"provider":"email","providers":["email"]}'::jsonb, $4::jsonb, now(), now())`,
      [uuid, input.email, input.passwordHash, JSON.stringify({ name: input.name })]
    );
    await client.query(
      `INSERT INTO public.users
         (id, auth_user_id, name, email, role, is_active, password_hash, created_at, updated_at)
       VALUES ($1, $1, $2, $3, $4, true, $5, now(), now())`,
      [uuid, input.name, input.email, input.role, input.passwordHash]
    );
    return localId;
  });
}

export function supabaseUserUuid(localId: number): string {
  return `b0000000-0000-4000-8000-${localId.toString(16).padStart(12, '0')}`;
}

export async function updateSupabaseStaff(input: {
  localId: number;
  oldEmail: string;
  name: string;
  email: string;
  role: 'admin' | 'employee' | 'client';
}): Promise<void> {
  await withSupabaseTransaction(async (client) => {
    const mapping = await client.query<{ id: string; auth_user_id: string | null }>(
      `SELECT id::text, auth_user_id::text FROM public.users
       WHERE lower(email) = lower($1)
       LIMIT 1`,
      [input.oldEmail]
    );
    if (!mapping.rowCount) {
      throw new Error('Employee record is missing from Supabase; refresh/import the staff directory first.');
    }
    const clash = await client.query(
      `SELECT 1 FROM public.users WHERE lower(email) = lower($1) AND id <> $2 LIMIT 1`,
      [input.email, mapping.rows[0].id]
    );
    if (clash.rowCount) throw new Error('A user with this email already exists in Supabase.');
    await client.query(
      `UPDATE public.users SET name = $1, email = $2, role = $3, is_active = true
       WHERE id = $4`,
      [input.name, input.email, input.role, mapping.rows[0].id]
    );
    if (mapping.rows[0].auth_user_id) {
      await client.query(
        `UPDATE auth.users SET email = $1,
           raw_user_meta_data = COALESCE(raw_user_meta_data, '{}'::jsonb) || $2::jsonb,
           updated_at = now()
         WHERE id = $3`,
        [input.email, JSON.stringify({ name: input.name }), mapping.rows[0].auth_user_id]
      );
    }
  });
}

export async function resetSupabaseStaffPassword(localId: number, email: string, hash: string): Promise<void> {
  await withSupabaseTransaction(async (client) => {
    const result = await client.query<{ id: string; auth_user_id: string | null }>(
      `SELECT id::text, auth_user_id::text FROM public.users
       WHERE lower(email) = lower($1)
       LIMIT 1`,
      [email]
    );
    if (!result.rowCount) throw new Error('Employee record is missing from Supabase.');
    await client.query('UPDATE public.users SET password_hash = $1 WHERE id = $2', [
      hash,
      result.rows[0].id,
    ]);
    if (result.rows[0].auth_user_id) {
      await client.query(
        'UPDATE auth.users SET encrypted_password = $1, updated_at = now() WHERE id = $2',
        [hash, result.rows[0].auth_user_id]
      );
    }
  });
}

export async function deleteSupabaseStaff(input: {
  localId: number;
  email: string;
  adminEmail: string;
}): Promise<void> {
  await withSupabaseTransaction(async (client) => {
    const target = await client.query<{ id: string; auth_user_id: string | null }>(
      `SELECT id::text, auth_user_id::text FROM public.users
       WHERE lower(email) = lower($1)
       LIMIT 1`,
      [input.email]
    );
    if (!target.rowCount) return;
    const targetId = target.rows[0].id;
    const authId = target.rows[0].auth_user_id;

    const admin = await client.query<{ auth_user_id: string | null }>(
      `SELECT auth_user_id::text FROM public.users
       WHERE lower(email) = lower($1) AND role = 'admin' AND is_active
       LIMIT 1`,
      [input.adminEmail]
    );
    if (!admin.rowCount || !admin.rows[0].auth_user_id) {
      throw new Error('An active Supabase admin is required to remove an employee.');
    }
    const adminUser = await client.query<{ id: string }>(
      `SELECT id::text FROM public.users
       WHERE lower(email) = lower($1) AND role = 'admin' AND is_active LIMIT 1`,
      [input.adminEmail]
    );
    const types = await client.query<{ checklist_id: number }>(
      `SELECT id AS checklist_id FROM public.website_checklist`
    );
    for (const type of types.rows) {
      const routedAdmin = await client.query(
        `SELECT 1 FROM public.website_type_assignments a
         JOIN public.users u ON u.id = a.user_id
         WHERE a.checklist_id = $1 AND u.role = 'admin'
           AND u.is_active AND u.id <> $2 LIMIT 1`,
        [type.checklist_id, targetId]
      );
      if (!routedAdmin.rowCount) {
        await client.query(
          `INSERT INTO public.website_type_assignments (checklist_id, user_id)
           VALUES ($1, $2) ON CONFLICT (checklist_id, user_id) DO NOTHING`,
          [type.checklist_id, adminUser.rows[0].id]
        );
      }
    }
    if (authId && admin.rows[0]?.auth_user_id) {
      await client.query(
        'UPDATE public.activity_log SET author_id = $1 WHERE author_id = $2',
        [admin.rows[0].auth_user_id, authId]
      );
    }
    await client.query('DELETE FROM public.users WHERE id = $1', [targetId]);
    if (authId) await client.query('DELETE FROM auth.users WHERE id = $1', [authId]);
  });
}

export async function mirrorLeadAssignmentToSupabase(
  leadId: number,
  assigneeEmail: string | null,
  changes: {
    name?: string;
    email?: string;
    phone?: string;
    company?: string | null;
    message?: string | null;
    region?: string;
    status?: string;
    priority?: string;
    estimated_value?: number;
    probability?: number;
    expected_close_date?: string | null;
    is_final?: boolean;
    clearCoAssignments?: boolean;
  } = {}
): Promise<void> {
  await withSupabaseTransaction(async (client) => {
    let assigneeId: string | null = null;
    if (assigneeEmail) {
      const user = await client.query<{ id: string }>(
        `SELECT id::text FROM public.users
         WHERE lower(email) = lower($1) AND role IN ('admin', 'employee') AND is_active
         LIMIT 1`,
        [assigneeEmail]
      );
      if (!user.rowCount) throw new Error('The selected employee is not active in Supabase.');
      assigneeId = user.rows[0].id;
    }
    const assignments = ['assigned_to = $1', 'updated_at = now()'];
    const params: unknown[] = [
      assigneeId,
      `c0000000-0000-4000-8000-${leadId.toString(16).padStart(12, '0')}`,
    ];
    const fields: Array<[keyof typeof changes, string]> = [
      ['name', 'name'],
      ['email', 'email'],
      ['phone', 'phone'],
      ['company', 'company'],
      ['message', 'message'],
      ['region', 'region'],
      ['status', 'status'],
      ['priority', 'priority'],
      ['estimated_value', 'estimated_value'],
      ['probability', 'probability'],
      ['expected_close_date', 'expected_close_date'],
      ['is_final', 'is_final'],
    ];
    for (const [key, column] of fields) {
      if (changes[key] === undefined) continue;
      params.push(changes[key]);
      assignments.push(`${column} = $${params.length}`);
    }
    const result = await client.query(
      `UPDATE public.clients SET ${assignments.join(', ')} WHERE id = $2`,
      params
    );
    if (!result.rowCount) {
      throw new Error('Lead is not present in Supabase; import the CRM data before assigning it.');
    }
    if (changes.clearCoAssignments) {
      await client.query(
        `DELETE FROM public.lead_co_assignments
         WHERE lead_id = $1`,
        [`c0000000-0000-4000-8000-${leadId.toString(16).padStart(12, '0')}`]
      );
    }
  });
}

export async function setSupabaseLeadDeleted(input: {
  leadId: number;
  name: string;
  deletedAt: string | null;
  sheetRowId?: string | null;
  deletedBy?: string | null;
}): Promise<void> {
  await withSupabaseTransaction(async (client) => {
    const leadUuid = `c0000000-0000-4000-8000-${input.leadId.toString(16).padStart(12, '0')}`;
    const update = await client.query(
      `UPDATE public.clients
       SET deleted_at = $1, updated_at = now()
       WHERE id = $2`,
      [input.deletedAt, leadUuid]
    );
    // If the lead isn't present in Supabase (it may have been created locally
    // but never mirrored, or the Supabase row was removed), we still record
    // the suppression and proceed with the local delete rather than failing
    // the entire operation.
    if (!update.rowCount) {
      console.warn(`[Supabase] Lead ${input.leadId} ("${input.name}") not found in Supabase clients; skipping remote delete.`);
    }

    if (input.deletedAt) {
      await client.query(
        `INSERT INTO public.lead_suppressions (sheet_row_id, lead_name, lead_id, deleted_by)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (lower(trim(lead_name))) DO UPDATE SET
           sheet_row_id = COALESCE(excluded.sheet_row_id, lead_suppressions.sheet_row_id),
           lead_id = excluded.lead_id,
           deleted_by = excluded.deleted_by`,
        [input.sheetRowId || null, input.name.trim(), leadUuid, input.deletedBy || null]
      );
    } else {
      await client.query(
        `DELETE FROM public.lead_suppressions
         WHERE lead_id = $1
            OR (lead_id IS NULL AND lower(trim(lead_name)) = lower(trim($2)))`,
        [leadUuid, input.name]
      );
    }
  });
}

export async function insertSupabaseLead(input: {
  id: number;
  name: string;
  email: string;
  phone: string;
  company: string | null;
  message: string | null;
  region: string;
  status: string;
  priority: string;
  estimated_value: number;
  probability: number;
  expected_close_date?: string | null;
  assignedEmail: string | null;
  coAssigneeEmails?: string[];
  requirements?: Array<{ checklist_id: number; label: string }>;
}): Promise<void> {
  await withSupabaseTransaction(async (client) => {
    let assignedId: string | null = null;
    if (input.assignedEmail) {
      const staff = await client.query<{ id: string }>(
        `SELECT id::text FROM public.users
         WHERE lower(email) = lower($1) AND role IN ('admin','employee') AND is_active
         LIMIT 1`,
        [input.assignedEmail]
      );
      if (!staff.rowCount) throw new Error('Assigned employee is not active in Supabase.');
      assignedId = staff.rows[0].id;
    }
    await client.query(
      `INSERT INTO public.clients
         (id, name, email, phone, company, message, region, source, status, priority,
          estimated_value, probability, expected_close_date, assigned_to, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'Website Form', $8, $9, $10, $11, $12, $13, now(), now())
       ON CONFLICT (id) DO UPDATE SET
         name = excluded.name, email = excluded.email, phone = excluded.phone,
         company = excluded.company, message = excluded.message, region = excluded.region,
         status = excluded.status, priority = excluded.priority,
         estimated_value = excluded.estimated_value, probability = excluded.probability,
         expected_close_date = excluded.expected_close_date,
         assigned_to = excluded.assigned_to, updated_at = now()`,
      [
        `c0000000-0000-4000-8000-${input.id.toString(16).padStart(12, '0')}`,
        input.name,
        input.email,
        input.phone,
        input.company,
        input.message,
        input.region,
        input.status,
        input.priority,
        input.estimated_value,
        input.probability,
        input.expected_close_date || null,
        assignedId,
      ]
    );

    const coAssigneeEmails = [...new Set(input.coAssigneeEmails || [])];
    for (const email of coAssigneeEmails) {
      const staff = await client.query<{ id: string }>(
        `SELECT auth_user_id::text AS id FROM public.users
         WHERE lower(email) = lower($1) AND role IN ('admin', 'employee') AND is_active
           AND auth_user_id IS NOT NULL
         LIMIT 1`,
        [email]
      );
      if (!staff.rowCount) throw new Error(`Co-assignee is not active in Supabase: ${email}`);
      await client.query(
        `INSERT INTO public.lead_co_assignments (lead_id, user_id)
         VALUES ($1, $2) ON CONFLICT (lead_id, user_id) DO NOTHING`,
        [
          `c0000000-0000-4000-8000-${input.id.toString(16).padStart(12, '0')}`,
          staff.rows[0].id,
        ]
      );
    }
    for (const requirement of input.requirements || []) {
      await client.query(
        `INSERT INTO public.lead_requirements (lead_id, checklist_id, label)
         VALUES ($1, $2, $3)
         ON CONFLICT (lead_id, checklist_id) DO UPDATE SET label = excluded.label`,
        [
          `c0000000-0000-4000-8000-${input.id.toString(16).padStart(12, '0')}`,
          requirement.checklist_id,
          requirement.label,
        ]
      );
    }
  });
}

export async function syncSupabaseLeadAssignmentsToSqlite(): Promise<void> {
  // `is_final` may not exist on older Supabase databases until migration
  // 20261012000000_final-leads.sql runs — probe first so the whole leads
  // list doesn't 503 in the meantime.
  let hasFinalFlag = true;
  try {
    const probe = await getPool().query(
      `SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'clients' AND column_name = 'is_final'
       LIMIT 1`
    );
    hasFinalFlag = (probe.rowCount ?? 0) > 0;
  } catch {
    hasFinalFlag = false;
  }
  const finalSelect = hasFinalFlag ? 'c.is_final,' : 'false AS is_final,';
  const result = await getPool().query<{
    id: string;
    name: string;
    email: string;
    phone: string;
    company: string | null;
    message: string | null;
    region: string;
    source: string;
    status: string;
    priority: string;
    estimated_value: number;
    probability: number;
    expected_close_date: string | null;
    is_final: boolean | null;
    created_at: string | Date;
    updated_at: string | Date;
    deleted_at: string | Date | null;
    assigned_email: string | null;
  }>(
    `SELECT c.id::text, c.name, c.email, c.phone, c.company, c.message, c.region,
            c.source, c.status, c.priority, c.estimated_value, c.probability,
            c.expected_close_date, ${finalSelect} c.created_at, c.updated_at, c.deleted_at,
            u.email AS assigned_email
     FROM public.clients c
     LEFT JOIN public.users u ON u.id = c.assigned_to`
  );
  const remoteStaff = await listSupabaseStaff();
  syncSupabaseStaffToSqlite(remoteStaff);

  const localLeadIds: number[] = [];
  for (const row of result.rows) {
    const match = row.id.match(/^c0000000-0000-4000-8000-([0-9a-fA-F]{12})$/);
    if (!match) continue;
    const leadId = Number.parseInt(match[1], 16);
    if (!Number.isSafeInteger(leadId) || leadId <= 0) continue;
    localLeadIds.push(leadId);
    const user = row.assigned_email
      ? queryOne<{ id: number }>('SELECT id FROM users WHERE lower(email) = lower(?)', [row.assigned_email])
      : null;
    const createdAt = row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at;
    const updatedAt = row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at;
    const deletedAt = row.deleted_at instanceof Date ? row.deleted_at.toISOString() : row.deleted_at;
    runQuery(
      `INSERT INTO leads
         (id, name, email, phone, company, message, region, source, status, assigned_to,
          priority, estimated_value, probability, expected_close_date, is_final, deleted_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name, email = excluded.email, phone = excluded.phone,
         company = excluded.company, message = excluded.message, region = excluded.region,
         source = excluded.source, status = excluded.status, assigned_to = excluded.assigned_to,
         priority = excluded.priority, estimated_value = excluded.estimated_value,
         probability = excluded.probability, expected_close_date = excluded.expected_close_date,
         is_final = excluded.is_final,
         deleted_at = excluded.deleted_at, created_at = excluded.created_at,
         updated_at = excluded.updated_at`,
      [
        leadId,
        row.name,
        row.email,
        row.phone,
        row.company,
        row.message,
        row.region,
        row.source,
        row.status,
        user?.id ?? null,
        row.priority,
        row.estimated_value,
        row.probability,
        row.expected_close_date,
        row.is_final ? 1 : 0,
        deletedAt,
        createdAt,
        updatedAt,
      ]
    );
  }

  const remoteCoAssignments = await getPool().query<{
    lead_id: string;
    email: string;
  }>(
    `SELECT ca.lead_id::text, u.email
     FROM public.lead_co_assignments ca
     JOIN public.users u ON u.auth_user_id = ca.user_id
     WHERE u.role IN ('admin', 'employee') AND u.is_active`
  );
  const remoteRequirements = await getPool().query<{
    lead_id: string;
    checklist_id: number;
    label: string;
  }>(
    `SELECT lead_id::text, checklist_id, label
     FROM public.lead_requirements`
  );
  const remoteSuppressions = await getPool().query<{
    sheet_row_id: string | null;
    lead_name: string;
    lead_id: string | null;
    deleted_by: string | null;
  }>(
    `SELECT sheet_row_id, lead_name, lead_id::text, deleted_by
     FROM public.lead_suppressions`
  );
  if (localLeadIds.length) {
    const placeholders = localLeadIds.map(() => '?').join(', ');
    runQuery(`DELETE FROM lead_co_assignments WHERE lead_id IN (${placeholders})`, localLeadIds);
    runQuery(`DELETE FROM lead_requirements WHERE lead_id IN (${placeholders})`, localLeadIds);
  }
  for (const assignment of remoteCoAssignments.rows) {
    const match = assignment.lead_id.match(/^c0000000-0000-4000-8000-([0-9a-fA-F]{12})$/);
    if (!match) continue;
    const leadId = Number.parseInt(match[1], 16);
    const user = queryOne<{ id: number }>(
      'SELECT id FROM users WHERE lower(email) = lower(?)',
      [assignment.email]
    );
    if (user && localLeadIds.includes(leadId)) {
      runQuery(
        'INSERT OR IGNORE INTO lead_co_assignments (lead_id, user_id) VALUES (?, ?)',
        [leadId, user.id]
      );
    }
  }
  for (const requirement of remoteRequirements.rows) {
    const match = requirement.lead_id.match(/^c0000000-0000-4000-8000-([0-9a-fA-F]{12})$/);
    if (!match) continue;
    const leadId = Number.parseInt(match[1], 16);
    if (localLeadIds.includes(leadId)) {
      runQuery(
        `INSERT OR IGNORE INTO lead_requirements (lead_id, checklist_id, label)
         VALUES (?, ?, ?)`,
        [leadId, requirement.checklist_id, requirement.label]
      );
    }
  }
  for (const suppression of remoteSuppressions.rows) {
    let localLeadId: number | null = null;
    const match = suppression.lead_id?.match(/^c0000000-0000-4000-8000-([0-9a-fA-F]{12})$/);
    if (match) {
      const id = Number.parseInt(match[1], 16);
      if (Number.isSafeInteger(id) && id > 0) localLeadId = id;
    }
    runQuery(
      `INSERT INTO lead_suppressions (sheet_row_id, lead_name, lead_id, deleted_by)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (LOWER(TRIM(lead_name))) DO UPDATE SET
         sheet_row_id = COALESCE(excluded.sheet_row_id, lead_suppressions.sheet_row_id),
         lead_id = COALESCE(excluded.lead_id, lead_suppressions.lead_id),
         deleted_by = excluded.deleted_by`,
      [suppression.sheet_row_id, suppression.lead_name, localLeadId, suppression.deleted_by]
    );
  }
}

export type SupabaseClientFormField = {
  id: string;
  label: string;
  type: string;
  required: boolean;
  placeholder: string | null;
  options: string | null;
  enabled: boolean;
  sort_order: number;
  created_at: string | Date;
};

export function supabaseClientFormFieldLocalId(remoteId: string): number {
  const suffix = remoteId.replace(/-/g, '').slice(-12);
  const id = Number.parseInt(suffix, 16);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error(`Cannot map Supabase form-field id to a local id: ${remoteId}`);
  }
  return id;
}

function remoteFormFieldId(localId: number): string {
  if (!Number.isSafeInteger(localId) || localId <= 0 || localId >= 2 ** 48) {
    throw new Error(`Invalid local form-field id: ${localId}`);
  }
  return localId.toString(16).padStart(12, '0');
}

function mappedRemoteFormFieldUuid(localId: number): string | null {
  return (
    queryOne<{ remote_id: string }>(
      `SELECT remote_id FROM supabase_sync_ids WHERE entity = 'client_form_field' AND local_id = ?`,
      [localId]
    )?.remote_id ?? null
  );
}

async function listSupabaseClientFormFieldsWithClient(
  client: Pick<PoolClient, 'query'>
): Promise<SupabaseClientFormField[]> {
  const result = await client.query<SupabaseClientFormField>(
    `SELECT id::text, label, type, required, placeholder, options, enabled,
            sort_order, created_at
     FROM public.client_form_fields
     ORDER BY sort_order ASC, created_at ASC, id ASC`
  );
  return result.rows;
}

export async function listSupabaseClientFormFields(): Promise<SupabaseClientFormField[]> {
  return listSupabaseClientFormFieldsWithClient(getPool());
}

export function syncSupabaseClientFormFieldsToSqlite(fields: SupabaseClientFormField[]): void {
  const mapped = fields.map((field) => ({
    ...field,
    localId: supabaseClientFormFieldLocalId(field.id),
  }));
  if (new Set(mapped.map((field) => field.localId)).size !== mapped.length) {
    throw new Error('Supabase form-field ids could not be mapped uniquely to local ids.');
  }
  withDbTransaction(() => {
    const incomingIds = mapped.map((field) => field.localId);
    if (incomingIds.length === 0) {
      runQuery('DELETE FROM client_form_fields');
      runQuery(`DELETE FROM supabase_sync_ids WHERE entity = 'client_form_field'`);
      return;
    }

    const placeholders = incomingIds.map(() => '?').join(', ');
    runQuery(`DELETE FROM client_form_fields WHERE id NOT IN (${placeholders})`, incomingIds);
    runQuery(
      `DELETE FROM supabase_sync_ids WHERE entity = 'client_form_field' AND local_id NOT IN (${placeholders})`,
      incomingIds
    );

    for (const field of mapped) {
      const createdAt =
        field.created_at instanceof Date ? field.created_at.toISOString() : field.created_at;
      runQuery(
        `INSERT INTO client_form_fields
           (id, label, type, required, placeholder, options, enabled, sort_order, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           label = excluded.label,
           type = excluded.type,
           required = excluded.required,
           placeholder = excluded.placeholder,
           options = excluded.options,
           enabled = excluded.enabled,
           sort_order = excluded.sort_order,
           created_at = excluded.created_at`,
        [
          field.localId,
          field.label,
          field.type,
          field.required ? 1 : 0,
          field.placeholder,
          field.options,
          field.enabled ? 1 : 0,
          field.sort_order,
          createdAt,
        ]
      );
      runQuery(
        `DELETE FROM supabase_sync_ids
         WHERE entity = 'client_form_field' AND remote_id = ? AND local_id <> ?`,
        [field.id, field.localId]
      );
      runQuery(
        `INSERT INTO supabase_sync_ids (entity, local_id, remote_id)
         VALUES ('client_form_field', ?, ?)
         ON CONFLICT(entity, local_id) DO UPDATE SET remote_id = excluded.remote_id`,
        [field.localId, field.id]
      );
    }
  });
}

export async function createSupabaseClientFormField(input: {
  label: string;
  type: string;
  required: boolean;
  placeholder: string | null;
  options: string | null;
  enabled: boolean;
  sort_order?: number;
}): Promise<{ localId: number; fields: SupabaseClientFormField[] }> {
  return withSupabaseTransaction(async (client) => {
    const orderRes = await client.query<{ next_order: number }>(
      `SELECT COALESCE(MAX(sort_order), 0) + 1 AS next_order FROM public.client_form_fields`
    );
    const nextOrder = Number(orderRes.rows[0]?.next_order || 1);
    const result = await client.query<{ id: string }>(
      `INSERT INTO public.client_form_fields
         (label, type, required, placeholder, options, enabled, sort_order)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id::text`,
      [
        input.label,
        input.type,
        input.required,
        input.placeholder,
        input.options,
        input.enabled,
        nextOrder,
      ]
    );
    const localId = supabaseClientFormFieldLocalId(result.rows[0].id);
    const fields = await listSupabaseClientFormFieldsWithClient(client);
    return { localId, fields };
  });
}

export async function updateSupabaseClientFormField(
  localId: number,
  changes: {
    label?: string;
    type?: string;
    required?: boolean;
    placeholder?: string | null;
    options?: string | null;
    enabled?: boolean;
  }
): Promise<SupabaseClientFormField[]> {
  return withSupabaseTransaction(async (client) => {
    const assignments: string[] = [];
    const values: unknown[] = [];
    for (const [key, value] of Object.entries(changes)) {
      if (value === undefined) continue;
      values.push(value);
      assignments.push(`${key} = $${values.length}`);
    }
    if (!assignments.length) {
      return listSupabaseClientFormFieldsWithClient(client);
    }

    const mappedUuid = mappedRemoteFormFieldUuid(localId);
    let result;
    if (mappedUuid) {
      values.push(mappedUuid);
      result = await client.query(
        `UPDATE public.client_form_fields
         SET ${assignments.join(', ')}
         WHERE id = $${values.length}::uuid`,
        values
      );
    } else {
      values.push(remoteFormFieldId(localId));
      result = await client.query(
        `UPDATE public.client_form_fields
         SET ${assignments.join(', ')}
         WHERE right(replace(id::text, '-', ''), 12) = $${values.length}`,
        values
      );
    }
    if (!result.rowCount) {
      throw new SupabaseNotFoundError('Form field is not present in Supabase.');
    }
    return listSupabaseClientFormFieldsWithClient(client);
  });
}

export async function deleteSupabaseClientFormField(
  localId: number
): Promise<SupabaseClientFormField[]> {
  return withSupabaseTransaction(async (client) => {
    const mappedUuid = mappedRemoteFormFieldUuid(localId);
    const result = mappedUuid
      ? await client.query(
          `DELETE FROM public.client_form_fields WHERE id = $1::uuid`,
          [mappedUuid]
        )
      : await client.query(
          `DELETE FROM public.client_form_fields
           WHERE right(replace(id::text, '-', ''), 12) = $1`,
          [remoteFormFieldId(localId)]
        );
    if (!result.rowCount) {
      throw new SupabaseNotFoundError('Form field is not present in Supabase.');
    }
    await client.query(`
      WITH ranked AS (
        SELECT id, ROW_NUMBER() OVER (ORDER BY sort_order ASC, created_at ASC, id ASC) AS rn
        FROM public.client_form_fields
      )
      UPDATE public.client_form_fields f
      SET sort_order = ranked.rn
      FROM ranked
      WHERE f.id = ranked.id AND f.sort_order IS DISTINCT FROM ranked.rn
    `);
    return listSupabaseClientFormFieldsWithClient(client);
  });
}

export async function reorderSupabaseClientFormFields(
  localIds: number[]
): Promise<SupabaseClientFormField[]> {
  if (localIds.some((id) => !Number.isSafeInteger(id) || id <= 0 || id >= 2 ** 48)) {
    throw new SupabaseConflictError('Invalid form field id in reorder request.');
  }
  if (new Set(localIds).size !== localIds.length) {
    throw new SupabaseConflictError('Duplicate form field ids in reorder request.');
  }
  return withSupabaseTransaction(async (client) => {
    const existing = await client.query<{ id: string }>(
      `SELECT id::text FROM public.client_form_fields
       ORDER BY sort_order ASC, created_at ASC, id ASC
       FOR UPDATE`
    );
    const uuidByLocalId = new Map<number, string>();
    for (const row of existing.rows) {
      uuidByLocalId.set(supabaseClientFormFieldLocalId(row.id), row.id);
    }
    if (
      localIds.length !== uuidByLocalId.size ||
      localIds.some((id) => !uuidByLocalId.has(id))
    ) {
      throw new SupabaseConflictError(
        'Form fields changed concurrently; please refresh and try again.'
      );
    }
    for (let index = 0; index < localIds.length; index += 1) {
      const uuid = uuidByLocalId.get(localIds[index])!;
      await client.query(
        `UPDATE public.client_form_fields SET sort_order = $1 WHERE id = $2::uuid`,
        [index + 1, uuid]
      );
    }
    return listSupabaseClientFormFieldsWithClient(client);
  });
}

async function supabaseUserIdForEmail(email: string): Promise<string> {
  const result = await getPool().query<{ id: string }>(
    `SELECT id::text FROM public.users
     WHERE lower(email) = lower($1) AND role IN ('admin', 'employee') AND is_active
     LIMIT 1`,
    [email]
  );
  if (!result.rowCount) throw new Error(`Active Supabase staff member not found: ${email}`);
  return result.rows[0].id;
}

export async function syncWebsiteTypeAssignmentsToSupabase(
  assignments: Array<{ checklist_id: number; user_ids: number[] }>,
  _checklist?: Array<{ id: number; label: string; enabled: boolean | number; sort_order: number }>
): Promise<void> {
  await withSupabaseTransaction(async (client) => {
    const admins = await client.query<{ id: string }>(
      `SELECT id::text FROM public.users
       WHERE role = 'admin' AND is_active ORDER BY email LIMIT 1`
    );
    if (!admins.rowCount) throw new Error('An active Supabase admin is required for routing.');

    const existingTypes = await client.query<{ id: number }>(
      'SELECT id FROM public.website_checklist'
    );
    const liveTypeIds = new Set(existingTypes.rows.map((r: { id: number }) => r.id));

    for (const assignment of assignments) {
      if (!liveTypeIds.has(assignment.checklist_id)) {
        continue;
      }
      const emails = assignment.user_ids
        .map((id) => queryOne<{ email: string }>('SELECT email FROM users WHERE id = ?', [id])?.email)
        .filter((email): email is string => Boolean(email));
      const userIds = await Promise.all(emails.map(supabaseUserIdForEmail));
      const picked = new Set(userIds);
      const hasAdmin = await client.query<{ id: string }>(
        `SELECT id::text FROM public.users
         WHERE id = ANY($1::uuid[]) AND role = 'admin' AND is_active LIMIT 1`,
        [[...picked]]
      );
      if (!hasAdmin.rowCount) picked.add(admins.rows[0].id);

      await client.query(
        'DELETE FROM public.website_type_assignments WHERE checklist_id = $1',
        [assignment.checklist_id]
      );
      for (const userId of picked) {
        await client.query(
          `INSERT INTO public.website_type_assignments (checklist_id, user_id)
           VALUES ($1, $2) ON CONFLICT (checklist_id, user_id) DO NOTHING`,
          [assignment.checklist_id, userId]
        );
      }
    }
  });
}

export async function listSupabaseWebsiteTypeAssignments(): Promise<
  Array<{ checklist_id: number; email: string }>
> {
  const result = await getPool().query<{ checklist_id: number; email: string }>(
    `SELECT a.checklist_id, u.email
     FROM public.website_type_assignments a
     JOIN public.users u ON u.id = a.user_id
     WHERE u.role IN ('admin', 'employee') AND u.is_active`
  );
  return result.rows;
}

export async function listSupabaseWebsiteChecklist(): Promise<
  Array<{ id: number; label: string; enabled: boolean; sort_order: number }>
> {
  const result = await getPool().query<{
    id: number;
    label: string;
    enabled: boolean;
    sort_order: number;
  }>(
    `SELECT id, label, enabled, sort_order
     FROM public.website_checklist
     ORDER BY sort_order ASC, id ASC`
  );
  return result.rows;
}

export function syncSupabaseWebsiteChecklistToSqlite(
  checklist: Array<{ id: number; label: string; enabled: boolean; sort_order: number }>
): void {
  withDbTransaction(() => {
    const ids = checklist.map((type) => type.id);
    const localTypes = queryAll<{ id: number }>('SELECT id FROM website_checklist');
    for (const local of localTypes) {
      if (ids.includes(local.id)) continue;
      runQuery('DELETE FROM website_type_assignments WHERE checklist_id = ?', [local.id]);
      runQuery('DELETE FROM lead_requirements WHERE checklist_id = ?', [local.id]);
      runQuery('DELETE FROM website_checklist WHERE id = ?', [local.id]);
    }
    for (const type of checklist) {
      runQuery(
        `INSERT INTO website_checklist (id, label, enabled, sort_order)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           label = excluded.label,
           enabled = excluded.enabled,
           sort_order = excluded.sort_order`,
        [type.id, type.label, type.enabled ? 1 : 0, type.sort_order]
      );
    }
  });
}

export async function createSupabaseWebsiteChecklist(input: {
  label: string;
  enabled: boolean;
  sort_order?: number;
}): Promise<number> {
  return withSupabaseTransaction(async (client) => {
    const orderRes = await client.query<{ next_order: number }>(
      `SELECT COALESCE(MAX(sort_order), 0) + 1 AS next_order FROM public.website_checklist`
    );
    const nextOrder = Number(orderRes.rows[0]?.next_order || 1);
    const result = await client.query<{ id: number }>(
      `INSERT INTO public.website_checklist (label, enabled, sort_order)
       VALUES ($1, $2, $3) RETURNING id`,
      [input.label, input.enabled, nextOrder]
    );
    return result.rows[0].id;
  });
}

export async function updateSupabaseWebsiteChecklist(input: {
  id: number;
  label?: string;
  enabled?: boolean;
}): Promise<void> {
  const values: unknown[] = [input.id];
  const updates: string[] = [];
  if (input.label !== undefined) {
    values.push(input.label);
    updates.push(`label = $${values.length}`);
  }
  if (input.enabled !== undefined) {
    values.push(input.enabled);
    updates.push(`enabled = $${values.length}`);
  }
  if (!updates.length) return;
  const result = await getPool().query(
    `UPDATE public.website_checklist SET ${updates.join(', ')} WHERE id = $1`,
    values
  );
  if (!result.rowCount) {
    throw new SupabaseNotFoundError('Website type is not present in Supabase.');
  }
}

export async function deleteSupabaseWebsiteChecklist(
  id: number
): Promise<Array<{ id: number; label: string; enabled: boolean; sort_order: number }>> {
  return withSupabaseTransaction(async (client) => {
    const result = await client.query(
      'DELETE FROM public.website_checklist WHERE id = $1',
      [id]
    );
    if (!result.rowCount) {
      throw new SupabaseNotFoundError('Website type is not present in Supabase.');
    }
    await client.query(`
      WITH ranked AS (
        SELECT id, ROW_NUMBER() OVER (ORDER BY sort_order ASC, id ASC) AS rn
        FROM public.website_checklist
      )
      UPDATE public.website_checklist w
      SET sort_order = ranked.rn
      FROM ranked
      WHERE w.id = ranked.id AND w.sort_order IS DISTINCT FROM ranked.rn
    `);
    const remaining = await client.query<{
      id: number;
      label: string;
      enabled: boolean;
      sort_order: number;
    }>(
      `SELECT id, label, enabled, sort_order
       FROM public.website_checklist
       ORDER BY sort_order ASC, id ASC`
    );
    return remaining.rows;
  });
}

export async function reorderSupabaseWebsiteChecklist(ids: number[]): Promise<void> {
  if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
    throw new SupabaseConflictError('Invalid checklist id in reorder request.');
  }
  if (new Set(ids).size !== ids.length) {
    throw new SupabaseConflictError('Duplicate checklist ids in reorder request.');
  }
  await withSupabaseTransaction(async (client) => {
    const existing = await client.query<{ id: number }>(
      'SELECT id FROM public.website_checklist ORDER BY id FOR UPDATE'
    );
    const validIds = new Set(existing.rows.map((row: { id: number }) => row.id));
    if (ids.length !== validIds.size || ids.some((id) => !validIds.has(id))) {
      throw new SupabaseConflictError(
        'Checklist order must include every existing website type exactly once.'
      );
    }
    for (const [index, id] of ids.entries()) {
      await client.query(
        'UPDATE public.website_checklist SET sort_order = $1 WHERE id = $2',
        [index + 1, id]
      );
    }
  });
}

export async function ensureSupabaseAdminWebsiteTypeAssignments(
  _checklist?: Array<{ id: number; label: string; enabled: number; sort_order: number }>
): Promise<void> {
  await withSupabaseTransaction(async (client) => {
    const admin = await client.query<{ id: string }>(
      `SELECT id::text FROM public.users
       WHERE role = 'admin' AND is_active ORDER BY email LIMIT 1`
    );
    if (!admin.rowCount) throw new Error('An active Supabase admin is required for routing.');
    const liveTypes = await client.query<{ id: number }>(
      'SELECT id FROM public.website_checklist'
    );
    for (const type of liveTypes.rows) {
      const exists = await client.query(
        `SELECT 1 FROM public.website_type_assignments a
         JOIN public.users u ON u.id = a.user_id
         WHERE a.checklist_id = $1 AND u.role = 'admin' AND u.is_active LIMIT 1`,
        [type.id]
      );
      if (!exists.rowCount) {
        await client.query(
          `INSERT INTO public.website_type_assignments (checklist_id, user_id)
           VALUES ($1, $2) ON CONFLICT (checklist_id, user_id) DO NOTHING`,
          [type.id, admin.rows[0].id]
        );
      }
    }
  });
}

export async function syncAssignmentRulesToSupabase(): Promise<RemoteRule[]> {
  const result = await getPool().query<RemoteRule>(
    `SELECT r.id::text, r.field_name, r.field_value, r.assign_to_user_id::text,
            r.priority, r.is_active, u.name AS assign_to_name, u.email AS assign_to_email
     FROM public.assignment_rules r
     JOIN public.users u ON u.id = r.assign_to_user_id
     ORDER BY r.priority ASC, r.id ASC`
  );
  for (const rule of result.rows) {
    const user = queryOne<{ id: number }>(
      'SELECT id FROM users WHERE lower(email) = lower(?)',
      [rule.assign_to_email]
    );
    if (!user) continue;
    let localRule = queryOne<{ id: number }>(
      `SELECT id FROM assignment_rules
       WHERE field_name = ? AND field_value = ? AND assign_to_user_id = ?
       ORDER BY id LIMIT 1`,
      [rule.field_name, rule.field_value, user.id]
    );
    if (!localRule) {
      const inserted = runQuery(
        `INSERT INTO assignment_rules
           (field_name, field_value, assign_to_user_id, priority, is_active)
         VALUES (?, ?, ?, ?, ?)`,
        [rule.field_name, rule.field_value, user.id, rule.priority, rule.is_active ? 1 : 0]
      );
      localRule = { id: inserted.lastInsertRowid };
    } else {
      runQuery(
        `UPDATE assignment_rules SET priority = ?, is_active = ? WHERE id = ?`,
        [rule.priority, rule.is_active ? 1 : 0, localRule.id]
      );
    }
    runQuery(
      `INSERT INTO supabase_sync_ids (entity, local_id, remote_id)
       VALUES ('assignment_rule', ?, ?)
       ON CONFLICT(entity, local_id) DO UPDATE SET remote_id = excluded.remote_id`,
      [localRule.id, rule.id]
    );
  }
  const remoteIds = new Set(result.rows.map((rule) => rule.id));
  const localMappings = queryAll<{ local_id: number; remote_id: string }>(
    `SELECT local_id, remote_id FROM supabase_sync_ids WHERE entity = 'assignment_rule'`
  );
  for (const mapping of localMappings) {
    if (!remoteIds.has(mapping.remote_id)) {
      runQuery('DELETE FROM assignment_rules WHERE id = ?', [mapping.local_id]);
      runQuery(
        `DELETE FROM supabase_sync_ids WHERE entity = 'assignment_rule' AND local_id = ?`,
        [mapping.local_id]
      );
    }
  }
  runQuery(
    `DELETE FROM assignment_rules
     WHERE id NOT IN (
       SELECT local_id FROM supabase_sync_ids WHERE entity = 'assignment_rule'
     )`
  );
  return result.rows;
}

export async function saveSupabaseAssignmentRule(input: {
  localId?: number;
  field_name: string;
  field_value: string;
  assign_to_user_id: number;
  priority: number;
  is_active: boolean;
}): Promise<string> {
  const assignee = queryOne<{ email: string }>(
    'SELECT email FROM users WHERE id = ?',
    [input.assign_to_user_id]
  );
  if (!assignee) throw new Error('Assignee is not active staff.');
  const remoteUserId = await supabaseUserIdForEmail(assignee.email);
  if (input.localId === undefined) {
    const result = await getPool().query<{ id: string }>(
      `INSERT INTO public.assignment_rules
         (field_name, field_value, assign_to_user_id, priority, is_active)
       VALUES ($1, $2, $3, $4, $5) RETURNING id::text`,
      [input.field_name, input.field_value, remoteUserId, input.priority, input.is_active]
    );
    return result.rows[0].id;
  }
  const mapping = queryOne<{ remote_id: string }>(
    `SELECT remote_id FROM supabase_sync_ids WHERE entity = 'assignment_rule' AND local_id = ?`,
    [input.localId]
  );
  let remoteId = mapping?.remote_id;
  if (!remoteId) {
    const match = await getPool().query<{ id: string }>(
      `SELECT id::text FROM public.assignment_rules
       WHERE field_name = $1 AND field_value = $2
         AND assign_to_user_id = $3 AND priority = $4
       ORDER BY id LIMIT 1`,
      [input.field_name, input.field_value, remoteUserId, input.priority]
    );
    remoteId = match.rows[0]?.id;
  }
  if (!remoteId) throw new Error('Routing rule is missing from Supabase.');
  await getPool().query(
    `UPDATE public.assignment_rules SET field_name = $1, field_value = $2,
       assign_to_user_id = $3, priority = $4, is_active = $5 WHERE id = $6`,
    [input.field_name, input.field_value, remoteUserId, input.priority, input.is_active, remoteId]
  );
  runQuery(
    `INSERT INTO supabase_sync_ids (entity, local_id, remote_id)
     VALUES ('assignment_rule', ?, ?)
     ON CONFLICT(entity, local_id) DO UPDATE SET remote_id = excluded.remote_id`,
    [input.localId, remoteId]
  );
  return remoteId;
}

export async function deleteSupabaseAssignmentRule(localId: number): Promise<void> {
  const mapping = queryOne<{ remote_id: string }>(
    `SELECT remote_id FROM supabase_sync_ids WHERE entity = 'assignment_rule' AND local_id = ?`,
    [localId]
  );
  if (mapping) await getPool().query('DELETE FROM public.assignment_rules WHERE id = $1', [mapping.remote_id]);
}

export async function reorderSupabaseAssignmentRules(localIds: number[]): Promise<void> {
  await withSupabaseTransaction(async (client) => {
    for (let index = 0; index < localIds.length; index += 1) {
      const mapping = queryOne<{ remote_id: string }>(
        `SELECT remote_id FROM supabase_sync_ids WHERE entity = 'assignment_rule' AND local_id = ?`,
        [localIds[index]]
      );
      if (mapping) {
        await client.query('UPDATE public.assignment_rules SET priority = $1 WHERE id = $2', [
          index + 1,
          mapping.remote_id,
        ]);
      }
    }
  });
}
