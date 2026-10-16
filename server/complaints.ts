import { createHash, randomBytes } from 'crypto';
import {
  queryAll,
  queryOne,
  runQuery,
} from './db.js';
import type { UserPayload } from './auth.js';
import {
  getPool,
  supabasePersistenceEnabled,
  withSupabaseTransaction,
} from './supabaseStaffSync.js';
import { adminUserIds, flushNotificationMirrors, notifyUsers } from './notifications.js';

const leadUuid = (id: number) => `c0000000-0000-4000-8000-${id.toString(16).padStart(12, '0')}`;
const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');
const isUuid = (id: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id);

// ==========================================
// MESSAGE ATTACHMENTS
// ==========================================
// Attachments are stored inline on complaint_messages as a JSON list of
// { name, type, size, data } where `data` is a base64 data URL. Storing them
// inline keeps the feature working identically on the SQLite mirror and the
// Supabase tables without introducing an external file host. Both senders
// (staff reply + secure client link) are validated through the same helper.

export interface ComplaintAttachment {
  name: string;
  type: string;
  size: number;
  data: string;
}

/** Hard cap per attachment: 5 MB of raw file (≈6.7 MB base64-encoded). */
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
/** At most this many attachments may ride one message. */
export const MAX_ATTACHMENTS_PER_MESSAGE = 4;

const ATTACHMENT_MIME_ALLOWLIST = new Set([
  // Images (screenshots are the #1 use case).
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/svg+xml',
  // Documents.
  'application/pdf',
  'text/plain', 'text/csv', 'text/markdown', 'application/json',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  // Archives (log bundles).
  'application/zip', 'application/gzip', 'application/x-tar',
]);

const DATA_URL_RE = /^data:([a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+);base64,([A-Za-z0-9+/=]+)$/;

/**
 * Validates the `attachments` array from a request body. Returns a clean
 * list (possibly empty) for storage, or null when the payload is malformed
 * or exceeds the limits — callers map null to a 400 response.
 */
export function sanitizeAttachments(input: unknown): ComplaintAttachment[] | null {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input) || input.length > MAX_ATTACHMENTS_PER_MESSAGE) return null;
  const clean: ComplaintAttachment[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') return null;
    const att = raw as Record<string, unknown>;
    const name = typeof att.name === 'string' ? att.name.trim() : '';
    const type = typeof att.type === 'string' ? att.type.trim().toLowerCase() : '';
    const data = typeof att.data === 'string' ? att.data : '';
    if (!name || name.length > 255 || !ATTACHMENT_MIME_ALLOWLIST.has(type)) return null;
    const match = DATA_URL_RE.exec(data);
    // The declared MIME must match the data URL's; the payload must be valid
    // base64 of a permitted size. `size` from the client is advisory only —
    // recompute from the actual payload so it can't lie about the cap.
    if (!match || match[1].toLowerCase() !== type) return null;
    // ~3/4 of base64 length recovers the raw byte count.
    const size = Math.floor((match[2].length * 3) / 4);
    if (size <= 0 || size > MAX_ATTACHMENT_BYTES) return null;
    clean.push({ name, type, size, data });
  }
  return clean;
}

/** Re-parses the stored JSON column (SQLite TEXT / Supabase jsonb) safely. */
export function parseStoredAttachments(raw: unknown): ComplaintAttachment[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw as ComplaintAttachment[];
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as ComplaintAttachment[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

const localComplaintId = (id: string | number) => {
  if (typeof id === 'number') return id;
  const match = id.match(/^complaint-(\d+)$/);
  return match ? Number(match[1]) : null;
};

interface RemoteComplaintClient {
  lead_hex: string;
  name: string;
  email: string;
  company: string | null;
  assigned_email: string | null;
  assigned_to_name: string | null;
  complaint_id: string | null;
  complaint_status: 'Active' | 'Resolved' | null;
  last_activity: string | Date | null;
  unread_count: number;
  last_message: string | null;
  team_members: string[] | null;
}

interface RemoteComplaint {
  id: string;
  lead_uuid: string;
  status: 'Active' | 'Resolved';
  resolved_at: string | Date | null;
  reopened_count: number;
  created_at: string | Date;
  updated_at: string | Date;
  client_name: string;
  client_email: string;
  company: string | null;
  assigned_to_name: string | null;
  assigned_email: string | null;
  last_message: string | null;
  unread_count: number;
  team_members: string[] | null;
}

function leadIdFromUuid(id: string): number | null {
  const match = id.match(/^c0000000-0000-4000-8000-([0-9a-f]{12})$/i);
  if (!match) return null;
  const value = Number.parseInt(match[1], 16);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function canAccessLocalLead(user: UserPayload, leadId: number, assignedTo: number | null): boolean {
  if (user.role === 'admin' || assignedTo === user.id) return true;
  return Boolean(
    queryOne(
      'SELECT id FROM lead_co_assignments WHERE lead_id = ? AND user_id = ?',
      [leadId, user.id]
    )
  );
}

function localComplaintForUser(user: UserPayload, complaintId: number) {
  const complaint = queryOne<{
    id: number;
    lead_id: number;
    assigned_to: number | null;
    status: 'Active' | 'Resolved';
  }>(
    `SELECT c.id, c.lead_id, l.assigned_to, c.status
     FROM complaints c JOIN leads l ON l.id = c.lead_id
     WHERE c.id = ? AND l.deleted_at IS NULL`,
    [complaintId]
  );
  if (!complaint || !canAccessLocalLead(user, complaint.lead_id, complaint.assigned_to)) return null;
  runQuery('UPDATE complaints SET assigned_to = ? WHERE id = ?', [
    complaint.assigned_to,
    complaint.id,
  ]);
  return complaint;
}

async function remoteStaff(user: UserPayload) {
  const result = await getPool().query<{
    id: string;
    auth_user_id: string | null;
    role: string;
  }>(
    `SELECT id::text, auth_user_id::text, role
     FROM public.users
     WHERE lower(email) = lower($1) AND role IN ('admin', 'employee') AND is_active
     LIMIT 1`,
    [user.email]
  );
  if (!result.rowCount || result.rows[0].role !== user.role) {
    throw new Error('The current staff account is not active.');
  }
  return result.rows[0];
}

async function assertRemoteLeadAccess(user: UserPayload, id: number) {
  const staff = await remoteStaff(user);
  const result = await getPool().query<{
    id: string;
    assigned_to: string | null;
    name: string;
  }>(
    `SELECT c.id::text, c.assigned_to::text, c.name
     FROM public.clients c
     WHERE c.id = $1 AND c.deleted_at IS NULL
       AND (
         $2::boolean
         OR c.assigned_to = $3::uuid
         OR EXISTS (
           SELECT 1 FROM public.lead_co_assignments ca
           WHERE ca.lead_id = c.id AND ca.user_id = $4::uuid
         )
       )`,
    [leadUuid(id), staff.role === 'admin', staff.id, staff.auth_user_id]
  );
  if (!result.rowCount) return null;
  return { staff, lead: result.rows[0] };
}

export async function listComplaintClients(user: UserPayload) {
  if (supabasePersistenceEnabled()) {
    const staff = await remoteStaff(user);
    const result = await getPool().query<RemoteComplaintClient>(
      `SELECT right(c.id::text, 12) AS lead_hex, c.name, c.email, c.company,
              u.email AS assigned_email, u.name AS assigned_to_name,
              ARRAY(
                SELECT DISTINCT team.name
                FROM public.users team
                WHERE team.role IN ('admin', 'employee')
                  AND (team.id = c.assigned_to OR team.auth_user_id IN (
                    SELECT ca.user_id FROM public.lead_co_assignments ca WHERE ca.lead_id = c.id
                  ))
                ORDER BY team.name
              ) AS team_members,
              co.id::text AS complaint_id, co.status AS complaint_status,
              co.updated_at AS last_activity,
              (SELECT count(*)::int FROM public.complaint_messages cm
               WHERE cm.complaint_id = co.id AND cm.sender_type = 'client'
                 AND NOT cm.read_by_staff) AS unread_count,
              (SELECT cm.body FROM public.complaint_messages cm
               WHERE cm.complaint_id = co.id ORDER BY cm.created_at DESC LIMIT 1) AS last_message
       FROM public.clients c
       LEFT JOIN public.users u ON u.id = c.assigned_to
       LEFT JOIN public.complaints co ON co.lead_id = c.id
       WHERE c.deleted_at IS NULL
         AND ($1::boolean OR c.assigned_to = $2::uuid OR EXISTS (
           SELECT 1 FROM public.lead_co_assignments ca
           WHERE ca.lead_id = c.id AND ca.user_id = $3::uuid
         ))
       ORDER BY co.updated_at DESC NULLS LAST, c.created_at DESC`,
      [staff.role === 'admin', staff.id, staff.auth_user_id]
    );
    return result.rows.flatMap((row) => {
      const leadId = Number.parseInt(String(row.lead_hex), 16);
      const assigned = row.assigned_email
        ? queryOne<{ id: number }>(
            'SELECT id FROM users WHERE lower(email) = lower(?)',
            [row.assigned_email]
          )
        : null;
      return Number.isSafeInteger(leadId) && leadId > 0
        ? [{ ...row, lead_id: leadId, assigned_to: assigned?.id ?? null }]
        : [];
    });
  }

  const params: unknown[] = [];
  let access = '';
  if (user.role !== 'admin') {
    access =
      ' AND (l.assigned_to = ? OR EXISTS (SELECT 1 FROM lead_co_assignments ca WHERE ca.lead_id = l.id AND ca.user_id = ?))';
    params.push(user.id, user.id);
  }
  return queryAll<Record<string, unknown> & { team_members: string | null }>(
    `SELECT l.id AS lead_id, l.name, l.email, l.company, l.assigned_to,
            u.name AS assigned_to_name, u.email AS assigned_email,
            (SELECT GROUP_CONCAT(team.name, char(10)) FROM users team
             WHERE team.role IN ('admin', 'employee')
               AND (team.id = l.assigned_to OR team.id IN (
                 SELECT ca.user_id FROM lead_co_assignments ca WHERE ca.lead_id = l.id
               ))) AS team_members,
            CASE WHEN c.id IS NOT NULL THEN 'complaint-' || c.id END AS complaint_id,
            c.status AS complaint_status, c.updated_at AS last_activity,
            (SELECT COUNT(*) FROM complaint_messages cm
             WHERE cm.complaint_id = c.id AND cm.sender_type = 'client'
               AND cm.read_by_staff = 0) AS unread_count,
            (SELECT cm.body FROM complaint_messages cm
             WHERE cm.complaint_id = c.id ORDER BY cm.created_at DESC LIMIT 1) AS last_message
     FROM leads l
     LEFT JOIN users u ON u.id = l.assigned_to
     LEFT JOIN complaints c ON c.lead_id = l.id
     WHERE l.deleted_at IS NULL${access}
     ORDER BY COALESCE(c.updated_at, l.created_at) DESC`,
    params
  ).map((row) => ({
    ...row,
    team_members: row.team_members ? row.team_members.split('\n') : [],
  }));
}

export async function listComplaints(user: UserPayload, status: 'Active' | 'Resolved') {
  if (supabasePersistenceEnabled()) {
    const staff = await remoteStaff(user);
    const result = await getPool().query<RemoteComplaint>(
      `SELECT co.id::text AS id, co.lead_id::text AS lead_uuid,
              co.status, co.assigned_to::text AS assigned_to,
              co.resolved_at, co.reopened_count, co.created_at, co.updated_at,
              l.name AS client_name, l.email AS client_email, l.company,
              u.name AS assigned_to_name, u.email AS assigned_email,
              ARRAY(
                SELECT DISTINCT team.name
                FROM public.users team
                WHERE team.role IN ('admin', 'employee')
                  AND (team.id = l.assigned_to OR team.auth_user_id IN (
                    SELECT ca.user_id FROM public.lead_co_assignments ca WHERE ca.lead_id = l.id
                  ))
                ORDER BY team.name
              ) AS team_members,
              (SELECT cm.body FROM public.complaint_messages cm
               WHERE cm.complaint_id = co.id ORDER BY cm.created_at DESC LIMIT 1) AS last_message,
              (SELECT count(*)::int FROM public.complaint_messages cm
               WHERE cm.complaint_id = co.id AND cm.sender_type = 'client'
                 AND NOT cm.read_by_staff) AS unread_count
       FROM public.complaints co
       JOIN public.clients l ON l.id = co.lead_id
       LEFT JOIN public.users u ON u.id = l.assigned_to
       WHERE co.status = $1 AND l.deleted_at IS NULL
         AND ($2::boolean OR l.assigned_to = $3::uuid OR EXISTS (
           SELECT 1 FROM public.lead_co_assignments ca
           WHERE ca.lead_id = l.id AND ca.user_id = $4::uuid
         ))
       ORDER BY co.updated_at DESC`,
      [status, staff.role === 'admin', staff.id, staff.auth_user_id]
    );
    return result.rows.flatMap((row) => {
      const leadId = leadIdFromUuid(row.lead_uuid);
      const assigned = row.assigned_email
        ? queryOne<{ id: number }>(
            'SELECT id FROM users WHERE lower(email) = lower(?)',
            [row.assigned_email]
          )
        : null;
      return leadId === null ? [] : [{ ...row, lead_id: leadId, assigned_to: assigned?.id ?? null }];
    });
  }

  const params: unknown[] = [status];
  let access = '';
  if (user.role !== 'admin') {
    access =
      ' AND (l.assigned_to = ? OR EXISTS (SELECT 1 FROM lead_co_assignments ca WHERE ca.lead_id = l.id AND ca.user_id = ?))';
    params.push(user.id, user.id);
  }
  return queryAll<Record<string, unknown> & { team_members: string | null }>(
    `SELECT 'complaint-' || c.id AS id, c.lead_id, c.status, c.assigned_to,
            c.resolved_at, c.reopened_count, c.created_at, c.updated_at,
            l.name AS client_name, l.email AS client_email, l.company,
            u.name AS assigned_to_name,
            (SELECT GROUP_CONCAT(team.name, char(10)) FROM users team
             WHERE team.role IN ('admin', 'employee')
               AND (team.id = l.assigned_to OR team.id IN (
                 SELECT ca.user_id FROM lead_co_assignments ca WHERE ca.lead_id = l.id
               ))) AS team_members,
            (SELECT cm.body FROM complaint_messages cm
             WHERE cm.complaint_id = c.id ORDER BY cm.created_at DESC LIMIT 1) AS last_message,
            (SELECT COUNT(*) FROM complaint_messages cm
             WHERE cm.complaint_id = c.id AND cm.sender_type = 'client'
               AND cm.read_by_staff = 0) AS unread_count
     FROM complaints c
     JOIN leads l ON l.id = c.lead_id
     LEFT JOIN users u ON u.id = l.assigned_to
     WHERE c.status = ? AND l.deleted_at IS NULL${access}
     ORDER BY c.updated_at DESC`,
    params
  ).map((row) => ({
    ...row,
    team_members: row.team_members ? row.team_members.split('\n') : [],
  }));
}

export async function openComplaint(user: UserPayload, leadId: number) {
  if (supabasePersistenceEnabled()) {
    const permitted = await assertRemoteLeadAccess(user, leadId);
    if (!permitted) return null;
    return withSupabaseTransaction(async (client) => {
      const complaint = await client.query<{ id: string; status: string }>(
        `INSERT INTO public.complaints (lead_id, assigned_to)
         VALUES ($1, $2)
         ON CONFLICT (lead_id) DO NOTHING
         RETURNING id::text, status`,
        [leadUuid(leadId), permitted.lead.assigned_to]
      );
      let item = complaint.rows[0];
      let created = Boolean(item);
      if (!item) {
        const existing = await client.query<{ id: string; status: string }>(
          `SELECT id::text, status FROM public.complaints WHERE lead_id = $1`,
          [leadUuid(leadId)]
        );
        item = existing.rows[0];
      }
      let clientToken: string | null = null;
      if (created) {
        clientToken = randomBytes(32).toString('base64url');
        await client.query(
          `UPDATE public.complaints SET client_access_token_hash = $1 WHERE id = $2`,
          [tokenHash(clientToken), item.id]
        );
        // Audit trail: record who opened this complaint and when.
        await client.query(
          `INSERT INTO public.complaint_events
             (complaint_id, event_type, actor_type, actor_user_id, to_status, note)
           VALUES ($1, 'opened', 'staff', $2, 'Active', 'Complaint opened.')`,
          [item.id, permitted.staff.id]
        );
      }
      return { id: item.id, status: item.status, created, clientToken };
    });
  }

  const lead = queryOne<{ id: number; assigned_to: number | null }>(
    'SELECT id, assigned_to FROM leads WHERE id = ? AND deleted_at IS NULL',
    [leadId]
  );
  if (!lead || !canAccessLocalLead(user, leadId, lead.assigned_to)) return null;
  const existing = queryOne<{ id: number; status: string }>(
    'SELECT id, status FROM complaints WHERE lead_id = ?',
    [leadId]
  );
  if (existing) {
    runQuery('UPDATE complaints SET assigned_to = ? WHERE id = ?', [lead.assigned_to, existing.id]);
    return { id: `complaint-${existing.id}`, status: existing.status, created: false, clientToken: null };
  }
  const clientToken = randomBytes(32).toString('base64url');
  const result = runQuery(
    `INSERT INTO complaints (lead_id, assigned_to, client_access_token_hash)
     VALUES (?, ?, ?)`,
    [leadId, lead.assigned_to, tokenHash(clientToken)]
  );
  // Audit trail: record who opened this complaint and when.
  runQuery(
    `INSERT INTO complaint_events
       (complaint_id, event_type, actor_type, actor_user_id, to_status, note)
     VALUES (?, 'opened', 'staff', ?, 'Active', 'Complaint opened.')`,
    [result.lastInsertRowid, user.id]
  );
  return {
    id: `complaint-${result.lastInsertRowid}`,
    status: 'Active',
    created: true,
    clientToken,
  };
}

export async function rotateComplaintLink(user: UserPayload, id: string) {
  if (supabasePersistenceEnabled() && !isUuid(id)) return null;
  const clientToken = randomBytes(32).toString('base64url');
  if (supabasePersistenceEnabled()) {
    const staff = await remoteStaff(user);
    const result = await getPool().query(
      `UPDATE public.complaints co
       SET client_access_token_hash = $1
       FROM public.clients l
       WHERE co.id = $2::uuid AND l.id = co.lead_id AND l.deleted_at IS NULL
         AND ($3::boolean OR l.assigned_to = $4::uuid OR EXISTS (
           SELECT 1 FROM public.lead_co_assignments ca
           WHERE ca.lead_id = l.id AND ca.user_id = $5::uuid
         ))`,
      [tokenHash(clientToken), id, staff.role === 'admin', staff.id, staff.auth_user_id]
    );
    return result.rowCount ? clientToken : null;
  }
  const localId = localComplaintId(id);
  if (!localId || !localComplaintForUser(user, localId)) return null;
  runQuery('UPDATE complaints SET client_access_token_hash = ? WHERE id = ?', [
    tokenHash(clientToken),
    localId,
  ]);
  return clientToken;
}

/**
 * Resolves the CRM context needed to send a complaint chat invitation email:
 * the client's email address as stored on their lead record, plus their name
 * and company for personalization. Access rules mirror rotateComplaintLink —
 * admins may invite on any complaint, staff only on clients they own/co-own.
 *
 * Returns null when the complaint is missing or the actor has no access.
 * `clientEmail` may be an empty string when the lead has no saved address;
 * the caller decides how to surface that to the employee.
 */
export async function getComplaintInviteContext(user: UserPayload, id: string) {
  if (supabasePersistenceEnabled()) {
    if (!isUuid(id)) return null;
    const staff = await remoteStaff(user);
    const result = await getPool().query<{
      lead_hex: string;
      name: string;
      email: string | null;
      company: string | null;
    }>(
      `SELECT right(l.id::text, 12) AS lead_hex, l.name, l.email, l.company
       FROM public.complaints co
       JOIN public.clients l ON l.id = co.lead_id
       WHERE co.id = $1::uuid AND l.deleted_at IS NULL
         AND ($2::boolean OR l.assigned_to = $3::uuid OR EXISTS (
           SELECT 1 FROM public.lead_co_assignments ca
           WHERE ca.lead_id = l.id AND ca.user_id = $4::uuid
         ))`,
      [id, staff.role === 'admin', staff.id, staff.auth_user_id]
    );
    if (!result.rowCount) return null;
    const row = result.rows[0];
    const leadId = Number.parseInt(String(row.lead_hex), 16);
    if (!Number.isSafeInteger(leadId) || leadId <= 0) return null;
    return {
      leadId,
      clientName: row.name,
      clientEmail: (row.email || '').trim(),
      company: row.company || null,
    };
  }

  const localId = localComplaintId(id);
  if (!localId) return null;
  const complaint = localComplaintForUser(user, localId);
  if (!complaint) return null;
  const lead = queryOne<{ id: number; name: string; email: string | null; company: string | null }>(
    `SELECT id, name, email, company
     FROM leads
     WHERE id = ? AND deleted_at IS NULL`,
    [complaint.lead_id]
  );
  if (!lead) return null;
  return {
    leadId: lead.id,
    clientName: lead.name,
    clientEmail: (lead.email || '').trim(),
    company: lead.company || null,
  };
}

export async function getComplaintMessages(user: UserPayload, id: string) {
  if (supabasePersistenceEnabled()) {
    if (!isUuid(id)) return null;
    const staff = await remoteStaff(user);
    const permitted = await getPool().query<{ id: string }>(
      `SELECT co.id::text FROM public.complaints co
       JOIN public.clients l ON l.id = co.lead_id
       WHERE co.id = $1::uuid AND l.deleted_at IS NULL
         AND ($2::boolean OR l.assigned_to = $3::uuid OR EXISTS (
           SELECT 1 FROM public.lead_co_assignments ca
           WHERE ca.lead_id = l.id AND ca.user_id = $4::uuid
         ))`,
      [id, staff.role === 'admin', staff.id, staff.auth_user_id]
    );
    if (!permitted.rowCount) return null;
    await getPool().query(
      `UPDATE public.complaint_messages
       SET read_by_staff = true
       WHERE complaint_id = $1::uuid AND sender_type = 'client' AND NOT read_by_staff`,
      [id]
    );
    const result = await getPool().query(
      `SELECT m.id::text AS id, m.sender_type, m.body, m.attachments, m.created_at,
              u.name AS sender_name
       FROM public.complaint_messages m
       LEFT JOIN public.users u ON u.id = m.sender_user_id
       WHERE m.complaint_id = $1::uuid
       ORDER BY m.created_at ASC`,
      [id]
    );
    return result.rows.map((row) => ({
      ...row,
      attachments: parseStoredAttachments(row.attachments),
    }));
  }
  const localId = localComplaintId(id);
  if (!localId || !localComplaintForUser(user, localId)) return null;
  runQuery(
    `UPDATE complaint_messages SET read_by_staff = 1
     WHERE complaint_id = ? AND sender_type = 'client'`,
    [localId]
  );
  return queryAll<Record<string, any>>(
    `SELECT m.id, m.sender_type, m.body, m.attachments, m.created_at,
            u.name AS sender_name
     FROM complaint_messages m
     LEFT JOIN users u ON u.id = m.sender_user_id
     WHERE m.complaint_id = ?
     ORDER BY m.created_at`,
    [localId]
  ).map((row) => ({ ...row, attachments: parseStoredAttachments(row.attachments) }));
}

export async function sendStaffMessage(
  user: UserPayload,
  id: string,
  body: string,
  attachments: ComplaintAttachment[] = []
) {
  const text = body.trim();
  if ((!text && attachments.length === 0) || text.length > 10000) return false;
  const storedAttachments = JSON.stringify(attachments);
  if (supabasePersistenceEnabled()) {
    if (!isUuid(id)) return false;
    const staff = await remoteStaff(user);
    return withSupabaseTransaction(async (client) => {
      const permission = await client.query<{ complaint_id: string }>(
        `SELECT co.id::text AS complaint_id
         FROM public.complaints co JOIN public.clients l ON l.id = co.lead_id
         WHERE co.id = $1::uuid AND l.deleted_at IS NULL
           AND ($2::boolean OR l.assigned_to = $3::uuid OR EXISTS (
             SELECT 1 FROM public.lead_co_assignments ca
             WHERE ca.lead_id = l.id AND ca.user_id = $4::uuid
           ))`,
        [id, staff.role === 'admin', staff.id, staff.auth_user_id]
      );
      if (!permission.rowCount) return false;
      await client.query(
        `INSERT INTO public.complaint_messages
           (complaint_id, sender_type, sender_user_id, body, attachments, read_by_client)
         VALUES ($1::uuid, 'staff', $2::uuid, $3, $4::jsonb, false)`,
        [id, staff.id, text, storedAttachments]
      );
      await client.query(
        `UPDATE public.complaints SET updated_at = now() WHERE id = $1::uuid`,
        [id]
      );
      return true;
    });
  }
  const localId = localComplaintId(id);
  if (!localId) return false;
  const complaint = localComplaintForUser(user, localId);
  if (!complaint) return false;
  runQuery(
    `INSERT INTO complaint_messages (complaint_id, sender_type, sender_user_id, body, attachments, read_by_client)
     VALUES (?, 'staff', ?, ?, ?, 0)`,
    [localId, user.id, text, storedAttachments]
  );
  runQuery("UPDATE complaints SET updated_at = datetime('now') WHERE id = ?", [localId]);
  return true;
}

export async function resolveComplaint(user: UserPayload, id: string) {
  if (supabasePersistenceEnabled()) {
    if (!isUuid(id)) return false;
    const staff = await remoteStaff(user);
    const result = await getPool().query(
      `UPDATE public.complaints co
       SET status = 'Resolved', resolved_at = now(), updated_at = now()
       FROM public.clients l
       WHERE co.id = $1::uuid AND l.id = co.lead_id AND l.deleted_at IS NULL
         AND co.status = 'Active'
         AND ($2::boolean OR l.assigned_to = $3::uuid OR EXISTS (
           SELECT 1 FROM public.lead_co_assignments ca
           WHERE ca.lead_id = l.id AND ca.user_id = $4::uuid
         ))`,
      [id, staff.role === 'admin', staff.id, staff.auth_user_id]
    );
    if (!result.rowCount) return false;
    // Audit trail: record the closure with the acting staff member.
    await getPool().query(
      `INSERT INTO public.complaint_events
         (complaint_id, event_type, actor_type, actor_user_id, from_status, to_status, note)
       VALUES ($1::uuid, 'closed', 'staff', $2, 'Active', 'Resolved',
               'Complaint marked as resolved.')`,
      [id, staff.id]
    );
    return true;
  }
  const localId = localComplaintId(id);
  if (!localId || !localComplaintForUser(user, localId)) return false;
  const result = runQuery(
    `UPDATE complaints SET status = 'Resolved', resolved_at = datetime('now'),
       updated_at = datetime('now') WHERE id = ? AND status = 'Active'`,
    [localId]
  );
  if (result.changes <= 0) return false;
  // Audit trail: record the closure with the acting staff member.
  runQuery(
    `INSERT INTO complaint_events
       (complaint_id, event_type, actor_type, actor_user_id, from_status, to_status, note)
     VALUES (?, 'closed', 'staff', ?, 'Active', 'Resolved', 'Complaint marked as resolved.')`,
    [localId, user.id]
  );
  return true;
}

export async function getPublicComplaint(token: string) {
  if (!token || token.length > 200) return null;
  const hash = tokenHash(token);
  if (supabasePersistenceEnabled()) {
    const found = await getPool().query<{
      id: string;
      lead_id: string;
      client_name: string;
      status: string;
      team_members: string[] | null;
    }>(
      `SELECT co.id::text AS id, co.lead_id::text AS lead_id,
              l.name AS client_name, co.status,
              ARRAY(
                SELECT DISTINCT team.name
                FROM public.users team
                WHERE team.role IN ('admin', 'employee')
                  AND (team.id = l.assigned_to OR team.auth_user_id IN (
                    SELECT ca.user_id FROM public.lead_co_assignments ca WHERE ca.lead_id = l.id
                  ))
                ORDER BY team.name
              ) AS team_members
       FROM public.complaints co JOIN public.clients l ON l.id = co.lead_id
       WHERE co.client_access_token_hash = $1 AND l.deleted_at IS NULL`,
      [hash]
    );
    if (!found.rowCount) return null;
    await getPool().query(
      `UPDATE public.complaint_messages SET read_by_client = true
       WHERE complaint_id = $1::uuid AND sender_type = 'staff' AND NOT read_by_client`,
      [found.rows[0].id]
    );
    const messages = await getPool().query(
      `SELECT m.sender_type, m.body, m.attachments, m.created_at, u.name AS sender_name
       FROM public.complaint_messages m
       LEFT JOIN public.users u ON u.id = m.sender_user_id
       WHERE m.complaint_id = $1::uuid ORDER BY m.created_at ASC`,
      [found.rows[0].id]
    );
    return {
      id: found.rows[0].id,
      client_name: found.rows[0].client_name,
      status: found.rows[0].status,
      team_members: found.rows[0].team_members || [],
      messages: messages.rows.map((row) => ({
        ...row,
        attachments: parseStoredAttachments(row.attachments),
      })),
    };
  }
  const found = queryOne<{ id: number; lead_id: number; client_name: string; status: string }>(
    `SELECT c.id, l.id AS lead_id, l.name AS client_name, c.status
     FROM complaints c JOIN leads l ON l.id = c.lead_id
     WHERE c.client_access_token_hash = ? AND l.deleted_at IS NULL`,
    [hash]
  );
  if (!found) return null;
  runQuery(
    `UPDATE complaint_messages SET read_by_client = 1
     WHERE complaint_id = ? AND sender_type = 'staff'`,
    [found.id]
  );
  const messages = queryAll<Record<string, any>>(
    `SELECT m.sender_type, m.body, m.attachments, m.created_at, u.name AS sender_name
     FROM complaint_messages m
     LEFT JOIN users u ON u.id = m.sender_user_id
     WHERE m.complaint_id = ? ORDER BY m.created_at`,
    [found.id]
  ).map((row) => ({ ...row, attachments: parseStoredAttachments(row.attachments) }));
  const teamMembers = queryAll<{ name: string }>(
    `SELECT DISTINCT team.name FROM users team
     WHERE team.role IN ('admin', 'employee')
       AND (team.id = (SELECT assigned_to FROM leads WHERE id = ?)
         OR team.id IN (SELECT user_id FROM lead_co_assignments WHERE lead_id = ?))
     ORDER BY team.name`,
    [found.lead_id, found.lead_id]
  ).map((row) => row.name);
  return {
    id: `complaint-${found.id}`,
    client_name: found.client_name,
    status: found.status,
    team_members: teamMembers,
    messages,
  };
}

export async function sendPublicComplaintMessage(
  token: string,
  body: string,
  attachments: ComplaintAttachment[] = []
) {
  const text = body.trim();
  if ((!text && attachments.length === 0) || text.length > 10000 || !token || token.length > 200) return false;
  const storedAttachments = JSON.stringify(attachments);
  const hash = tokenHash(token);
  if (supabasePersistenceEnabled()) {
    return withSupabaseTransaction(async (client) => {
      const found = await client.query<{
        id: string;
        lead_id: string;
        assigned_to: string | null;
        name: string;
        status: string;
      }>(
        `SELECT co.id::text AS id, l.id::text AS lead_id, l.assigned_to::text,
                l.name, co.status
         FROM public.complaints co JOIN public.clients l ON l.id = co.lead_id
         WHERE co.client_access_token_hash = $1 AND l.deleted_at IS NULL
         FOR UPDATE OF co`,
        [hash]
      );
      if (!found.rowCount) return false;
      const complaint = found.rows[0];
      await client.query(
        `INSERT INTO public.complaint_messages
           (complaint_id, sender_type, body, attachments, read_by_staff)
         VALUES ($1::uuid, 'client', $2, $3::jsonb, false)`,
        [complaint.id, text, storedAttachments]
      );
      await client.query(
        `UPDATE public.complaints
         SET status = 'Active', resolved_at = NULL,
             reopened_count = reopened_count + CASE WHEN status = 'Resolved' THEN 1 ELSE 0 END,
             updated_at = now()
         WHERE id = $1::uuid`,
        [complaint.id]
      );
      // Audit trail: only log a reopen when the complaint was actually
      // resolved before this client reply flipped it back to Active.
      if (complaint.status === 'Resolved') {
        await client.query(
          `INSERT INTO public.complaint_events
             (complaint_id, event_type, actor_type, from_status, to_status, note)
           VALUES ($1, 'reopened', 'client', 'Resolved', 'Active',
                   'Complaint reopened after a new client reply.')`,
          [complaint.id]
        );
      }
      const recipients = await client.query<{ user_id: string }>(
        `SELECT DISTINCT u.auth_user_id::text AS user_id
         FROM public.users u
         JOIN public.clients l ON l.id = $1::uuid
         WHERE u.auth_user_id IS NOT NULL
           AND (u.id = l.assigned_to
            OR u.auth_user_id IN (
              SELECT ca.user_id FROM public.lead_co_assignments ca WHERE ca.lead_id = l.id
            ))`,
        [complaint.lead_id]
      );
      for (const recipient of recipients.rows) {
        await client.query(
          `INSERT INTO public.notifications (user_id, lead_id, type, message, is_read, created_at)
           VALUES ($1::uuid, $2::uuid, 'complaint',
             $3, 0, now())`,
          [recipient.user_id, complaint.lead_id, `New client message on complaint for ${complaint.name}.`]
        );
      }
      return true;
    });
  }

  const complaint = queryOne<{
    id: number;
    lead_id: number;
    assigned_to: number | null;
    name: string;
    status: string;
  }>(
    `SELECT c.id, l.id AS lead_id, l.assigned_to, l.name, c.status
     FROM complaints c JOIN leads l ON l.id = c.lead_id
     WHERE c.client_access_token_hash = ? AND l.deleted_at IS NULL`,
    [hash]
  );
  if (!complaint) return false;
  runQuery(
    `INSERT INTO complaint_messages (complaint_id, sender_type, body, attachments, read_by_staff)
     VALUES (?, 'client', ?, ?, 0)`,
    [complaint.id, text, storedAttachments]
  );
  runQuery(
    `UPDATE complaints SET status = 'Active', resolved_at = NULL,
       reopened_count = reopened_count + CASE WHEN status = 'Resolved' THEN 1 ELSE 0 END,
       updated_at = datetime('now')
     WHERE id = ?`,
    [complaint.id]
  );
  // Audit trail: only log a reopen when the complaint was actually
  // resolved before this client reply flipped it back to Active.
  if (complaint.status === 'Resolved') {
    runQuery(
      `INSERT INTO complaint_events
         (complaint_id, event_type, actor_type, from_status, to_status, note)
       VALUES (?, 'reopened', 'client', 'Resolved', 'Active',
              'Complaint reopened after a new client reply.')`,
      [complaint.id]
    );
  }
  const ids = new Set<number>();
  if (complaint.assigned_to) ids.add(complaint.assigned_to);
  for (const row of queryAll<{ user_id: number }>(
    'SELECT user_id FROM lead_co_assignments WHERE lead_id = ?',
    [complaint.lead_id]
  )) ids.add(row.user_id);
  // Every administrator is told too: a client replying to a complaint is a
  // live customer issue, not just the handler's private inbox. The same set is
  // notified on the Supabase path above.
  for (const adminId of adminUserIds()) ids.add(adminId);
  notifyUsers([...ids], {
    type: 'complaint',
    message: `New client message on complaint for ${complaint.name}.`,
    leadId: Number(complaint.lead_id),
  });
  await flushNotificationMirrors();
  return true;
}

// ==========================================
// FULL CHRONOLOGICAL HISTORY & COMPLAINT STATS
// ==========================================
// The complaint system keeps two complementary records:
//   - complaint_messages: every conversation turn (staff + client), and
//   - complaint_events:   lifecycle transitions (opened / reassigned /
//                         closed / reopened) with timestamps.
// The helpers below merge both into ONE chronological timeline so the admin
// can replay a complete history — not just the latest state.

export type ComplaintEventType = 'opened' | 'reassigned' | 'closed' | 'reopened';

export interface ComplaintHistoryEntry {
  id: string;
  kind: 'message' | 'event';
  created_at: string;
  /** Present on cross-conversation timelines (employee profile history). */
  complaint_id?: string;
  client_name?: string | null;
  /** kind === 'message' */
  sender_type?: 'staff' | 'client';
  sender_name?: string | null;
  body?: string;
  attachments?: ComplaintAttachment[];
  /** kind === 'event' */
  event_type?: ComplaintEventType;
  actor_type?: 'staff' | 'client' | 'system';
  actor_name?: string | null;
  note?: string | null;
  from_status?: string | null;
  to_status?: string | null;
  from_assignee_name?: string | null;
  to_assignee_name?: string | null;
}

export interface ComplaintSummary {
  id: string;
  lead_id: number;
  status: 'Active' | 'Resolved';
  assigned_to: number | null;
  assigned_to_name: string | null;
  client_name: string;
  client_email: string;
  company: string | null;
  opened_at: string;
  resolved_at: string | null;
  reopened_count: number;
  message_count: number;
  last_message: string | null;
  last_activity: string;
}

export interface ComplaintTotals {
  total: number;
  active: number;
  resolved: number;
  /** Sum of reopen events across complaints. */
  reopened: number;
  /** Complaints that were reopened at least once. */
  reopenedComplaints: number;
}

export interface ComplaintTotalsFilters {
  /** YYYY-MM-DD, inclusive (complaint opened on/after). */
  from?: string;
  /** YYYY-MM-DD, inclusive (complaint opened on/before). */
  to?: string;
  /** Local SQLite user id of the employee to scope to. */
  employeeId?: number;
  /** Local SQLite lead/client id. */
  leadId?: number;
  /** Client priority (High / Medium / Low). */
  priority?: string;
}

/**
 * Same-instant tie-break: an "opened" event precedes the first message; any
 * other status event follows a message written in the same second (a client
 * reply that reopens a complaint should read message → reopened).
 */
const historyRank = (entry: ComplaintHistoryEntry) =>
  entry.kind === 'event' ? (entry.event_type === 'opened' ? 0 : 2) : 1;

function sortComplaintHistory(entries: ComplaintHistoryEntry[]): ComplaintHistoryEntry[] {
  return entries.sort((a, b) => {
    const at = new Date(a.created_at).getTime() || 0;
    const bt = new Date(b.created_at).getTime() || 0;
    if (at !== bt) return at - bt;
    return historyRank(a) - historyRank(b);
  });
}

function mapLocalMessageRow(row: Record<string, any>): ComplaintHistoryEntry {
  return {
    id: String(row.id),
    kind: 'message',
    created_at: String(row.created_at),
    sender_type: row.sender_type,
    sender_name: row.sender_name || null,
    body: String(row.body),
    attachments: parseStoredAttachments(row.attachments),
    ...(row.complaint_id ? { complaint_id: row.complaint_id } : {}),
    ...(row.client_name !== undefined ? { client_name: row.client_name } : {}),
  };
}

function mapLocalEventRow(row: Record<string, any>): ComplaintHistoryEntry {
  return {
    id: String(row.id),
    kind: 'event',
    created_at: String(row.created_at),
    event_type: row.event_type,
    actor_type: row.actor_type,
    actor_name: row.actor_name || null,
    note: row.note || null,
    from_status: row.from_status || null,
    to_status: row.to_status || null,
    from_assignee_name: row.from_assignee_name || null,
    to_assignee_name: row.to_assignee_name || null,
    ...(row.complaint_id ? { complaint_id: row.complaint_id } : {}),
    ...(row.client_name !== undefined ? { client_name: row.client_name } : {}),
  };
}

function mapRemoteMessageRow(row: Record<string, any>): ComplaintHistoryEntry {
  return {
    id: String(row.id),
    kind: 'message',
    created_at: new Date(row.created_at).toISOString(),
    sender_type: row.sender_type,
    sender_name: row.sender_name || null,
    body: String(row.body),
    attachments: parseStoredAttachments(row.attachments),
    ...(row.complaint_id ? { complaint_id: row.complaint_id } : {}),
    ...(row.client_name !== undefined ? { client_name: row.client_name } : {}),
  };
}

function mapRemoteEventRow(row: Record<string, any>): ComplaintHistoryEntry {
  return {
    id: String(row.id),
    kind: 'event',
    created_at: new Date(row.created_at).toISOString(),
    event_type: row.event_type,
    actor_type: row.actor_type,
    actor_name: row.actor_name || null,
    note: row.note || null,
    from_status: row.from_status || null,
    to_status: row.to_status || null,
    from_assignee_name: row.from_assignee_name || null,
    to_assignee_name: row.to_assignee_name || null,
    ...(row.complaint_id ? { complaint_id: row.complaint_id } : {}),
    ...(row.client_name !== undefined ? { client_name: row.client_name } : {}),
  };
}

/** Merged, chronological messages + status changes for ONE complaint. */
export async function getComplaintHistory(user: UserPayload, id: string) {
  if (supabasePersistenceEnabled()) {
    if (!isUuid(id)) return null;
    const staff = await remoteStaff(user);
    const permitted = await getPool().query<{ id: string }>(
      `SELECT co.id::text FROM public.complaints co
       JOIN public.clients l ON l.id = co.lead_id
       WHERE co.id = $1::uuid AND l.deleted_at IS NULL
         AND ($2::boolean OR l.assigned_to = $3::uuid OR EXISTS (
           SELECT 1 FROM public.lead_co_assignments ca
           WHERE ca.lead_id = l.id AND ca.user_id = $4::uuid
         ))`,
      [id, staff.role === 'admin', staff.id, staff.auth_user_id]
    );
    if (!permitted.rowCount) return null;
    // Reading the thread marks unread client messages as seen — the same
    // contract GET /api/complaints/:id/messages has always had.
    await getPool().query(
      `UPDATE public.complaint_messages SET read_by_staff = true
       WHERE complaint_id = $1::uuid AND sender_type = 'client' AND NOT read_by_staff`,
      [id]
    );
    const [messages, events] = await Promise.all([
      getPool().query(
        `SELECT m.id::text AS id, m.created_at, m.sender_type, m.body, m.attachments,
                COALESCE(u.name, 'Client') AS sender_name
         FROM public.complaint_messages m
         LEFT JOIN public.users u ON u.id = m.sender_user_id
         WHERE m.complaint_id = $1::uuid`,
        [id]
      ),
      getPool().query(
        `SELECT e.id::text AS id, e.created_at, e.event_type, e.actor_type, e.note,
                e.from_status, e.to_status,
                actor.name AS actor_name,
                fu.name AS from_assignee_name, tu.name AS to_assignee_name
         FROM public.complaint_events e
         LEFT JOIN public.users actor ON actor.id = e.actor_user_id
         LEFT JOIN public.users fu ON fu.id = e.from_assignee
         LEFT JOIN public.users tu ON tu.id = e.to_assignee
         WHERE e.complaint_id = $1::uuid`,
        [id]
      ),
    ]);
    return sortComplaintHistory([
      ...messages.rows.map(mapRemoteMessageRow),
      ...events.rows.map(mapRemoteEventRow),
    ]);
  }

  const localId = localComplaintId(id);
  if (!localId || !localComplaintForUser(user, localId)) return null;
  runQuery(
    `UPDATE complaint_messages SET read_by_staff = 1
     WHERE complaint_id = ? AND sender_type = 'client' AND read_by_staff = 0`,
    [localId]
  );
  const messageRows = queryAll<Record<string, any>>(
    `SELECT m.id, m.created_at, m.sender_type, m.body, m.attachments,
            COALESCE(u.name, 'Client') AS sender_name
     FROM complaint_messages m
     LEFT JOIN users u ON u.id = m.sender_user_id
     WHERE m.complaint_id = ?
     ORDER BY m.created_at`,
    [localId]
  );
  const eventRows = queryAll<Record<string, any>>(
    `SELECT e.id, e.created_at, e.event_type, e.actor_type, e.note,
            e.from_status, e.to_status,
            actor.name AS actor_name,
            fu.name AS from_assignee_name, tu.name AS to_assignee_name
     FROM complaint_events e
     LEFT JOIN users actor ON actor.id = e.actor_user_id
     LEFT JOIN users fu ON fu.id = e.from_assignee
     LEFT JOIN users tu ON tu.id = e.to_assignee
     WHERE e.complaint_id = ?
     ORDER BY e.created_at`,
    [localId]
  );
  return sortComplaintHistory([
    ...messageRows.map(mapLocalMessageRow),
    ...eventRows.map(mapLocalEventRow),
  ]);
}

/**
 * Admin view: every complaint in one employee's client book plus the merged
 * chronological history across ALL of those conversations.
 * Employee scope = clients they own OR co-own (same rule as lead access).
 */
export async function getEmployeeComplaintBook(actor: UserPayload, employeeId: number) {
  // Both the full-team admin view and the staff self-view funnel through
  // here: admins may open anyone's book, staff only their own.
  if (actor.role !== 'admin' && actor.id !== employeeId) return null;
  const employee = queryOne<{ id: number; name: string; email: string }>(
    `SELECT id, name, email FROM users WHERE id = ? AND role IN ('admin', 'employee')`,
    [employeeId]
  );
  if (!employee) return null;

  if (supabasePersistenceEnabled()) {
    const remote = await getPool().query<{ id: string; auth_user_id: string | null }>(
      `SELECT id::text, auth_user_id::text
       FROM public.users
       WHERE lower(email) = lower($1) AND role IN ('admin', 'employee')
       LIMIT 1`,
      [employee.email]
    );
    if (!remote.rowCount) return { complaints: [], history: [] };
    const staff = remote.rows[0];

    const complaints = await getPool().query<Record<string, any>>(
      `SELECT co.id::text AS id, right(l.id::text, 12) AS lead_hex,
              co.status, co.assigned_to::text AS assigned_to_uuid,
              co.resolved_at, co.reopened_count, co.created_at, co.updated_at,
              l.name AS client_name, l.email AS client_email, l.company,
              lu.id::text AS assigned_local_hex, u.name AS assigned_to_name,
              (SELECT count(*)::int FROM public.complaint_messages cm
               WHERE cm.complaint_id = co.id) AS message_count,
              (SELECT cm.body FROM public.complaint_messages cm
               WHERE cm.complaint_id = co.id
               ORDER BY cm.created_at DESC LIMIT 1) AS last_message
       FROM public.complaints co
       JOIN public.clients l ON l.id = co.lead_id
       LEFT JOIN public.users u ON u.id = co.assigned_to
       LEFT JOIN public.users lu ON lu.id = l.assigned_to
       WHERE l.deleted_at IS NULL
         AND (l.assigned_to = $1::uuid OR EXISTS (
           SELECT 1 FROM public.lead_co_assignments ca
           WHERE ca.lead_id = l.id AND ca.user_id = $2::uuid
         ))
       ORDER BY co.updated_at DESC`,
      [staff.id, staff.auth_user_id]
    );

    const complaintRows: ComplaintSummary[] = complaints.rows.flatMap((row) => {
      const leadId = Number.parseInt(String(row.lead_hex), 16);
      if (!Number.isSafeInteger(leadId) || leadId <= 0) return [];
      const assignedLocal = row.assigned_local_hex
        ? Number.parseInt(String(row.assigned_local_hex), 16)
        : NaN;
      return [{
        id: String(row.id),
        lead_id: leadId,
        status: row.status,
        assigned_to: Number.isSafeInteger(assignedLocal) && assignedLocal > 0 ? assignedLocal : null,
        assigned_to_name: row.assigned_to_name || null,
        client_name: row.client_name,
        client_email: row.client_email,
        company: row.company,
        opened_at: new Date(row.created_at).toISOString(),
        resolved_at: row.resolved_at ? new Date(row.resolved_at).toISOString() : null,
        reopened_count: Number(row.reopened_count) || 0,
        message_count: Number(row.message_count) || 0,
        last_message: row.last_message || null,
        last_activity: new Date(row.updated_at).toISOString(),
      }];
    });

    if (complaintRows.length === 0) return { complaints: complaintRows, history: [] };
    const ids = complaintRows.map((row) => row.id);
    const placeholders = ids.map((_, i) => `$${i + 1}`).join(', ');

    const [messages, events] = await Promise.all([
      getPool().query(
        `SELECT m.id::text AS id, m.created_at, m.sender_type, m.body, m.attachments,
                m.complaint_id::text AS complaint_id, l.name AS client_name,
                COALESCE(u.name, 'Client') AS sender_name
         FROM public.complaint_messages m
         JOIN public.complaints co ON co.id = m.complaint_id
         JOIN public.clients l ON l.id = co.lead_id
         LEFT JOIN public.users u ON u.id = m.sender_user_id
         WHERE m.complaint_id::text IN (${placeholders})`,
        ids
      ),
      getPool().query(
        `SELECT e.id::text AS id, e.created_at, e.event_type, e.actor_type, e.note,
                e.from_status, e.to_status,
                e.complaint_id::text AS complaint_id, l.name AS client_name,
                actor.name AS actor_name,
                fu.name AS from_assignee_name, tu.name AS to_assignee_name
         FROM public.complaint_events e
         JOIN public.complaints co ON co.id = e.complaint_id
         JOIN public.clients l ON l.id = co.lead_id
         LEFT JOIN public.users actor ON actor.id = e.actor_user_id
         LEFT JOIN public.users fu ON fu.id = e.from_assignee
         LEFT JOIN public.users tu ON tu.id = e.to_assignee
         WHERE e.complaint_id::text IN (${placeholders})`,
        ids
      ),
    ]);

    return {
      complaints: complaintRows,
      history: sortComplaintHistory([
        ...messages.rows.map(mapRemoteMessageRow),
        ...events.rows.map(mapRemoteEventRow),
      ]),
    };
  }

  // Local SQLite: scope = clients owned or co-owned by this employee.
  const scope = `(l.assigned_to = ? OR EXISTS (
      SELECT 1 FROM lead_co_assignments ca WHERE ca.lead_id = l.id AND ca.user_id = ?))`;
  const scopeParams = [employeeId, employeeId];

  const complaintRows: ComplaintSummary[] = queryAll<Record<string, any>>(
    `SELECT 'complaint-' || c.id AS id, c.lead_id, c.status, c.assigned_to,
            c.resolved_at, c.reopened_count, c.created_at, c.updated_at,
            l.name AS client_name, l.email AS client_email, l.company,
            u.name AS assigned_to_name,
            (SELECT COUNT(*) FROM complaint_messages cm
             WHERE cm.complaint_id = c.id) AS message_count,
            (SELECT cm.body FROM complaint_messages cm
             WHERE cm.complaint_id = c.id
             ORDER BY cm.created_at DESC LIMIT 1) AS last_message
     FROM complaints c
     JOIN leads l ON l.id = c.lead_id
     LEFT JOIN users u ON u.id = c.assigned_to
     WHERE l.deleted_at IS NULL AND ${scope}
     ORDER BY c.updated_at DESC`,
    scopeParams
  ).map((row) => ({
    id: String(row.id),
    lead_id: Number(row.lead_id),
    status: row.status,
    assigned_to: row.assigned_to ?? null,
    assigned_to_name: row.assigned_to_name || null,
    client_name: row.client_name,
    client_email: row.client_email,
    company: row.company || null,
    opened_at: String(row.created_at),
    resolved_at: row.resolved_at ? String(row.resolved_at) : null,
    reopened_count: Number(row.reopened_count) || 0,
    message_count: Number(row.message_count) || 0,
    last_message: row.last_message || null,
    last_activity: String(row.updated_at),
  }));

  if (complaintRows.length === 0) return { complaints: complaintRows, history: [] };

  const messageRows = queryAll<Record<string, any>>(
    `SELECT m.id, m.created_at, m.sender_type, m.body, m.attachments,
            'complaint-' || m.complaint_id AS complaint_id,
            l.name AS client_name,
            COALESCE(u.name, 'Client') AS sender_name
     FROM complaint_messages m
     JOIN complaints c ON c.id = m.complaint_id
     JOIN leads l ON l.id = c.lead_id
     LEFT JOIN users u ON u.id = m.sender_user_id
     WHERE ${scope}`,
    scopeParams
  );
  const eventRows = queryAll<Record<string, any>>(
    `SELECT e.id, e.created_at, e.event_type, e.actor_type, e.note,
            e.from_status, e.to_status,
            'complaint-' || e.complaint_id AS complaint_id,
            l.name AS client_name,
            actor.name AS actor_name,
            fu.name AS from_assignee_name, tu.name AS to_assignee_name
     FROM complaint_events e
     JOIN complaints c ON c.id = e.complaint_id
     JOIN leads l ON l.id = c.lead_id
     LEFT JOIN users actor ON actor.id = e.actor_user_id
     LEFT JOIN users fu ON fu.id = e.from_assignee
     LEFT JOIN users tu ON tu.id = e.to_assignee
     WHERE ${scope}`,
    scopeParams
  );

  return {
    complaints: complaintRows,
    history: sortComplaintHistory([
      ...messageRows.map(mapLocalMessageRow),
      ...eventRows.map(mapLocalEventRow),
    ]),
  };
}

/**
 * Complaint counts for the dashboard / reports / employee profile cards.
 * Always computed live from the same database the complaint system writes to.
 * All filters are optional; omitting them returns global totals.
 */
export async function getComplaintTotals(
  filters: ComplaintTotalsFilters = {}
): Promise<ComplaintTotals> {
  const { from, to, employeeId, leadId, priority } = filters;

  if (supabasePersistenceEnabled()) {
    // The employee filter arrives as a local SQLite id; resolve it to the
    // Supabase staff uuid by email (the same mapping the complaint list uses).
    let employee: { id: string; auth_user_id: string | null } | null = null;
    if (employeeId) {
      const local = queryOne<{ email: string }>('SELECT email FROM users WHERE id = ?', [employeeId]);
      if (local) {
        const remote = await getPool().query<{ id: string; auth_user_id: string | null }>(
          `SELECT id::text, auth_user_id::text FROM public.users
           WHERE lower(email) = lower($1) AND role IN ('admin', 'employee') LIMIT 1`,
          [local.email]
        );
        employee = remote.rows[0] || null;
      }
      if (!employee) return { total: 0, active: 0, resolved: 0, reopened: 0, reopenedComplaints: 0 };
    }

    const where: string[] = ['l.deleted_at IS NULL'];
    const params: any[] = [];
    if (employee) {
      params.push(employee.id, employee.auth_user_id);
      where.push(`(l.assigned_to = $${params.length - 1}::uuid OR EXISTS (
        SELECT 1 FROM public.lead_co_assignments ca
        WHERE ca.lead_id = l.id AND ca.user_id = $${params.length}::uuid))`);
    }
    if (leadId) {
      params.push(leadUuid(leadId));
      where.push(`c.lead_id = $${params.length}::uuid`);
    }
    if (priority) {
      params.push(priority);
      where.push(`l.priority = $${params.length}`);
    }
    if (from) {
      params.push(from);
      where.push(`c.created_at >= $${params.length}::date`);
    }
    if (to) {
      params.push(to);
      where.push(`c.created_at < ($${params.length}::date + interval '1 day')`);
    }

    const result = await getPool().query<{
      total: string;
      active: string;
      resolved: string;
      reopened: string;
      reopened_complaints: string;
    }>(
      `SELECT count(*) AS total,
              count(*) FILTER (WHERE c.status = 'Active') AS active,
              count(*) FILTER (WHERE c.status = 'Resolved') AS resolved,
              COALESCE(sum(c.reopened_count), 0) AS reopened,
              count(*) FILTER (WHERE c.reopened_count > 0) AS reopened_complaints
       FROM public.complaints c
       JOIN public.clients l ON l.id = c.lead_id
       WHERE ${where.join(' AND ')}`,
      params
    );
    const row = result.rows[0];
    return {
      total: Number(row?.total || 0),
      active: Number(row?.active || 0),
      resolved: Number(row?.resolved || 0),
      reopened: Number(row?.reopened || 0),
      reopenedComplaints: Number(row?.reopened_complaints || 0),
    };
  }

  const where: string[] = ['l.deleted_at IS NULL'];
  const params: any[] = [];
  if (employeeId) {
    where.push(`(l.assigned_to = ? OR EXISTS (
      SELECT 1 FROM lead_co_assignments ca WHERE ca.lead_id = l.id AND ca.user_id = ?))`);
    params.push(employeeId, employeeId);
  }
  if (leadId) {
    where.push('c.lead_id = ?');
    params.push(leadId);
  }
  if (priority) {
    where.push('l.priority = ?');
    params.push(priority);
  }
  if (from) {
    where.push('date(c.created_at) >= date(?)');
    params.push(from);
  }
  if (to) {
    where.push('date(c.created_at) <= date(?)');
    params.push(to);
  }

  const row = queryOne<Record<string, any>>(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN c.status = 'Active' THEN 1 ELSE 0 END) AS active,
            SUM(CASE WHEN c.status = 'Resolved' THEN 1 ELSE 0 END) AS resolved,
            COALESCE(SUM(c.reopened_count), 0) AS reopened,
            SUM(CASE WHEN c.reopened_count > 0 THEN 1 ELSE 0 END) AS reopened_complaints
     FROM complaints c
     JOIN leads l ON l.id = c.lead_id
     WHERE ${where.join(' AND ')}`,
    params
  );
  return {
    total: Number(row?.total || 0),
    active: Number(row?.active || 0),
    resolved: Number(row?.resolved || 0),
    reopened: Number(row?.reopened || 0),
    reopenedComplaints: Number(row?.reopened_complaints || 0),
  };
}
