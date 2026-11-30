import express, { Request, Response } from 'express';
import path from 'path';
import bcrypt from 'bcryptjs';
import { timingSafeEqual } from 'node:crypto';
import dotenv from 'dotenv';
import { getDb, queryAll, queryOne, runQuery, saveDb, clearAllBusinessData, systemAuthorId, withDbTransaction } from './server/db.js';
import { evaluateLeadAssignment, pickNextAssigneeEmployee } from './server/ruleEngine.js';
import { triggerEmailWorkflows, formatTemplate, sendAdminSubmissionNotification, sendComplaintInviteEmail } from './server/emailEngine.js';
import { authenticateToken, requireAdmin, generateToken } from './server/auth.js';
import type { UserPayload } from './server/auth.js';
import {
  listTasksForActor,
  taskAccessFilter,
  userCanAccessTask,
  TASK_STATUSES,
  TASK_SELECT,
} from './server/taskAccess.js';
import {
  generateAIDraftEmail,
  summarizeMeetingAndExtractTasks,
  summarizeDealTimeline,
  calculateDealRiskHeuristics,
  generateWonHandoffDossier,
  naturalLanguageCRMQuery,
  generateAIProposalContent,
} from './server/aiEngine.js';
import { runAutomationsForEvent } from './server/automationEngine.js';
import {
  syncGoogleSheetsToCRM, addNewSheetRow, deleteSheetRow, fetchFromGoogleSheet,
  suppressLead, unsuppressLead, deleteRowFromGoogleSheet
} from './server/sheetsSyncEngine.js';
import {
  get_client_profile,
  get_crm_overview,
  get_employee_performance,
  get_region_breakdown,
  get_status_breakdown,
  list_clients,
} from './server/crmInsights.js';
import {
  SchedulingError,
  assign_employee,
  cancel_meeting,
  create_meeting,
  get_client_meetings,
  get_employee_schedule,
  get_my_meetings,
  list_assignable_users,
  list_reminders,
  list_schedulable_clients,
  processDueReminders,
  send_meeting_reminder,
  shiftIsoDate,
  todayLocalIso,
  update_meeting,
} from './server/scheduling/index.js';
import { handleSchedulingMessage, polishReply, suggestedQuestions } from './server/scheduling/chatbot.js';
import {
  SupabaseConflictError,
  SupabaseNotFoundError,
  createSupabaseClientFormField,
  createSupabaseStaff,
  createSupabaseWebsiteChecklist,
  deleteSupabaseClientFormField,
  deleteSupabaseWebsiteChecklist,
  deleteSupabaseStaff,
  ensureSupabaseAdminWebsiteTypeAssignments,
  getPool,
  listSupabaseClientFormFields,
  listSupabaseWebsiteChecklist,
  listSupabaseStaff,
  listSupabaseWebsiteTypeAssignments,
  mirrorLeadAssignmentToSupabase,
  reorderSupabaseClientFormFields,
  reorderSupabaseAssignmentRules,
  reorderSupabaseWebsiteChecklist,
  resetSupabaseStaffPassword,
  saveSupabaseAssignmentRule,
  setSupabaseLeadDeleted,
  supabasePersistenceEnabled,
  supabaseUserUuid,
  syncAssignmentRulesToSupabase,
  syncSupabaseClientFormFieldsToSqlite,
  supabaseClientFormFieldLocalId,
  syncSupabaseLeadAssignmentsToSqlite,
  syncSupabaseStaffToSqlite,
  syncSupabaseWebsiteChecklistToSqlite,
  syncWebsiteTypeAssignmentsToSupabase,
  updateSupabaseClientFormField,
  updateSupabaseWebsiteChecklist,
  updateSupabaseStaff,
  deleteSupabaseAssignmentRule,
  insertSupabaseLead,
} from './server/supabaseStaffSync.js';
import { mirrorMeetingToSupabase, syncSupabaseMeetingsToSqlite } from './server/meetingsSync.js';
import {
  deleteTaskInSupabase,
  mirrorTaskToSupabase,
  syncSupabaseTasksToSqlite,
} from './server/tasksSync.js';
import {
  adminUserIds,
  deleteUserNotifications,
  flushNotificationMirrors,
  leadAssigneeId,
  leadAudience,
  listNotifications,
  markAllRead,
  markRead,
  notifyUsers,
  recentKey,
  sweepTaskDeadlines,
  taskKeyFragment,
} from './server/notifications.js';
import { registerAnalyticsRoutes } from './server/analytics.js';
import {
  getComplaintHistory,
  getComplaintInviteContext,
  getComplaintMessages,
  getComplaintTotals,
  getEmployeeComplaintBook,
  getPublicComplaint,
  listComplaintClients,
  listComplaints,
  openComplaint,
  resolveComplaint,
  rotateComplaintLink,
  sanitizeAttachments,
  sendPublicComplaintMessage,
  sendStaffMessage,
} from './server/complaints.js';

dotenv.config();

const PORT = process.env.PORT ? Number(process.env.PORT) : 3000;

/**
 * Filled in by `createApp()` so the standalone process can drive the very same
 * reminder sweep that the Vercel cron drives, instead of reimplementing it in
 * the boot callback and letting the two versions drift apart.
 */
let reminderSweep: (() => Promise<unknown>) | null = null;

/** How often the bell poll is allowed to drive a reminder sweep. */
const SWEEP_INTERVAL_MS = 60_000;
/**
 * How long the opportunistic sweep may hold the bell open. The bell polls every
 * few seconds, so a sweep that overruns is not lost — the next poll retries it
 * and the cron endpoint is the backstop. What is lost, permanently, if we let it
 * block, is the request itself: the platform kills it at 30s and the user sees
 * an empty bell and a broken dashboard.
 */
const SWEEP_BUDGET_MS = 8_000;
let lastSweepAt = 0;

export async function createApp() {
  // Initialize Database
  await getDb();

  // Serializes form-field & checklist Supabase<->SQLite operations within this
  // process so an in-flight read snapshot can never overwrite a newer write's
  // local cache.
  let formConfigLock: Promise<void> = Promise.resolve();
  function withClientFormConfigLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = formConfigLock.then(fn, fn);
    formConfigLock = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  if (supabasePersistenceEnabled()) {
    try {
      await withClientFormConfigLock(async () => {
        syncSupabaseClientFormFieldsToSqlite(await listSupabaseClientFormFields());
        syncSupabaseWebsiteChecklistToSqlite(await listSupabaseWebsiteChecklist());
      });
    } catch (err: any) {
      console.warn('[Boot] Initial client-form config sync skipped:', err?.message || err);
    }
  }

  const app = express();
  // Complaint messages can carry up to 4 × 5 MB base64 attachments, which
  // alone can reach ~27 MB on the wire; the default 100 kb JSON limit rejects
  // those requests before any route logic runs.
  app.use(express.json({ limit: '32mb' }));

  // Disable caching on all API responses to prevent stale data
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
    res.set('Surrogate-Control', 'no-store');
    next();
  });

  app.get('/api/health', (req: Request, res: Response) => {
    res.json({ status: 'ok', service: 'LeadTrack CRM' });
  });

  // Admin analytics center: business overview, employee intelligence and
  // client intelligence — all aggregated live from the same SQLite tables
  // the rest of this API reads (admin-only, see server/analytics.ts).
  registerAnalyticsRoutes(app);

  // ==========================================
  // LEAD ACCESS CONTROL (single source of truth)
  // ==========================================
  // A lead can have one primary owner (`leads.assigned_to`) plus any number of
  // co-owners that website-type routing added (`lead_co_assignments`) when a
  // client selected several website types. So "my lead" is NOT the same as
  // "lead.assigned_to = me", and every check has to go through this helper —
  // otherwise a co-owner routed to a lead is locked out of it.
  function userCanAccessLead(
    user: { id: number; role: string },
    leadId: number,
    assignedTo: number | null | undefined
  ): boolean {
    if (user.role === 'admin') return true;
    if (assignedTo === user.id) return true;
    return !!queryOne('SELECT id FROM lead_co_assignments WHERE lead_id = ? AND user_id = ?', [
      leadId,
      user.id,
    ]);
  }

  /**
   * SQL counterpart of `userCanAccessLead`, for list/search queries that return
   * many leads at once. Returns a no-op clause for admins.
   *
   * @param alias table alias of the leads table inside the caller's query.
   */
  function leadAccessFilter(user: { id: number; role: string }, alias = 'l') {
    if (user.role !== 'employee') return { clause: '', params: [] as any[] };
    return {
      clause: ` AND (${alias}.assigned_to = ? OR EXISTS (SELECT 1 FROM lead_co_assignments c WHERE c.lead_id = ${alias}.id AND c.user_id = ?))`,
      params: [user.id, user.id] as any[],
    };
  }

  // ---- Task visibility ------------------------------------------------------
  // Moved to server/taskAccess.ts so the REST API, the CRM chatbot, the
  // standup briefing and global search all share ONE implementation. The
  // chatbot must never be able to answer with rows the API would refuse.

  /**
   * Every employee-selection dropdown in the app (lead owner, routing rules,
   * website-type routing, meetings, admin navbar switcher) must read from the
   * same live staff directory: admins + employees straight from `users`, never
   * a cached/hardcoded copy. New hires appear immediately, deleted staff drop
   * out everywhere, because each dropdown refetches this after `staff` sync.
   */
  function listStaffDirectory() {
    return queryAll(
      `SELECT id, name, email, role, created_at FROM users
       WHERE role IN ('admin','employee') ORDER BY role ASC, name ASC`
    );
  }

  /** Null when the id is not a live staff member (deleted / client). */
  function getStaffMember(id: number) {
    if (!Number.isInteger(id) || id <= 0) return null;
    return queryOne<{ id: number; name: string; email: string; role: string }>(
      `SELECT id, name, email, role FROM users WHERE id = ? AND role IN ('admin','employee')`,
      [id]
    );
  }

  // ==========================================
  // AUTHENTICATION API
  // ==========================================
  app.post('/api/auth/login', async (req: Request, res: Response) => {
    const { email, password } = req.body;
    if (!email || !password) {
      res.status(400).json({ error: 'Please provide both email and password' });
      return;
    }

    let cleanInput = (email || '').toString().trim().toLowerCase();
    if (!cleanInput.includes('@')) {
      cleanInput = `${cleanInput}@company.com`;
    }

    let altEmail = cleanInput;
    if (cleanInput === 'employee2@company.com') {
      cleanInput = 'emp2@company.com';
      altEmail = 'employee2@company.com';
    } else if (cleanInput === 'emp2@company.com') {
      altEmail = 'employee2@company.com';
    } else if (cleanInput === 'employee3@company.com') {
      cleanInput = 'emp3@company.com';
      altEmail = 'employee3@company.com';
    } else if (cleanInput === 'emp3@company.com') {
      altEmail = 'employee3@company.com';
    }

    if (supabasePersistenceEnabled()) {
      try {
        syncSupabaseStaffToSqlite(await listSupabaseStaff());
      } catch (error) {
        // A Supabase hiccup must not take login down with it. The password is
        // checked against the bcrypt hash in the local users table immediately
        // below either way, so fall back to that copy instead of refusing to
        // authenticate — previously a saturated connection pool turned every
        // login attempt into a 503.
        console.error(
          'Could not refresh staff credentials from Supabase; verifying against the local copy:',
          error
        );
      }
    }

    const user = queryOne<{
      id: number;
      name: string;
      email: string;
      password_hash: string;
      role: 'admin' | 'employee' | 'client';
    }>('SELECT * FROM users WHERE LOWER(email) = ? OR LOWER(email) = ?', [cleanInput, altEmail]);

    if (!user) {
      res.status(401).json({ error: 'Invalid email or password' });
      return;
    }

    // Password is verified strictly against the stored bcrypt hash.
    // An earlier version fell back to plain string comparison against
    // hardcoded demo passwords ('admin@123' / 'employee@123'), which bypassed
    // hashing entirely. That fallback has been removed.
    if (!bcrypt.compareSync(password, user.password_hash)) {
      res.status(401).json({ error: 'Invalid email or password' });
      return;
    }

    const token = generateToken({
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
    });

    res.json({
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
      },
    });
  });

  // ---------------------------------------------------------------------------
  // Quick sign-in — opt-in, off unless QUICK_LOGIN_PIN is set
  // ---------------------------------------------------------------------------
  // The login screen used to carry a hardcoded `DEMO_ACCOUNTS` list. It was
  // removed (commit bdee917) for two reasons that still stand: it went stale
  // the moment somebody was hired, and it shipped every account's *password*
  // to anyone who could read the page — an admin-shaped door in a public
  // bundle.
  //
  // This is the replacement, and it keeps both properties the old one lacked:
  // the list is the live directory (so an employee created from the admin
  // panel is here on their first login), and no secret of any kind reaches the
  // browser. The PIN exists only in the server's environment; the browser
  // sends it and never stores it.
  //
  // With QUICK_LOGIN_PIN unset — the default, and the only setting that is
  // safe for an internet-facing deployment — both routes answer 404, so
  // nothing about the staff list is reachable without a token.
  const QUICK_LOGIN_WINDOW_MS = 15 * 60 * 1000;
  const QUICK_LOGIN_MAX_ATTEMPTS = 5;
  const quickLoginAttempts = new Map<string, { count: number; resetAt: number }>();

  function quickLoginEnabled(): boolean {
    const pin = process.env.QUICK_LOGIN_PIN;
    // A one-character PIN is brute-forceable in seconds, so short values are
    // treated as "not configured" rather than as protection.
    return Boolean(pin && pin.length >= 4);
  }

  /** Rate limit keyed by client address: an open PIN prompt is a door. */
  function quickLoginThrottled(key: string): boolean {
    const now = Date.now();
    const entry = quickLoginAttempts.get(key);
    if (!entry) return false;
    if (entry.resetAt < now) {
      quickLoginAttempts.delete(key);
      return false;
    }
    return entry.count >= QUICK_LOGIN_MAX_ATTEMPTS;
  }

  function recordQuickLoginAttempt(key: string): void {
    const now = Date.now();
    const entry = quickLoginAttempts.get(key);
    if (!entry || entry.resetAt < now) {
      quickLoginAttempts.set(key, { count: 1, resetAt: now + QUICK_LOGIN_WINDOW_MS });
      return;
    }
    entry.count += 1;
  }

  app.get('/api/auth/staff-directory', (_req: Request, res: Response) => {
    if (!quickLoginEnabled()) {
      res.status(404).json({ error: 'Not available' });
      return;
    }

    // Addresses and roles only — no ids a caller could aim a request at, no
    // hashes, and nothing resembling the PIN.
    const staff = queryAll<{ name: string; email: string; role: string }>(
      `SELECT name, email, role
         FROM users
        WHERE role IN ('admin', 'employee')
        ORDER BY CASE role WHEN 'admin' THEN 0 ELSE 1 END, name COLLATE NOCASE`
    );
    res.json({ staff });
  });

  app.post('/api/auth/quick-login', (req: Request, res: Response) => {
    if (!quickLoginEnabled()) {
      res.status(404).json({ error: 'Not available' });
      return;
    }

    const client = req.ip || 'unknown';
    if (quickLoginThrottled(client)) {
      res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
      return;
    }

    const { email, pin } = req.body || {};
    const target = String(email || '').trim().toLowerCase();
    const provided = String(pin || '').trim();
    if (!target || !provided) {
      res.status(400).json({ error: 'Choose an account and enter the sign-in PIN' });
      return;
    }

    // Constant-time comparison: a PIN whose check returns faster for a correct
    // first character can be walked one character at a time.
    const expected = Buffer.from(process.env.QUICK_LOGIN_PIN || '', 'utf8');
    const given = Buffer.from(provided, 'utf8');
    const pinMatches =
      expected.length === given.length && timingSafeEqual(expected, given);
    if (!pinMatches) {
      recordQuickLoginAttempt(client);
      res.status(401).json({ error: 'Incorrect PIN' });
      return;
    }

    const user = queryOne<{ id: number; name: string; email: string; role: string }>(
      `SELECT id, name, email, role
         FROM users
        WHERE LOWER(email) = ? AND role IN ('admin', 'employee')`,
      [target]
    );
    if (!user) {
      recordQuickLoginAttempt(client);
      res.status(401).json({ error: 'Unknown account' });
      return;
    }

    // Only failures count toward the limit, and a success clears them: staff
    // switch accounts constantly while testing, and locking the team out for
    // signing in five times in a quarter of an hour would punish exactly the
    // people the feature exists for.
    quickLoginAttempts.delete(client);

    // Loud, because a PIN grants a session with no password knowledge at all.
    console.warn(`[Auth] quick sign-in as ${user.email} (${user.role}) from ${client}`);

    res.json({
      token: generateToken({
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role as 'admin' | 'employee',
      }),
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
      },
    });
  });

  app.get('/api/auth/me', authenticateToken, (req: Request, res: Response) => {
    const user = queryOne<{
      id: number;
      name: string;
      email: string;
      role: 'admin' | 'employee' | 'client';
      created_at: string;
    }>('SELECT id, name, email, role, created_at FROM users WHERE id = ?', [req.user!.id]);

    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    res.json({ user });
  });

  app.patch('/api/auth/change-password', authenticateToken, (req: Request, res: Response) => {
    const { currentPassword, newPassword, confirmPassword } = req.body;

    if (!currentPassword || !newPassword) {
      res.status(400).json({ error: 'Current and new password are required' });
      return;
    }

    if (newPassword !== confirmPassword) {
      res.status(400).json({ error: 'New passwords do not match' });
      return;
    }

    if (newPassword.length < 6) {
      res.status(400).json({ error: 'Password must be at least 6 characters' });
      return;
    }

    const user = queryOne<{ id: number; password_hash: string }>(
      'SELECT id, password_hash FROM users WHERE id = ?',
      [req.user!.id]
    );

    if (!user || !bcrypt.compareSync(currentPassword, user.password_hash)) {
      res.status(400).json({ error: 'Incorrect current password' });
      return;
    }

    const newHash = bcrypt.hashSync(newPassword, 10);
    runQuery('UPDATE users SET password_hash = ? WHERE id = ?', [newHash, req.user!.id]);

    res.json({ success: true, message: 'Password updated successfully' });
  });

  // ==========================================
  // PUBLIC LEAD INTAKE API
  // ==========================================
  app.post('/api/leads', async (req: Request, res: Response) => {
    try {
      if (supabasePersistenceEnabled()) {
        await withClientFormConfigLock(async () => {
          syncSupabaseStaffToSqlite(await listSupabaseStaff());
          await syncAssignmentRulesToSupabase();
          await refreshWebsiteTypeAssignmentsFromSupabase();
          syncSupabaseClientFormFieldsToSqlite(await listSupabaseClientFormFields());
        });
      }
      const { name, email, phone, company, message, region, priority, estimated_value } = req.body;

      if (!name || !name.trim()) {
        res.status(400).json({ error: 'Name is required' });
        return;
      }
      if (!email || !email.trim() || !email.includes('@')) {
        res.status(400).json({ error: 'Valid email is required' });
        return;
      }
      if (!phone || !phone.trim()) {
        res.status(400).json({ error: 'Phone number is required' });
        return;
      }
      if (!region || !region.trim()) {
        res.status(400).json({ error: 'Region is required' });
        return;
      }

      // Server-side enforcement of mandatory admin-configured custom fields.
      // Every enabled required field must be present even if a caller omits
      // custom_values entirely.
      const customValues = req.body.custom_values;
      const requiredFields = queryAll<{ id: number; label: string; type: string }>(
        'SELECT id, label, type FROM client_form_fields WHERE enabled = 1 AND required = 1'
      );
      for (const field of requiredFields) {
        const value =
          customValues && typeof customValues === 'object'
            ? customValues[String(field.id)]
            : undefined;
        if (typeof value !== 'string' || !value.trim()) {
          res.status(400).json({ error: `"${field.label}" is required` });
          return;
        }
        if (field.type === 'number' && !/^\d+$/.test(value.trim())) {
          res.status(400).json({ error: `"${field.label}" must contain digits only` });
          return;
        }
      }
      const digitsOnlyFields = queryAll<{ id: number; label: string; type: string }>(
        "SELECT id, label, type FROM client_form_fields WHERE enabled = 1 AND type IN ('number', 'tel')"
      );
      for (const field of digitsOnlyFields) {
        const value = customValues && typeof customValues === 'object'
          ? customValues[String(field.id)]
          : undefined;
        if (typeof value !== 'string' || !value.trim()) continue;
        const valid = field.type === 'number'
          ? /^\d+$/.test(value.trim())
          : /^\+?[0-9() .-]*$/.test(value.trim()) && /\d/.test(value);
        if (!valid) {
          res.status(400).json({
            error: field.type === 'number'
              ? `"${field.label}" must contain digits only`
              : `"${field.label}" must contain a valid phone number using only digits and phone formatting characters`,
          });
          return;
        }
      }

      const validRegions = ['West', 'East', 'North', 'South', 'Other'];
      const matchedRegion = validRegions.find(
        (r) => r.toLowerCase() === region.trim().toLowerCase()
      ) || 'Other';

      const parsedValue = typeof estimated_value === 'number' ? estimated_value : (parseInt(estimated_value, 10) || 20000);
      const assignedPriority = priority && ['High', 'Medium', 'Low'].includes(priority)
        ? priority
        : (parsedValue >= 40000 ? 'High' : 'Medium');

      // 1. Fetch active rules sorted by priority ASC
      const rules = queryAll<any>(
        'SELECT * FROM assignment_rules WHERE is_active = 1 ORDER BY priority ASC'
      );

      // 2. Evaluate lead assignment using the deterministic rule engine
      const leadPayload = {
        name: name.trim(),
        email: email.trim(),
        phone: phone.trim(),
        company: company ? company.trim() : null,
        message: message ? message.trim() : null,
        region: matchedRegion,
        priority: assignedPriority,
        estimated_value: parsedValue,
      };

      // 2b. WEBSITE-TYPE ROUTING.
      //     The admin maps every website type on the client form to the
      //     employee(s) who build that kind of site (Employees page). The
      //     client's own selections are the most specific instruction we have,
      //     so they take precedence over the region rule engine below.
      const rawTypeIds = Array.isArray(req.body.website_type_ids) ? req.body.website_type_ids : [];
      const typeIds = [
        ...new Set(
          rawTypeIds
            .map((v: unknown) => Number(v))
            .filter((n: number) => Number.isInteger(n) && n > 0)
        ),
      ];

      const requirements: { id: number; label: string }[] = typeIds.length
        ? queryAll<{ id: number; label: string }>(
            `SELECT id, label FROM website_checklist
             WHERE enabled = 1 AND id IN (${typeIds.map(() => '?').join(', ')})
             ORDER BY sort_order ASC, id ASC`,
            typeIds
          )
        : [];

      // Every employee the admin mapped to any selected website type, ordered by
      // the website-type list itself (first selected type's employees first).
      // Lookup resolves each requirement in order and appends newly-seen
      // employee ids, so a type may route to a team and the primary owner is
      // still deterministic and matches admin expectations
      // (e.g. Restaurant -> Sara makes Sara primary when Restaurant is first).
      const responsibleUserIds: number[] = [];
      if (requirements.length) {
        const rows = queryAll<{ checklist_id: number; user_id: number }>(
          `SELECT wa.checklist_id, wa.user_id
            FROM website_type_assignments wa
            JOIN users u ON u.id = wa.user_id
            WHERE u.role = 'employee'
              AND wa.checklist_id IN (${requirements.map(() => '?').join(', ')})`,
          requirements.map((r) => r.id)
        );
        const idsByType = new Map<number, number[]>();
        for (const row of rows) {
          const list = idsByType.get(row.checklist_id) || [];
          list.push(row.user_id);
          idsByType.set(row.checklist_id, list);
        }
        const seen = new Set<number>();
        for (const req of requirements) {
          const ids = (idsByType.get(req.id) || []).sort((a, b) => a - b);
          for (const id of ids) {
            if (!seen.has(id)) {
              seen.add(id);
              responsibleUserIds.push(id);
            }
          }
        }
      }

      // Primary owner = first mapped employee (website-type routing); otherwise
      // leads are spread one per employee in turn. Region routing is gone.
      const assignedUserId: number | null =
        responsibleUserIds.length > 0 ? responsibleUserIds[0] : pickNextAssigneeEmployee();

      // The relevant employee owns the client; the admin is added as a co-owner
      // so every new client is also visible in the admin workspace. An admin who
      // is already the owner is not added twice.
      const coOwningAdmins = adminUserIds();
      const ownerAndCo = new Set<number>(
        [assignedUserId, ...responsibleUserIds].filter(
          (id): id is number => typeof id === 'number'
        )
      );
      const coAssigneeIds = [...ownerAndCo, ...coOwningAdmins].filter(
        (id): id is number => typeof id === 'number' && id !== assignedUserId
      );

      // 3. Insert lead
      const insertRes = runQuery(
        `INSERT INTO leads (name, email, phone, company, message, region, priority, estimated_value, source, status, assigned_to, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Website Form', 'New', ?, datetime('now'), datetime('now'))`,
        [
          leadPayload.name,
          leadPayload.email,
          leadPayload.phone,
          leadPayload.company,
          leadPayload.message,
          leadPayload.region,
          leadPayload.priority,
          leadPayload.estimated_value,
          assignedUserId,
        ]
      );

      const leadId = insertRes.lastInsertRowid;
      if (supabasePersistenceEnabled()) {
        try {
          const assignedEmail = assignedUserId === null
            ? null
            : queryOne<{ email: string }>('SELECT email FROM users WHERE id = ?', [assignedUserId])?.email || null;
          const employeeCoAssigneeEmails = coAssigneeIds.length
            ? queryAll<{ email: string }>(
                `SELECT email FROM users
                 WHERE role = 'employee' AND id IN (${coAssigneeIds.map(() => '?').join(', ')})`,
                coAssigneeIds
              ).map((row) => row.email)
            : [];
          await insertSupabaseLead({
            id: leadId,
            ...leadPayload,
            status: 'New',
            priority: leadPayload.priority,
            estimated_value: leadPayload.estimated_value,
            probability: Number(req.body.probability) || 50,
            expected_close_date: req.body.expected_close_date || null,
            assignedEmail,
            coAssigneeEmails: employeeCoAssigneeEmails,
            requirements: requirements.map((requirement) => ({
              checklist_id: requirement.id,
              label: requirement.label,
            })),
          });
        } catch (error) {
          console.error('Failed to insert lead into Supabase:', error);
          runQuery('DELETE FROM leads WHERE id = ?', [leadId]);
          res.status(503).json({ error: 'Unable to save the new lead to the database.' });
          return;
        }
      }

      // 4. Side effects: requirement snapshot, co-ownership, notifications.
      //    Delivery scope is deliberately narrow: ONLY the employees mapped to
      //    the client's requirements and the admin(s) ever hear about this
      //    lead. No other employee is notified or can see it.
      const requirementLabels = requirements.map((r) => r.label);
      const reqSuffix = requirementLabels.length > 0 ? ` — ${requirementLabels.join(', ')}` : '';

      for (const req of requirements) {
        runQuery(
          `INSERT OR IGNORE INTO lead_requirements (lead_id, checklist_id, label) VALUES (?, ?, ?)`,
          [leadId, req.id, req.label]
        );
      }

      for (const coId of coAssigneeIds) {
        runQuery(
          `INSERT OR IGNORE INTO lead_co_assignments (lead_id, user_id) VALUES (?, ?)`,
          [leadId, coId]
        );
      }

      // One notification per user, even if that user is both admin and a
      // responsible employee. Delegates to the notification module so the row
      // is mirrored to Supabase — a raw INSERT here would be wiped on the next
      // cold start, because the local sqlite is disposable on serverless.
      const notifiedUserIds = new Set<number>();
      const notify = (userId: number, message: string) => {
        if (!userId || notifiedUserIds.has(userId)) return;
        notifiedUserIds.add(userId);
        notifyUsers([userId], {
          type: 'lead',
          message,
          leadId,
          dedupeKey: `lead-created:${leadId}:${userId}`,
        });
      };

      if (assignedUserId) {
        notify(
          assignedUserId,
          requirementLabels.length > 0
            ? `New lead assigned: ${leadPayload.name} from ${leadPayload.company || 'N/A'}${reqSuffix}`
            : `New lead assigned: ${leadPayload.name} from ${leadPayload.company || 'N/A'}`
        );
      }
      for (const coId of coAssigneeIds) {
        notify(
          coId,
          requirementLabels.length > 0
            ? `Shared lead assigned: ${leadPayload.name} from ${leadPayload.company || 'N/A'}${reqSuffix}`
            : `New lead assigned: ${leadPayload.name} from ${leadPayload.company || 'N/A'}`
        );
      }

      // Admin notification. When the client picked several different website
      // types, the count is called out explicitly — e.g. "2 different
      // requirements: Restaurant & Food Ordering Website, Corporate /
      // Company Website".
      const adminMessage =
        requirementLabels.length >= 2
          ? `New lead: ${leadPayload.name} — ${requirementLabels.length} different requirements: ${requirementLabels.join(', ')}`
          : requirementLabels.length === 1
            ? `New lead: ${leadPayload.name} — Requirement: ${requirementLabels[0]}`
            : `New lead: ${leadPayload.name} from ${leadPayload.company || 'N/A'}`;

      for (const adminId of adminUserIds()) notify(adminId, adminMessage);

      // One batched name lookup shared by the initial activity note (below)
      // and the admin submission notification: one query per submission
      // instead of one query per employee (N+1).
      const namesById = new Map<number, string>();
      const nameLookupIds = [assignedUserId, ...coAssigneeIds].filter(
        (id): id is number => typeof id === 'number' && id > 0
      );
      if (nameLookupIds.length > 0) {
        for (const row of queryAll<{ id: number; name: string }>(
          `SELECT id, name FROM users WHERE id IN (${nameLookupIds.map(() => '?').join(', ')})`,
          nameLookupIds
        )) {
          namesById.set(row.id, row.name);
        }
      }

      if (assignedUserId) {
        const rep = namesById.get(assignedUserId);
        const routingNote =
          responsibleUserIds.length > 0
            ? `Lead created via Website Form and routed to ${rep || 'Representative'} by website-type requirement${requirementLabels.length > 1 ? 's' : ''} (${requirementLabels.join(', ')}).` +
              (coAssigneeIds.length > 0 ? ` Co-assigned to ${coAssigneeIds.length} additional employee${coAssigneeIds.length > 1 ? 's' : ''}.` : '')
            : `Lead created via Website Form and automatically assigned to ${rep || 'Representative'} via Region rule (${matchedRegion}).`;
        runQuery(
          `INSERT INTO activity_log (lead_id, author_id, note, created_at)
           VALUES (?, ?, ?, datetime('now'))`,
          [leadId, assignedUserId, routingNote]
        );
      } else {
        // Unassigned log — attribute to the first admin so the author FK holds
        // even when legacy user id 1 no longer exists.
        const systemAuthor = systemAuthorId();
        if (systemAuthor !== null) {
          runQuery(
            `INSERT INTO activity_log (lead_id, author_id, note, created_at)
             VALUES (?, ?, ?, datetime('now'))`,
            [
              leadId,
              systemAuthor,
              `Lead created via Website Form. Region (${matchedRegion}) did not match any active routing rules. Marked as Unassigned.`,
            ]
          );
        }
      }

      // 5. Trigger automated email marketing workflow (lead_created)
      await triggerEmailWorkflows('lead_created', {
        id: leadId,
        name: leadPayload.name,
        email: leadPayload.email,
        company: leadPayload.company,
        region: leadPayload.region,
        assigned_to: assignedUserId,
      });

      // 5b. Notify the CEO / admin Outbox about this client form submission.
      //     Non-blocking by design — never affects the client's response.
      const repIds = [assignedUserId, ...coAssigneeIds].filter(
        (id): id is number => typeof id === 'number' && id > 0
      );
      const assignedRepName = repIds.length
        ? repIds
            .map((id) => namesById.get(id))
            .filter((n): n is string => Boolean(n))
            .join(', ') || null
        : null;
      sendAdminSubmissionNotification(
        {
          id: leadId,
          name: leadPayload.name,
          email: leadPayload.email,
          phone: leadPayload.phone,
          company: leadPayload.company,
          message: leadPayload.message,
          region: leadPayload.region,
          priority: leadPayload.priority,
          estimated_value: leadPayload.estimated_value,
          status: 'New',
          source: 'Website Form',
        },
        customValues && typeof customValues === 'object'
          ? (customValues as Record<string, string>)
          : undefined,
        assignedRepName,
        requirementLabels
      );

      // 6. Trigger CRM task & activity automation engine
      await runAutomationsForEvent('lead_created', {
        leadId,
        name: leadPayload.name,
        email: leadPayload.email,
        company: leadPayload.company,
        region: leadPayload.region,
        assignedTo: assignedUserId,
        estimatedValue: leadPayload.estimated_value,
        source: 'Website Form',
      });

      // Make the "new lead" notifications durable before telling the browser
      // the submission worked.
      await flushNotificationMirrors();

      res.status(201).json({
        success: true,
        message: 'Lead submitted successfully',
        lead: {
          id: leadId,
          ...leadPayload,
          status: 'New',
          assigned_to: assignedUserId,
          website_requirements: requirementLabels,
          co_assigned_to: coAssigneeIds,
        },
      });
    } catch (err: any) {
      console.error('Error creating lead:', err);
      res.status(500).json({ error: 'Failed to process lead intake' });
    }
  });

  // PUBLIC: duplicate-email check for the intake form.
  // Returns a non-blocking hint so the UI can warn "Email already registered"
  // while still letting the client submit. Soft-deleted leads are ignored.
  app.get('/api/leads/check-email', (req: Request, res: Response) => {
    const email = String(req.query.email || '').trim().toLowerCase();
    if (!email || !email.includes('@')) {
      res.json({ exists: false, count: 0 });
      return;
    }
    try {
      const row = queryOne<{ count: number }>(
        'SELECT COUNT(*) as count FROM leads WHERE LOWER(TRIM(email)) = ? AND deleted_at IS NULL',
        [email]
      );
      const count = Number(row?.count || 0);
      res.json({ exists: count > 0, count });
    } catch (err) {
      console.error('Error checking duplicate email:', err);
      // Never block the form because the lookup failed.
      res.json({ exists: false, count: 0 });
    }
  });

  // ==========================================
  // COMPLAINTS (CRM staff + secure client links)
  // ==========================================
  app.get('/api/complaints', authenticateToken, async (req: Request, res: Response) => {
    const status = req.query.status;
    if (status !== 'Active' && status !== 'Resolved') {
      res.status(400).json({ error: 'status must be Active or Resolved' });
      return;
    }
    try {
      res.set('Cache-Control', 'no-store');
      res.json({ complaints: await listComplaints(req.user!, status) });
    } catch (error) {
      console.error('Failed to load complaints:', error);
      res.status(503).json({ error: 'Unable to load complaints.' });
    }
  });

  app.get('/api/complaints/clients', authenticateToken, async (req: Request, res: Response) => {
    try {
      res.set('Cache-Control', 'no-store');
      res.json({ clients: await listComplaintClients(req.user!) });
    } catch (error) {
      console.error('Failed to load complaint clients:', error);
      res.status(503).json({ error: 'Unable to load assigned clients.' });
    }
  });

  app.post('/api/complaints/clients/:leadId/open', authenticateToken, async (req: Request, res: Response) => {
    const leadId = Number(req.params.leadId);
    if (!Number.isSafeInteger(leadId) || leadId <= 0) {
      res.status(400).json({ error: 'Invalid client id' });
      return;
    }
    try {
      const complaint = await openComplaint(req.user!, leadId);
      if (!complaint) {
        res.status(404).json({ error: 'Client not found or you do not have access' });
        return;
      }
      res.status(complaint.created ? 201 : 200).json({ complaint });
    } catch (error) {
      console.error('Failed to open complaint:', error);
      res.status(503).json({ error: 'Unable to open this complaint.' });
    }
  });

  app.post('/api/complaints/:id/client-link', authenticateToken, async (req: Request, res: Response) => {
    try {
      const token = await rotateComplaintLink(req.user!, req.params.id);
      if (!token) {
        res.status(404).json({ error: 'Complaint not found or you do not have access' });
        return;
      }
      res.json({ link: `/client-complaint/${token}` });
    } catch (error) {
      console.error('Failed to generate client complaint link:', error);
      res.status(503).json({ error: 'Unable to generate a secure client link.' });
    }
  });

  // One-click chat invitation email: fetches the client's email from their
  // CRM lead record, mints a fresh secure client-session link, and sends a
  // branded "Open Complaint & Support Chat" button email — no copy/paste.
  // The send is recorded in CRM history twice: as an activity_log note on the
  // lead and as an email_logs Outbox row (subject/body/status).
  app.post('/api/complaints/:id/invite-email', authenticateToken, async (req: Request, res: Response) => {
    try {
      const context = await getComplaintInviteContext(req.user!, req.params.id);
      if (!context) {
        res.status(404).json({ error: 'Complaint not found or you do not have access' });
        return;
      }
      const clientEmail = (context.clientEmail || '').trim();
      if (!clientEmail.includes('@')) {
        res.status(400).json({
          error:
            'This client has no email address saved in the CRM. Add one on their lead profile, then resend the invite.',
        });
        return;
      }

      // Fresh secure token for THIS client's chat session (rotating revokes
      // any previously shared link for the same conversation).
      const token = await rotateComplaintLink(req.user!, req.params.id);
      if (!token) {
        res.status(404).json({ error: 'Complaint not found or you do not have access' });
        return;
      }

      // Absolute URL so the button works for clients outside this host.
      // APP_URL (see .env.example) is authoritative; fall back to the request.
      const base = (process.env.APP_URL || '')
        .trim()
        .replace(/\/+$/, '');
      const origin = base || `${req.protocol}://${req.get('host') || ''}`;
      const chatUrl = `${origin}/client-complaint/${token}`;

      const result = await sendComplaintInviteEmail({
        leadId: context.leadId,
        clientName: context.clientName,
        clientEmail,
        company: context.company,
        staffName: req.user!.name,
        staffEmail: req.user!.email,
        chatUrl,
      });

      // CRM history: who was invited, by whom, and the delivery outcome.
      runQuery(
        `INSERT INTO activity_log (lead_id, author_id, note, created_at)
         VALUES (?, ?, ?, datetime('now'))`,
        [
          context.leadId,
          req.user!.id,
          `✉️ Complaint chat invitation emailed to ${clientEmail} by ${req.user!.name} — subject: "${result.subject}" (status: ${result.status}).`,
        ]
      );

      res.json({
        success: true,
        email: clientEmail,
        status: result.status,
        subject: result.subject,
        link: `/client-complaint/${token}`,
      });
    } catch (error) {
      console.error('Failed to send complaint chat invite:', error);
      res.status(503).json({ error: 'Unable to send the chat invitation email.' });
    }
  });

  app.get('/api/complaints/:id/messages', authenticateToken, async (req: Request, res: Response) => {
    try {
      const messages = await getComplaintMessages(req.user!, req.params.id);
      if (!messages) {
        res.status(404).json({ error: 'Complaint not found or you do not have access' });
        return;
      }
      res.set('Cache-Control', 'no-store');
      res.json({ messages });
    } catch (error) {
      console.error('Failed to load complaint messages:', error);
      res.status(503).json({ error: 'Unable to load the conversation.' });
    }
  });

  app.post('/api/complaints/:id/messages', authenticateToken, async (req: Request, res: Response) => {
    const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
    const attachments = sanitizeAttachments(req.body?.attachments);
    if (!attachments) {
      res.status(400).json({
        error: 'Attachments are limited to 4 files per message (5 MB each: images, PDF, text, Office or zip).',
      });
      return;
    }
    if (body.length > 10000 || (!body && attachments.length === 0)) {
      res.status(400).json({ error: 'Message must contain 1 to 10,000 characters, or at least one attachment.' });
      return;
    }
    try {
      const sent = await sendStaffMessage(req.user!, req.params.id, body, attachments);
      if (!sent) {
        res.status(404).json({ error: 'Complaint not found or you do not have access' });
        return;
      }
      res.status(201).json({ success: true });
    } catch (error) {
      console.error('Failed to send complaint message:', error);
      res.status(503).json({ error: 'Unable to send the message.' });
    }
  });

  app.patch('/api/complaints/:id/resolve', authenticateToken, async (req: Request, res: Response) => {
    try {
      const resolved = await resolveComplaint(req.user!, req.params.id);
      if (!resolved) {
        res.status(404).json({ error: 'Active complaint not found or you do not have access' });
        return;
      }
      res.json({ success: true, status: 'Resolved' });
    } catch (error) {
      console.error('Failed to resolve complaint:', error);
      res.status(503).json({ error: 'Unable to resolve this complaint.' });
    }
  });

  // Complete chronological history for ONE complaint: every conversation turn
  // merged with every status change (opened / reassigned / closed / reopened),
  // oldest → newest. This is what powers the admin's complaint & chat history
  // views — never just the latest state.
  app.get('/api/complaints/:id/history', authenticateToken, async (req: Request, res: Response) => {
    try {
      const history = await getComplaintHistory(req.user!, req.params.id);
      if (!history) {
        res.status(404).json({ error: 'Complaint not found or you do not have access' });
        return;
      }
      res.set('Cache-Control', 'no-store');
      res.json({ history });
    } catch (error) {
      console.error('Failed to load complaint history:', error);
      res.status(503).json({ error: 'Unable to load the complaint history.' });
    }
  });

  // Admin: reassign a complaint's handler. The complaint handler mirrors the
  // client owner, so this reassigns the underlying client (lead) — the same
  // single source of truth the lead screen uses — and the database trigger
  // records a 'reassigned' event in complaint_events automatically.
  app.patch(
    '/api/complaints/:id/reassign',
    authenticateToken,
    requireAdmin,
    async (req: Request, res: Response) => {
      try {
        const target = req.body?.assigned_to;
        const parsedTarget =
          target === null || target === undefined || target === '' ? null : Number(target);
        if (
          parsedTarget !== null &&
          (!Number.isSafeInteger(parsedTarget) || !getStaffMember(parsedTarget))
        ) {
          res.status(400).json({ error: 'New handler must be an active admin or employee' });
          return;
        }

        // Resolve the complaint (and its client) with access checks.
        let leadId: number | null = null;
        if (supabasePersistenceEnabled()) {
          if (typeof req.params.id === 'string' && /^[0-9a-f-]{36}$/i.test(req.params.id)) {
            const found = await getPool().query<{ lead_hex: string }>(
              `SELECT right(l.id::text, 12) AS lead_hex
               FROM public.complaints co JOIN public.clients l ON l.id = co.lead_id
               WHERE co.id = $1::uuid AND l.deleted_at IS NULL`,
              [req.params.id]
            );
            if (found.rowCount) {
              const hex = Number.parseInt(found.rows[0].lead_hex, 16);
              if (Number.isSafeInteger(hex) && hex > 0) leadId = hex;
            }
          }
        } else {
          const match = String(req.params.id).match(/^complaint-(\d+)$/);
          if (match) {
            const found = queryOne<{ lead_id: number }>(
              `SELECT c.lead_id FROM complaints c
               JOIN leads l ON l.id = c.lead_id
               WHERE c.id = ? AND l.deleted_at IS NULL`,
              [Number(match[1])]
            );
            if (found) leadId = found.lead_id;
          }
        }
        if (!leadId) {
          res.status(404).json({ error: 'Complaint not found or you do not have access' });
          return;
        }

        const lead = queryOne<{
          id: number;
          assigned_to: number | null;
          name: string;
          company: string | null;
        }>(
          'SELECT id, assigned_to, name, company FROM leads WHERE id = ? AND deleted_at IS NULL',
          [leadId]
        );
        if (!lead) {
          res.status(404).json({ error: 'Client not found' });
          return;
        }
        if (parsedTarget === lead.assigned_to) {
          res.json({ success: true, assigned_to: lead.assigned_to, unchanged: true });
          return;
        }

        if (supabasePersistenceEnabled()) {
          const assignee =
            parsedTarget === null
              ? null
              : queryOne<{ email: string }>('SELECT email FROM users WHERE id = ?', [parsedTarget]);
          if (parsedTarget !== null && !assignee) {
            res.status(400).json({ error: 'New handler must be active staff.' });
            return;
          }
          await mirrorLeadAssignmentToSupabase(leadId, assignee?.email || null, {
            clearCoAssignments: true,
          });
        }

        // Manual reassignment replaces website-type co-ownership, exactly like
        // the lead screen's reassign dropdown does.
        runQuery('DELETE FROM lead_co_assignments WHERE lead_id = ?', [leadId]);
        runQuery(`UPDATE leads SET assigned_to = ?, updated_at = datetime('now') WHERE id = ?`, [
          parsedTarget,
          leadId,
        ]);

        const newRep = parsedTarget
          ? queryOne<{ name: string }>('SELECT name FROM users WHERE id = ?', [parsedTarget])
          : null;
        if (parsedTarget) {
          notifyUsers([parsedTarget], {
            type: 'complaint',
            message: `New client assigned: ${lead.name} from ${lead.company || 'N/A'}`,
            leadId,
          });
          await flushNotificationMirrors();
        }
        runQuery(
          `INSERT INTO activity_log (lead_id, author_id, note, created_at)
           VALUES (?, ?, ?, datetime('now'))`,
          [
            leadId,
            req.user!.id,
            parsedTarget
              ? `Complaint handler reassigned to ${newRep?.name || 'User #' + parsedTarget} by ${req.user!.name}.`
              : `Complaint handler cleared by ${req.user!.name}.`,
          ]
        );

        res.json({ success: true, assigned_to: parsedTarget });
      } catch (error) {
        console.error('Failed to reassign complaint:', error);
        res.status(503).json({ error: 'Unable to reassign this complaint.' });
      }
    }
  );

  app.get('/api/public/complaints/:token', async (req: Request, res: Response) => {
    try {
      const complaint = await getPublicComplaint(req.params.token);
      if (!complaint) {
        res.status(404).json({ error: 'This client conversation link is invalid or no longer active.' });
        return;
      }
      res.set('Cache-Control', 'no-store');
      res.json({ complaint });
    } catch (error) {
      console.error('Failed to load public complaint conversation:', error);
      res.status(503).json({ error: 'Unable to load this conversation.' });
    }
  });

  app.post('/api/public/complaints/:token/messages', async (req: Request, res: Response) => {
    const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
    const attachments = sanitizeAttachments(req.body?.attachments);
    if (!attachments) {
      res.status(400).json({
        error: 'Attachments are limited to 4 files per message (5 MB each: images, PDF, text, Office or zip).',
      });
      return;
    }
    if (body.length > 10000 || (!body && attachments.length === 0)) {
      res.status(400).json({ error: 'Message must contain 1 to 10,000 characters, or at least one attachment.' });
      return;
    }
    try {
      const sent = await sendPublicComplaintMessage(req.params.token, body, attachments);
      if (!sent) {
        res.status(404).json({ error: 'This client conversation link is invalid or no longer active.' });
        return;
      }
      res.status(201).json({ success: true });
    } catch (error) {
      console.error('Failed to save client complaint message:', error);
      res.status(503).json({ error: 'Unable to send your message.' });
    }
  });

  // ==========================================
  // LEADS LIST & DETAIL (Role Enforced)
  // ==========================================
  app.get('/api/leads', authenticateToken, async (req: Request, res: Response) => {
    if (supabasePersistenceEnabled()) {
      try {
        await syncSupabaseLeadAssignmentsToSqlite();
      } catch (error) {
        console.error('Failed to refresh lead assignments from Supabase:', error);
        res.status(503).json({ error: 'Unable to load current lead assignments.' });
        return;
      }
    }
    const user = req.user!;
    const { status, employeeId, region, search } = req.query;

    let sql = `
      SELECT l.*, 
             u.name as assigned_to_name, 
             u.email as assigned_to_email,
             c.name as company_name_full,
             c.domain as company_domain,
             c.industry as company_industry,
             ct.name as contact_name_full,
             ct.role_title as contact_role,
             ct.phone as contact_phone,
             (SELECT COUNT(*) FROM activity_log WHERE lead_id = l.id) as notes_count,
             (SELECT COUNT(*) FROM email_logs WHERE lead_id = l.id) as emails_count,
             (SELECT COUNT(*) FROM tasks WHERE lead_id = l.id) as tasks_count,
             (SELECT COUNT(*) FROM tasks WHERE lead_id = l.id AND status = 'pending') as pending_tasks_count,
             (SELECT GROUP_CONCAT(label, ', ') FROM lead_requirements WHERE lead_id = l.id) as website_requirements
      FROM leads l
      LEFT JOIN users u ON l.assigned_to = u.id
      LEFT JOIN companies c ON l.company_id = c.id
      LEFT JOIN contacts ct ON l.contact_id = ct.id
      WHERE 1=1 AND l.deleted_at IS NULL
    `;
    const params: any[] = [];

    // CRITICAL SECURITY REQUIREMENT:
    // Employees only ever see leads they own OR co-own (co-ownership is
    // created when a client's requirements span several employees).
    // Everyone else never sees the lead.
    const { clause: employeeAccessClause, params: accessParams } = leadAccessFilter(user);
    if (employeeAccessClause) {
      sql += employeeAccessClause;
      params.push(...accessParams);
    } else if (user.role === 'admin') {
      // Admin filter by employee (includes co-owned leads)
      if (employeeId) {
        if (employeeId === 'unassigned') {
          sql += ' AND l.assigned_to IS NULL';
        } else {
          sql +=
            ' AND (l.assigned_to = ? OR EXISTS (SELECT 1 FROM lead_co_assignments c WHERE c.lead_id = l.id AND c.user_id = ?))';
          params.push(Number(employeeId), Number(employeeId));
        }
      }
    }

    if (status && typeof status === 'string' && status !== 'all') {
      sql += ' AND l.status = ?';
      params.push(status);
    }

    if (region && typeof region === 'string' && region !== 'all') {
      sql += ' AND l.region = ?';
      params.push(region);
    }

    if (search && typeof search === 'string' && search.trim()) {
      const q = `%${search.trim().toLowerCase()}%`;
      sql += ' AND LOWER(l.name) LIKE ?';
      params.push(q);
    }

    sql += ' ORDER BY l.created_at DESC';

    const leads = queryAll(sql, params);
    res.json({ leads });
  });

  app.get('/api/leads/deleted', authenticateToken, requireAdmin, async (req: Request, res: Response) => {
    if (supabasePersistenceEnabled()) {
      try {
        await syncSupabaseLeadAssignmentsToSqlite();
      } catch (error) {
        console.error('Failed to refresh deleted-lead assignments from Supabase:', error);
        res.status(503).json({ error: 'Unable to load current lead assignments.' });
        return;
      }
    }
    const leads = queryAll(
      `SELECT l.*, u.name as assigned_to_name, u.email as assigned_to_email
       FROM leads l
       LEFT JOIN users u ON l.assigned_to = u.id
       WHERE l.deleted_at IS NOT NULL
       ORDER BY l.deleted_at DESC`
    );
    res.json({ leads });
  });

  // Final Leads: admin-picked leads to actively work on. The main /api/leads
  // list keeps showing everything; this endpoint returns only the flagged set.
  app.get('/api/leads/final', authenticateToken, requireAdmin, async (req: Request, res: Response) => {
    if (supabasePersistenceEnabled()) {
      try {
        await syncSupabaseLeadAssignmentsToSqlite();
      } catch (error) {
        console.error('Failed to refresh final-lead assignments from Supabase:', error);
        res.status(503).json({ error: 'Unable to load current lead assignments.' });
        return;
      }
    }
    const leads = queryAll(
      `SELECT l.*, u.name as assigned_to_name, u.email as assigned_to_email,
              (SELECT COUNT(*) FROM activity_log WHERE lead_id = l.id) as notes_count,
              (SELECT COUNT(*) FROM email_logs WHERE lead_id = l.id) as emails_count
       FROM leads l
       LEFT JOIN users u ON l.assigned_to = u.id
       WHERE l.deleted_at IS NULL AND COALESCE(l.is_final, 0) = 1
       ORDER BY l.updated_at DESC`
    );
    res.json({ leads });
  });

  // Mark (or unmark) a lead as final. Admin only.
  app.patch('/api/leads/:id/final', authenticateToken, requireAdmin, async (req: Request, res: Response) => {
    const leadId = Number(req.params.id);
    if (!Number.isSafeInteger(leadId) || leadId <= 0) {
      res.status(400).json({ error: 'Invalid lead id' });
      return;
    }
    const isFinal = req.body?.is_final === undefined ? true : Boolean(req.body.is_final);
    const lead = queryOne<any>('SELECT * FROM leads WHERE id = ? AND deleted_at IS NULL', [leadId]);
    if (!lead) {
      res.status(404).json({ error: 'Lead not found' });
      return;
    }
    if (supabasePersistenceEnabled()) {
      try {
        const assignee = lead.assigned_to === null
          ? null
          : queryOne<{ email: string }>('SELECT email FROM users WHERE id = ?', [lead.assigned_to]);
        if (lead.assigned_to !== null && !assignee) {
          res.status(400).json({ error: 'Lead handler is not active staff.' });
          return;
        }
        await mirrorLeadAssignmentToSupabase(leadId, assignee?.email || null, { is_final: isFinal });
      } catch (error) {
        console.error('Failed to persist final-lead flag in Supabase:', error);
        res.status(503).json({ error: 'Unable to save the final-lead flag to the database.' });
        return;
      }
    }
    runQuery(`UPDATE leads SET is_final = ?, updated_at = datetime('now') WHERE id = ?`, [isFinal ? 1 : 0, leadId]);
    const user = req.user!;
    runQuery(
      `INSERT INTO activity_log (lead_id, author_id, note, created_at)
       VALUES (?, ?, ?, datetime('now'))`,
      [leadId, user.id, isFinal ? `Lead marked as Final by ${user.name}.` : `Lead removed from Final Leads by ${user.name}.`]
    );
    const updatedLead = queryOne<any>(
      `SELECT l.*, u.name as assigned_to_name, u.email as assigned_to_email
       FROM leads l
       LEFT JOIN users u ON l.assigned_to = u.id
       WHERE l.id = ?`,
      [leadId]
    );
    res.json({ success: true, lead: updatedLead });
  });

  app.get('/api/leads/:id', authenticateToken, async (req: Request, res: Response) => {
    if (supabasePersistenceEnabled()) {
      try {
        await syncSupabaseLeadAssignmentsToSqlite();
      } catch (error) {
        console.error('Failed to refresh lead details from Supabase:', error);
        res.status(503).json({ error: 'Unable to load the current lead assignment.' });
        return;
      }
    }
    // The lead page lists this deal's tasks, so they must come from the durable
    // store too — otherwise a recycled instance would show a different set here
    // than on the Tasks page for the same record.
    await refreshTasks();
    const leadId = Number(req.params.id);
    const user = req.user!;

    const lead = queryOne<any>(
      `SELECT l.*, u.name as assigned_to_name, u.email as assigned_to_email,
              c.name as company_name_full, c.domain as company_domain, c.industry as company_industry, c.size as company_size,
              ct.name as contact_name_full, ct.role_title as contact_role, ct.phone as contact_phone
       FROM leads l
       LEFT JOIN users u ON l.assigned_to = u.id
       LEFT JOIN companies c ON l.company_id = c.id
       LEFT JOIN contacts ct ON l.contact_id = ct.id
       WHERE l.id = ? AND l.deleted_at IS NULL`,
      [leadId]
    );

    if (!lead) {
      res.status(404).json({ error: 'Lead not found' });
      return;
    }

    // Role check: an employee may only open a lead they own or co-own.
    if (!userCanAccessLead(user, leadId, lead.assigned_to)) {
      res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
      return;
    }

    const requirements = queryAll<{ checklist_id: number; label: string }>(
      `SELECT checklist_id, label FROM lead_requirements WHERE lead_id = ? ORDER BY id ASC`,
      [leadId]
    );

    // Everyone responsible for this lead: primary owner first, then co-owners.
    const team = queryAll<{ id: number; name: string; role: string; is_primary: number }>(
      `SELECT u.id, u.name, u.role, 1 as is_primary
       FROM leads l JOIN users u ON u.id = l.assigned_to
       WHERE l.id = ?
       UNION
       SELECT u.id, u.name, u.role, 0 as is_primary
       FROM lead_co_assignments ca JOIN users u ON u.id = ca.user_id
       WHERE ca.lead_id = ?
         AND NOT EXISTS (SELECT 1 FROM leads l2 WHERE l2.id = ? AND l2.assigned_to = ca.user_id)
       ORDER BY is_primary DESC, u.name ASC`,
      [leadId, leadId, leadId]
    );

    const notes = queryAll(
      `SELECT a.*, COALESCE(a.author_name, u.name, 'System') as author_name,
              COALESCE(a.author_role, u.role, 'system') as author_role
       FROM activity_log a
       LEFT JOIN users u ON a.author_id = u.id
       WHERE a.lead_id = ?
       ORDER BY a.created_at DESC`,
      [leadId]
    );

    const emailLogs = queryAll(
      `SELECT e.*, w.name as workflow_name
       FROM email_logs e
       LEFT JOIN email_workflows w ON e.workflow_id = w.id
       WHERE e.lead_id = ?
       ORDER BY e.sent_at DESC`,
      [leadId]
    );

    // Same ordering as GET /api/tasks: work still to do first, completed last,
    // so the lead's Tasks tab and the main Tasks menu present identical rows.
    const tasks = queryAll(
      `SELECT t.*, u.name as assigned_to_name
       FROM tasks t
       LEFT JOIN users u ON t.assigned_to = u.id
       WHERE t.lead_id = ?
       ORDER BY CASE WHEN t.status = 'completed' THEN 1 ELSE 0 END, t.due_date ASC, t.id DESC`,
      [leadId]
    );

    // Dynamic risk assessment
    const riskAssessment = calculateDealRiskHeuristics(lead, notes, tasks);

    // Parse handoff packet if available
    let parsedHandoff = null;
    if (lead.handoff_packet) {
      try {
        parsedHandoff = typeof lead.handoff_packet === 'string' ? JSON.parse(lead.handoff_packet) : lead.handoff_packet;
      } catch (e) {
        parsedHandoff = null;
      }
    }

    res.json({
      lead: {
        ...lead,
        ai_score: riskAssessment.ai_score,
        risk_level: riskAssessment.risk_level,
        risk_reasons: JSON.stringify(riskAssessment.risk_reasons),
      },
      notes,
      emailLogs,
      tasks,
      riskAssessment,
      handoffPacket: parsedHandoff,
      requirements,
      assignmentTeam: team,
    });
  });

  app.patch('/api/leads/:id', authenticateToken, async (req: Request, res: Response) => {
    try {
      const leadId = Number(req.params.id);
      const user = req.user!;
      const {
        name,
        email,
        phone,
        company,
        message,
        region,
        status,
        assigned_to,
        priority,
        estimated_value,
        probability,
        expected_close_date,
        company_id,
        contact_id,
      } = req.body;

      const lead = queryOne<any>('SELECT * FROM leads WHERE id = ?', [leadId]);
      if (!lead) {
        res.status(404).json({ error: 'Lead not found' });
        return;
      }

      // Security check: an employee can only edit a lead they own or co-own
      // (co-owners come from website-type routing), and cannot reassign it.
      if (user.role === 'employee') {
        if (!userCanAccessLead(user, leadId, lead.assigned_to)) {
          res.status(403).json({ error: 'Forbidden: You can only edit your own leads' });
          return;
        }
        if (assigned_to !== undefined && assigned_to !== user.id) {
          res.status(403).json({ error: 'Forbidden: Employees cannot reassign leads' });
          return;
        }
      }

      const validStatuses = [
        'New',
        'Contacted',
        'Demo Scheduled',
        'Negotiation',
        'Closed Won',
        'Closed Lost',
      ];

      let statusChanged = false;
      let newStatus = lead.status;
      if (status && validStatuses.includes(status) && status !== lead.status) {
        newStatus = status;
        statusChanged = true;
      }

      let reassigned = false;
      let newAssignedTo = lead.assigned_to;
      if (user.role === 'admin' && assigned_to !== undefined) {
        const parsedAssigned = assigned_to === null || assigned_to === '' ? null : Number(assigned_to);
        // The new handler must be live staff (admin or employee) or the pool.
        // A deleted account id is rejected so the lead can never point at an
        // employee who no longer exists in any dropdown.
        if (parsedAssigned !== null && !getStaffMember(parsedAssigned)) {
          res.status(400).json({ error: 'New handler must be an active admin or employee' });
          return;
        }
        if (parsedAssigned !== lead.assigned_to) {
          newAssignedTo = parsedAssigned;
          reassigned = true;
        }
      }

      let newPriority = lead.priority || 'Medium';
      let priorityChanged = false;
      if (priority && ['High', 'Medium', 'Low'].includes(priority) && priority !== lead.priority) {
        newPriority = priority;
        priorityChanged = true;
      }

      let newEstimatedValue = lead.estimated_value !== undefined && lead.estimated_value !== null ? lead.estimated_value : 15000;
      let valueChanged = false;
      if (estimated_value !== undefined && estimated_value !== null && Number(estimated_value) >= 0) {
        const numVal = Math.round(Number(estimated_value));
        if (numVal !== lead.estimated_value) {
          newEstimatedValue = numVal;
          valueChanged = true;
        }
      }

      const newProbability = probability !== undefined ? Math.min(100, Math.max(0, Number(probability))) : (lead.probability || 50);
      const newCloseDate = expected_close_date !== undefined ? expected_close_date : lead.expected_close_date;
      const newCompanyId = company_id !== undefined ? (company_id ? Number(company_id) : null) : lead.company_id;
      const newContactId = contact_id !== undefined ? (contact_id ? Number(contact_id) : null) : lead.contact_id;
      const newName = name !== undefined && name.trim() ? name.trim() : lead.name;
      const newEmail = email !== undefined && email.trim() ? email.trim() : lead.email;
      const newPhone = phone !== undefined ? phone.trim() : lead.phone;
      const newCompany = company !== undefined ? company.trim() : lead.company;
      const newMessage = message !== undefined ? message : lead.message;
      const newRegion = region !== undefined && region.trim() ? region.trim() : lead.region;

      if (supabasePersistenceEnabled()) {
        try {
          const assignee = newAssignedTo === null
            ? null
            : queryOne<{ email: string }>('SELECT email FROM users WHERE id = ?', [newAssignedTo]);
          if (newAssignedTo !== null && !assignee) {
            res.status(400).json({ error: 'New handler must be active staff.' });
            return;
          }
          await mirrorLeadAssignmentToSupabase(leadId, assignee?.email || null, {
            name: newName,
            email: newEmail,
            phone: newPhone,
            company: newCompany,
            message: newMessage,
            region: newRegion,
            status: newStatus,
            priority: newPriority,
            estimated_value: Number(newEstimatedValue),
            probability: newProbability,
            expected_close_date: newCloseDate || null,
            clearCoAssignments: reassigned,
          });
        } catch (error) {
          console.error('Failed to persist lead changes in Supabase:', error);
          res.status(503).json({ error: 'Unable to save lead changes to the database.' });
          return;
        }
      }

      // Perform update
      runQuery(
        `UPDATE leads 
         SET name = ?, email = ?, phone = ?, company = ?, message = ?, region = ?,
             status = ?, assigned_to = ?, priority = ?, estimated_value = ?,
             probability = ?, expected_close_date = ?, company_id = ?, contact_id = ?,
             updated_at = datetime('now') 
         WHERE id = ?`,
        [newName, newEmail, newPhone, newCompany, newMessage, newRegion, newStatus, newAssignedTo, newPriority, newEstimatedValue, newProbability, newCloseDate, newCompanyId, newContactId, leadId]
      );

      // Log priority or value changes
      if (priorityChanged) {
        runQuery(
          `INSERT INTO activity_log (lead_id, author_id, note, created_at)
           VALUES (?, ?, ?, datetime('now'))`,
          [leadId, user.id, `Priority updated to ${newPriority} by ${user.name}.`]
        );
      }
      if (valueChanged) {
        runQuery(
          `INSERT INTO activity_log (lead_id, author_id, note, created_at)
           VALUES (?, ?, ?, datetime('now'))`,
          [leadId, user.id, `Estimated deal value adjusted to $${newEstimatedValue.toLocaleString()} by ${user.name}.`]
        );
      }

      // Handle Reassignment
      if (reassigned) {
        // A manual reassignment is an explicit "this person owns it now"
        // decision, so it replaces any co-ownership created by website-type
        // routing instead of silently leaving stale co-owners behind.
        const clearedCo = runQuery('DELETE FROM lead_co_assignments WHERE lead_id = ?', [leadId]).changes;

        if (newAssignedTo) {
          const newRep = queryOne<{ name: string }>('SELECT name FROM users WHERE id = ?', [newAssignedTo]);
          const notifMsg = `New lead assigned: ${lead.name} from ${lead.company || 'N/A'}`;
          // The new owner hears about it, and so does every administrator:
          // reassigning a client is a change of responsibility, not a quiet
          // bookkeeping edit. The person who made the change is excluded.
          const reassignmentAudience = new Set<number>([Number(newAssignedTo)]);
          for (const adminId of adminUserIds(user.id)) reassignmentAudience.add(adminId);
          notifyUsers([...reassignmentAudience], {
            type: 'assignment',
            message:
              Number(newAssignedTo) === Number(user.id)
                ? notifMsg
                : `${notifMsg} (assigned by ${user.name || 'a team member'}).`,
            leadId,
            dedupeKey: recentKey(`lead-reassigned:${leadId}:${newAssignedTo}`),
          });

          runQuery(
            `INSERT INTO activity_log (lead_id, author_id, note, created_at)
             VALUES (?, ?, ?, datetime('now'))`,
            [
              leadId,
              user.id,
              `Lead reassigned to ${newRep ? newRep.name : 'User #' + newAssignedTo} by ${user.name}.` +
                (clearedCo > 0 ? ` ${clearedCo} co-assignment${clearedCo > 1 ? 's' : ''} cleared.` : ''),
            ]
          );
        } else {
          runQuery(
            `INSERT INTO activity_log (lead_id, author_id, note, created_at)
             VALUES (?, ?, ?, datetime('now'))`,
            [leadId, user.id, `Lead unassigned by ${user.name}.`]
          );
        }
      }

      // Handle Status Change
      if (statusChanged) {
        runQuery(
          `INSERT INTO activity_log (lead_id, author_id, note, created_at)
           VALUES (?, ?, ?, datetime('now'))`,
          [leadId, user.id, `Status updated from "${lead.status}" to "${newStatus}" by ${user.name}.`]
        );

        // Tell the people who own this client plus every administrator — and
        // never the person who made the change, who already knows. A status
        // flip is a real change in what happens next to a deal, so it is not
        // treated as routine noise.
        notifyUsers(leadAudience(leadId, user.id), {
          type: 'client',
          message: `${lead.name}${lead.company ? ` (${lead.company})` : ''}: status changed from ${lead.status} to ${newStatus} by ${user.name}.`,
          leadId,
          dedupeKey: recentKey(
            `client-status:${leadId}:${lead.status}->${newStatus}:${user.id}`
          ),
        });

        // Trigger corresponding email marketing workflow
        const statusSlugMap: Record<string, string> = {
          Contacted: 'status_contacted',
          'Demo Scheduled': 'status_demo_scheduled',
          Negotiation: 'status_negotiation',
          'Closed Won': 'status_closed_won',
          'Closed Lost': 'status_closed_lost',
        };
        const triggerKey = statusSlugMap[newStatus];
        if (triggerKey) {
          await triggerEmailWorkflows(triggerKey, {
            id: leadId,
            name: lead.name,
            email: lead.email,
            company: lead.company,
            region: lead.region,
            assigned_to: newAssignedTo,
          });

          // Trigger automated task & activity creation for status transition
          await runAutomationsForEvent(triggerKey, {
            leadId,
            name: lead.name,
            email: lead.email,
            company: lead.company,
            region: lead.region,
            assignedTo: newAssignedTo,
            estimatedValue: newEstimatedValue,
            status: newStatus,
            authorId: user.id,
          });
        }

        // PRD Requirement: Generate customer success handoff packet on Won deal
        if (newStatus === 'Closed Won') {
          try {
            const existingNotes = queryAll(
              `SELECT a.*, COALESCE(a.author_name, u.name, 'System') as author_name
               FROM activity_log a LEFT JOIN users u ON a.author_id = u.id WHERE a.lead_id = ?`,
              [leadId]
            );
            const handoff = await generateWonHandoffDossier(
              { ...lead, estimated_value: newEstimatedValue },
              existingNotes,
              user.name
            );
            runQuery(`UPDATE leads SET handoff_packet = ? WHERE id = ?`, [JSON.stringify(handoff), leadId]);
            runQuery(
              `INSERT INTO activity_log (lead_id, author_id, note, created_at)
               VALUES (?, ?, ?, datetime('now'))`,
              [leadId, user.id, `🎉 Deal Won! AI Customer Success Handoff Packet generated with full onboarding context.`]
            );
          } catch (err) {
            console.error('Failed to generate handoff dossier on Won:', err);
          }
        }
      }

      const updatedLead = queryOne<any>(
        `SELECT l.*, u.name as assigned_to_name, u.email as assigned_to_email
         FROM leads l
         LEFT JOIN users u ON l.assigned_to = u.id
         WHERE l.id = ?`,
        [leadId]
      );

      // Persist the status/assignment notifications before answering.
      await flushNotificationMirrors();

      res.json({ success: true, lead: updatedLead });
    } catch (err: any) {
      console.error('Error updating lead:', err);
      res.status(500).json({ error: 'Failed to update lead' });
    }
  });

  // Add note to lead
  app.post('/api/leads/:id/notes', authenticateToken, (req: Request, res: Response) => {
    const leadId = Number(req.params.id);
    const user = req.user!;
    const { note } = req.body;

    if (!note || !note.trim()) {
      res.status(400).json({ error: 'Note text cannot be empty' });
      return;
    }

    const lead = queryOne<any>('SELECT * FROM leads WHERE id = ?', [leadId]);
    if (!lead) {
      res.status(404).json({ error: 'Lead not found' });
      return;
    }

    if (!userCanAccessLead(user, leadId, lead.assigned_to)) {
      res.status(403).json({ error: 'Forbidden: You cannot comment on this lead' });
      return;
    }

    const insertRes = runQuery(
      `INSERT INTO activity_log (lead_id, author_id, note, created_at)
       VALUES (?, ?, ?, datetime('now'))`,
      [leadId, user.id, note.trim()]
    );

    // Update lead's updated_at
    runQuery(`UPDATE leads SET updated_at = datetime('now') WHERE id = ?`, [leadId]);

    const createdNote = queryOne<any>(
      `SELECT a.*, COALESCE(a.author_name, u.name, 'System') as author_name,
              COALESCE(a.author_role, u.role, 'system') as author_role
       FROM activity_log a
       LEFT JOIN users u ON a.author_id = u.id
       WHERE a.id = ?`,
      [insertRes.lastInsertRowid]
    );

    res.status(201).json({ success: true, note: createdNote });
  });

  // ==========================================
  // SOFT DELETE / RESTORE LEADS (Admin Only)
  // ==========================================
  app.delete('/api/leads/:id', authenticateToken, requireAdmin, async (req: Request, res: Response) => {
    const leadId = Number(req.params.id);
    const lead = queryOne<any>('SELECT * FROM leads WHERE id = ? AND deleted_at IS NULL', [leadId]);
    if (!lead) {
      res.status(404).json({ error: 'Lead not found' });
      return;
    }

    const deletedAt = new Date().toISOString();
    // Best-effort Supabase mirror: the local delete must proceed even if the
    // remote update fails (lead may not exist in Supabase, or Supabase may be
    // unreachable). We log the failure but do not block the deletion.
    if (supabasePersistenceEnabled()) {
      try {
        await setSupabaseLeadDeleted({
          leadId,
          name: lead.name,
          deletedAt,
          sheetRowId: lead.sheet_row_id || null,
          deletedBy: req.user!.name,
        });
      } catch (error) {
        console.error('Failed to persist lead deletion in Supabase (continuing locally):', error);
      }
    }
    runQuery('UPDATE leads SET deleted_at = ?, updated_at = ? WHERE id = ?', [
      deletedAt,
      deletedAt,
      leadId,
    ]);

    // The Google Sheet is the source of truth for Agent Leads, so tombstone
    // this lead: otherwise the next sync would re-import it from the sheet and
    // it would reappear after the admin deleted it.
    suppressLead({
      id: leadId,
      name: lead.name,
      sheet_row_id: lead.sheet_row_id || null,
      deletedBy: req.user!.name,
    });

    // If this lead came from the Agent Leads sheet, drop its row there too.
    let googleSheets = null;
    const sourceBufferRow = queryOne<{ id: number; sheet_row_id: string }>(
      'SELECT id, sheet_row_id FROM sheets_buffer WHERE LOWER(TRIM(name)) = ?',
      [(lead.name || '').trim().toLowerCase()]
    );
    if (sourceBufferRow) {
      googleSheets = await deleteRowFromGoogleSheet(
        lead.name,
        sourceBufferRow.sheet_row_id || lead.sheet_row_id || null
      );
      deleteSheetRow(sourceBufferRow.id);
    }

    runQuery(
      `INSERT INTO activity_log (lead_id, author_id, note, created_at)
       VALUES (?, ?, ?, datetime('now'))`,
      [leadId, req.user!.id, `Lead soft-deleted by ${req.user!.name}.`]
    );

    res.json({
      success: true,
      message: 'Lead moved to deleted leads',
      googleSheets,
    });
  });

  app.patch('/api/leads/:id/restore', authenticateToken, requireAdmin, async (req: Request, res: Response) => {
    const leadId = Number(req.params.id);
    const lead = queryOne<any>('SELECT * FROM leads WHERE id = ? AND deleted_at IS NOT NULL', [leadId]);
    if (!lead) {
      res.status(404).json({ error: 'Deleted lead not found' });
      return;
    }

    if (supabasePersistenceEnabled()) {
      try {
        await setSupabaseLeadDeleted({
          leadId,
          name: lead.name,
          deletedAt: null,
        });
      } catch (error) {
        console.error('Failed to persist lead restoration in Supabase:', error);
        res.status(503).json({ error: 'Unable to restore the lead from deleted leads.' });
        return;
      }
    }
    runQuery("UPDATE leads SET deleted_at = NULL, updated_at = datetime('now') WHERE id = ?", [leadId]);

    // Lift the tombstone so this lead can sync from the sheet again.
    unsuppressLead(lead.name);

    runQuery(
      `INSERT INTO activity_log (lead_id, author_id, note, created_at)
       VALUES (?, ?, ?, datetime('now'))`,
      [leadId, req.user!.id, `Lead restored by ${req.user!.name}.`]
    );

    res.json({ success: true, message: 'Lead restored successfully' });
  });

  // Bulk Operations API for high team productivity
  app.post('/api/leads/bulk-update', authenticateToken, async (req: Request, res: Response) => {
    try {
      const user = req.user!;
      const { lead_ids, assigned_to, status, priority, add_task } = req.body;

      if (!Array.isArray(lead_ids) || lead_ids.length === 0) {
        res.status(400).json({ error: 'lead_ids array is required and must not be empty' });
        return;
      }

      let affectedCount = 0;

      for (const id of lead_ids) {
        const leadId = Number(id);
        const lead = queryOne<any>('SELECT * FROM leads WHERE id = ?', [leadId]);
        if (!lead) continue;

        // An employee may bulk-update a lead they own or co-own, but never
        // reassign one that isn't theirs (reassignment is an admin decision).
        if (user.role === 'employee' && !userCanAccessLead(user, leadId, lead.assigned_to)) {
          continue;
        }

        const updates: string[] = ["updated_at = datetime('now')"];
        const params: any[] = [];

        if (assigned_to !== undefined) {
          if (user.role === 'admin') {
            const targetRepId = assigned_to === null ? null : Number(assigned_to);
            // Bulk reassignment targets live staff only.
            if (targetRepId !== null && !getStaffMember(targetRepId)) {
              continue;
            }
            updates.push('assigned_to = ?');
            params.push(targetRepId);

            if (targetRepId) {
              const rep = queryOne<{ name: string }>('SELECT name FROM users WHERE id = ?', [targetRepId]);
              // Per-lead notification (the new owner has to know about every
              // deal handed to them) but keyed so re-running the same batch
              // does not notify twice for the same lead.
              notifyUsers([targetRepId], {
                type: 'assignment',
                message: `Batch assigned deal: ${lead.name} (${lead.company || 'N/A'})`,
                leadId,
                dedupeKey: recentKey(`lead-reassigned:${leadId}:${targetRepId}`),
              });
              runQuery(
                `INSERT INTO activity_log (lead_id, author_id, note, created_at)
                 VALUES (?, ?, ?, datetime('now'))`,
                [leadId, user.id, `Batch reassigned to ${rep?.name || 'Rep #' + targetRepId} by ${user.name}.`]
              );
            } else {
              runQuery(
                `INSERT INTO activity_log (lead_id, author_id, note, created_at)
                 VALUES (?, ?, ?, datetime('now'))`,
                [leadId, user.id, `Batch unassigned by ${user.name}.`]
              );
            }
          }
        }

        if (status) {
          updates.push('status = ?');
          params.push(status);
          if (status !== lead.status) {
            runQuery(
              `INSERT INTO activity_log (lead_id, author_id, note, created_at)
               VALUES (?, ?, ?, datetime('now'))`,
              [leadId, user.id, `Batch stage transition: "${lead.status}" -> "${status}" by ${user.name}.`]
            );
          }
        }

        if (priority) {
          updates.push('priority = ?');
          params.push(priority);
          if (priority !== lead.priority) {
            runQuery(
              `INSERT INTO activity_log (lead_id, author_id, note, created_at)
               VALUES (?, ?, ?, datetime('now'))`,
              [leadId, user.id, `Batch priority adjusted to "${priority}" by ${user.name}.`]
            );
          }
        }

        if (updates.length > 1) {
          if (supabasePersistenceEnabled()) {
            const targetId = assigned_to === undefined ? lead.assigned_to : (assigned_to === null ? null : Number(assigned_to));
            const assignee = targetId === null
              ? null
              : queryOne<{ email: string }>('SELECT email FROM users WHERE id = ?', [targetId]);
            try {
              await mirrorLeadAssignmentToSupabase(leadId, assignee?.email || null, {
                status: status || lead.status,
                priority: priority || lead.priority,
              });
            } catch (error) {
              console.error(`Failed to persist bulk lead update for lead ${leadId} in Supabase:`, error);
              res.status(503).json({ error: 'Unable to save bulk lead changes to the database.' });
              return;
            }
          }
          params.push(leadId);
          runQuery(`UPDATE leads SET ${updates.join(', ')} WHERE id = ?`, params);
        }

        if (add_task && add_task.title && add_task.title.trim()) {
          const taskDueDate = add_task.due_date || new Date(Date.now() + 86400000).toISOString().split('T')[0];
          const bulkAssignee = lead.assigned_to || user.id;
          const taskInsert = runQuery(
            `INSERT INTO tasks (lead_id, contact_id, title, due_date, status, priority, assigned_to)
             VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
            [
              leadId,
              lead.contact_id || null,
              add_task.title.trim(),
              taskDueDate,
              add_task.priority || 'medium',
              bulkAssignee,
            ]
          );
          // Same rule as a single task add: tell the owner, but never a person
          // who just assigned the work to themselves.
          if (bulkAssignee !== user.id) {
            notifyUsers([bulkAssignee], {
              type: 'task',
              message: `You were assigned the task "${add_task.title.trim()}" for ${lead.name} (due ${taskDueDate}).`,
              leadId,
              taskId: Number(taskInsert.lastInsertRowid),
              dedupeKey: recentKey(`task-assigned:${taskKeyFragment(taskInsert.lastInsertRowid)}:${bulkAssignee}`),
            });
          }
        }

        affectedCount++;
      }

      await flushNotificationMirrors();

      res.json({ success: true, updated_count: affectedCount });
    } catch (err: any) {
      console.error('Bulk update error:', err);
      res.status(500).json({ error: 'Bulk update operation failed' });
    }
  });

  // ==========================================
  // NOTIFICATIONS
  // ==========================================
  /**
   * The bell. Scoped to the caller's own rows by construction — there is no
   * query in the notification layer that can return anyone else's notification
   * — and refreshed from Supabase first, because on Vercel the local file is
   * rebuilt per instance and would otherwise answer with an empty list.
   */
  app.get('/api/notifications', authenticateToken, async (req: Request, res: Response) => {
    const user = req.user!;

    // The bell polls every few seconds, which makes it a free heartbeat for the
    // reminder sweep on a platform where no long-lived interval can run. This is
    // what guarantees a "15 minutes before" reminder fires while somebody has
    // the CRM open, with no reliance on a cron that may not even be enabled on
    // the account's plan. Throttled so a room full of open tabs does not turn
    // into a room full of sweeps, and never allowed to break the bell itself.
    if (Date.now() - lastSweepAt >= SWEEP_INTERVAL_MS) {
      lastSweepAt = Date.now();
      try {
        // Bounded: the sweep creates reminders and mirrors each one to
        // Supabase, which is far more work than reading the bell. If it
        // overruns the budget we drop it and answer with what we have —
        // the next poll (or the cron) will run it again.
        await Promise.race([
          runReminderSweep(),
          new Promise<void>((resolve) => setTimeout(resolve, SWEEP_BUDGET_MS)),
        ]);
      } catch (err: any) {
        console.error('[Reminders] Opportunistic sweep failed:', err?.message || err);
      }
    }

    const { rows, synced } = await listNotifications(user.id);
    if (!synced && rows.length === 0) {
      // Distinguish "you have none" from "we could not reach the store"; the
      // bell must never claim a user has no notifications when it failed to
      // look.
      res.status(503).json({ error: 'Could not reach the notification store. Please try again.' });
      return;
    }
    res.json({ notifications: rows, unread: rows.filter((n) => !n.is_read).length });
  });

  app.patch('/api/notifications/read-all', authenticateToken, async (req: Request, res: Response) => {
    const user = req.user!;
    await markAllRead(user.id);
    res.json({ success: true });
  });

  app.patch('/api/notifications/:id/read', authenticateToken, async (req: Request, res: Response) => {
    const notifId = Number(req.params.id);
    const user = req.user!;
    const found = await markRead(user.id, notifId);
    if (!found) {
      res.status(404).json({ error: 'Notification not found' });
      return;
    }
    res.json({ success: true });
  });

  // ==========================================
  // DASHBOARD STATS
  // ==========================================
  app.get('/api/dashboard/stats', authenticateToken, async (req: Request, res: Response) => {
    // Best-effort sync of lead assignments from Supabase, but never block the
    // dashboard on it. The sync is nice-to-have (it refreshes co-assignment
    // counts), but the dashboard must render immediately with the data we
    // already have in local sqlite.
    if (supabasePersistenceEnabled()) {
      void syncSupabaseLeadAssignmentsToSqlite().catch((error) => {
        console.error('Failed to refresh dashboard assignments from Supabase:', error);
      });
    }
    const user = req.user!;

    if (user.role === 'admin') {
      const totalLeads = Number(
        queryOne('SELECT COUNT(*) as cnt FROM leads WHERE deleted_at IS NULL')?.cnt || 0
      );
      const unassignedLeads = Number(
        queryOne('SELECT COUNT(*) as cnt FROM leads WHERE deleted_at IS NULL AND assigned_to IS NULL')?.cnt || 0
      );

      // Financial & pipeline metrics
      const totalPipelineValue = Number(
        queryOne("SELECT SUM(COALESCE(estimated_value, 15000)) as val FROM leads WHERE deleted_at IS NULL AND status NOT IN ('Closed Won', 'Closed Lost')")?.val || 0
      );
      const wonRevenue = Number(
        queryOne("SELECT SUM(COALESCE(estimated_value, 15000)) as val FROM leads WHERE deleted_at IS NULL AND status = 'Closed Won'")?.val || 0
      );
      const avgDealSize = Math.round(
        Number(queryOne("SELECT AVG(estimated_value) as val FROM leads WHERE deleted_at IS NULL")?.val || 0)
      );

      // Status breakdown
      const statuses = ['New', 'Contacted', 'Demo Scheduled', 'Negotiation', 'Closed Won', 'Closed Lost'];
      const statusCounts: Record<string, number> = {};
      for (const st of statuses) {
        statusCounts[st] = Number(
          queryOne('SELECT COUNT(*) as cnt FROM leads WHERE deleted_at IS NULL AND status = ?', [st])?.cnt || 0
        );
      }

      const closedWonCount = statusCounts['Closed Won'] || 0;
      const closedLostCount = statusCounts['Closed Lost'] || 0;
      const resolvedDeals = closedWonCount + closedLostCount;
      const winRate = resolvedDeals > 0 ? Math.round((closedWonCount / resolvedDeals) * 100) : 0;

      // Employee breakdown uses the same ownership rule as employee profiles:
      // primary ownership or a co-assignment, excluding deleted clients.
      const employeeBreakdown = queryAll(
        `SELECT u.id, u.name, u.email,
                (SELECT COUNT(*) FROM leads l
                 WHERE l.deleted_at IS NULL AND (l.assigned_to = u.id OR EXISTS (
                   SELECT 1 FROM lead_co_assignments ca WHERE ca.lead_id = l.id AND ca.user_id = u.id
                 ))) as lead_count,
                (SELECT COUNT(*) FROM leads l
                 WHERE l.deleted_at IS NULL AND l.status = 'Demo Scheduled'
                   AND (l.assigned_to = u.id OR EXISTS (
                     SELECT 1 FROM lead_co_assignments ca WHERE ca.lead_id = l.id AND ca.user_id = u.id
                   ))) as demo_count,
                (SELECT COUNT(*) FROM leads l
                 WHERE l.deleted_at IS NULL AND l.source = 'Website Form'
                   AND (l.assigned_to = u.id OR EXISTS (
                     SELECT 1 FROM lead_co_assignments ca WHERE ca.lead_id = l.id AND ca.user_id = u.id
                   ))) as submission_count,
                (SELECT COALESCE(SUM(COALESCE(l.estimated_value, 15000)), 0) FROM leads l
                 WHERE l.deleted_at IS NULL AND l.status NOT IN ('Closed Won', 'Closed Lost')
                   AND (l.assigned_to = u.id OR EXISTS (
                     SELECT 1 FROM lead_co_assignments ca WHERE ca.lead_id = l.id AND ca.user_id = u.id
                   ))) as pipeline_value,
                (SELECT COUNT(*) FROM tasks t WHERE t.assigned_to = u.id AND t.status = 'pending') as pending_tasks,
                (SELECT COUNT(*) FROM tasks t WHERE t.assigned_to = u.id AND t.status = 'completed') as completed_tasks,
                (SELECT COUNT(*) FROM tasks t WHERE t.assigned_to = u.id) as total_tasks
         FROM users u
         WHERE u.role = 'employee'
         GROUP BY u.id
         ORDER BY lead_count DESC`
      );

      // Live complaint workload per employee (open conversations they handle).
      // Each query is isolated so a Supabase pool exhaustion or transient error
      // cannot crash the entire dashboard — worst case, complaint counts show 0.
      const workloadComplaints: Array<Awaited<ReturnType<typeof getComplaintTotals>>> = [];
      for (const row of employeeBreakdown) {
        try {
          workloadComplaints.push(await getComplaintTotals({ employeeId: row.id }));
        } catch (error) {
          console.error(`Failed to fetch complaint totals for employee ${row.id}:`, error);
          workloadComplaints.push({ active: 0, total: 0, resolved: 0, reopened: 0, reopenedComplaints: 0 });
        }
      }
      employeeBreakdown.forEach((row: any, index: number) => {
        row.active_complaints = workloadComplaints[index].active;
        row.total_complaints = workloadComplaints[index].total;
        row.resolved_complaints = workloadComplaints[index].resolved;
        row.reopened_complaints = workloadComplaints[index].reopenedComplaints;
      });

      // Staffing totals — live directory counts, no hardcoded headcount.
      const totalEmployees = Number(
        queryOne(`SELECT COUNT(*) as cnt FROM users WHERE role IN ('admin', 'employee')`)?.cnt || 0
      );
      const adminCount = Number(
        queryOne(`SELECT COUNT(*) as cnt FROM users WHERE role = 'admin'`)?.cnt || 0
      );
      const employeeCount = Number(
        queryOne(`SELECT COUNT(*) as cnt FROM users WHERE role = 'employee'`)?.cnt || 0
      );
      const totalSubmissions = Number(
        queryOne(
          `SELECT COUNT(*) as cnt FROM leads
           WHERE deleted_at IS NULL AND source = 'Website Form'`
        )?.cnt || 0
      );

      // New clients: recent intake + a 6-month acquisition trend for the chart.
      const newClientsLast7 = Number(
        queryOne(
          `SELECT COUNT(*) as cnt FROM leads
           WHERE deleted_at IS NULL AND created_at >= datetime('now', '-7 days')`
        )?.cnt || 0
      );
      const newClientsLast30 = Number(
        queryOne(
          `SELECT COUNT(*) as cnt FROM leads
           WHERE deleted_at IS NULL AND created_at >= datetime('now', '-30 days')`
        )?.cnt || 0
      );
      const trendRows = queryAll<{ month: string; cnt: number }>(
        `SELECT strftime('%Y-%m', created_at) as month, COUNT(*) as cnt
         FROM leads
         WHERE deleted_at IS NULL
           AND created_at >= datetime('now', '-6 months', 'start of month')
         GROUP BY month`
      );
      const clientTrend: Array<{ month: string; label: string; count: number }> = [];
      const trendNow = new Date();
      for (let i = 5; i >= 0; i--) {
        const d = new Date(trendNow.getFullYear(), trendNow.getMonth() - i, 1);
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
        const found = trendRows.find((r) => r.month === key);
        clientTrend.push({
          month: key,
          label: d.toLocaleString('en-US', { month: 'short' }),
          count: Number(found?.cnt || 0),
        });
      }

      // Complaints by status (Active / Resolved) + reopen totals.
      const complaints = await getComplaintTotals();

      // Task workload across the whole team.
      const taskTotals = queryOne<Record<string, any>>(
        `SELECT COUNT(*) as total,
                SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completed,
                SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) as pending
         FROM tasks`
      );
      const tasksOverview = {
        total: Number(taskTotals?.total || 0),
        completed: Number(taskTotals?.completed || 0),
        pending: Number(taskTotals?.pending || 0),
      };

      // Region breakdown
      const regionBreakdown = queryAll(
        `SELECT l.region, 
                COUNT(l.id) as lead_count, 
                SUM(COALESCE(l.estimated_value, 15000)) as total_value,
                (SELECT u2.name 
                 FROM assignment_rules ar 
                 JOIN users u2 ON ar.assign_to_user_id = u2.id 
                 WHERE ar.field_name = 'region' AND ar.field_value = l.region AND ar.is_active = 1 
                 LIMIT 1) as active_rep_name
         FROM leads l
         WHERE l.deleted_at IS NULL
         GROUP BY l.region
         ORDER BY lead_count DESC`
      );

      // Live recent activity. LEFT JOIN users so rows whose author was
      // removed (or authored by the system) still appear in the feed.
      const recentActivity = queryAll(
        `SELECT a.id, a.lead_id, l.name as lead_name, l.company as lead_company,
                COALESCE(a.author_name, u.name, 'System') as author_name,
                COALESCE(a.author_role, u.role, 'system') as author_role, a.note, a.created_at
         FROM activity_log a
         JOIN leads l ON a.lead_id = l.id
         LEFT JOIN users u ON a.author_id = u.id
         WHERE l.deleted_at IS NULL
         ORDER BY a.created_at DESC
         LIMIT 6`
      );

      // Total emails sent
      const totalEmailsSent = Number(queryOne('SELECT COUNT(*) as cnt FROM email_logs')?.cnt || 0);

      res.json({
        role: 'admin',
        totalLeads,
        unassignedLeads,
        totalPipelineValue,
        wonRevenue,
        winRate,
        avgDealSize,
        statusCounts,
        employeeBreakdown,
        regionBreakdown,
        recentActivity,
        totalEmailsSent,
        // --- Redesign additions (all live-computed above) ---
        totalEmployees,
        adminCount,
        employeeCount,
        totalSubmissions,
        newClients: { last7: newClientsLast7, last30: newClientsLast30 },
        clientTrend,
        complaints,
        tasksOverview,
      });
    } else {
      // Employee stats. A lead counts as "mine" if I own it OR co-own it
      // (co-ownership comes from website-type routing).
      const myLead = (alias: string) =>
        `(${alias}.deleted_at IS NULL AND (${alias}.assigned_to = ? OR EXISTS (SELECT 1 FROM lead_co_assignments c WHERE c.lead_id = ${alias}.id AND c.user_id = ?)))`;

      const statuses = ['New', 'Contacted', 'Demo Scheduled', 'Negotiation', 'Closed Won', 'Closed Lost'];
      const statusCounts: Record<string, number> = {};
      for (const st of statuses) {
        statusCounts[st] = Number(
          queryOne(`SELECT COUNT(*) as cnt FROM leads WHERE ${myLead('leads')} AND status = ?`, [
            user.id,
            user.id,
            st,
          ])?.cnt || 0
        );
      }

      const totalAssigned = Number(
        queryOne(`SELECT COUNT(*) as cnt FROM leads WHERE ${myLead('leads')}`, [user.id, user.id])?.cnt || 0
      );

      const myPipelineValue = Number(
        queryOne(
          `SELECT SUM(COALESCE(estimated_value, 15000)) as val FROM leads WHERE ${myLead('leads')} AND status NOT IN ('Closed Won', 'Closed Lost')`,
          [user.id, user.id]
        )?.val || 0
      );

      const myWonRevenue = Number(
        queryOne(
          `SELECT SUM(COALESCE(estimated_value, 15000)) as val FROM leads WHERE ${myLead('leads')} AND status = 'Closed Won'`,
          [user.id, user.id]
        )?.val || 0
      );

      const highPriorityCount = Number(
        queryOne(`SELECT COUNT(*) as cnt FROM leads WHERE ${myLead('leads')} AND priority = 'High'`, [
          user.id,
          user.id,
        ])?.cnt || 0
      );

      // Recently assigned leads (up to 5) with priority and value
      const recentlyAssigned = queryAll(
        `SELECT id, name, email, phone, company, region, status, priority, estimated_value, created_at, updated_at
         FROM leads
         WHERE ${myLead('leads')}
         ORDER BY created_at DESC
         LIMIT 5`,
        [user.id, user.id]
      );

      // Recent activity on employee's leads — LEFT JOIN so system-authored
      // rows (form intake, automations) never vanish from the feed.
      const recentActivity = queryAll(
        `SELECT a.id, a.lead_id, l.name as lead_name, l.company as lead_company,
                COALESCE(a.author_name, u.name, 'System') as author_name, a.note, a.created_at
         FROM activity_log a
         JOIN leads l ON a.lead_id = l.id
         LEFT JOIN users u ON a.author_id = u.id
         WHERE ${myLead('l')}
         ORDER BY a.created_at DESC
         LIMIT 5`,
        [user.id, user.id]
      );

      res.json({
        role: 'employee',
        totalAssigned,
        myPipelineValue,
        myWonRevenue,
        highPriorityCount,
        statusCounts,
        recentlyAssigned,
        recentActivity,
      });
    }
  });

  // ==========================================
  // USERS MANAGEMENT (Admin Only)
  // ==========================================
  // Staff directory: admins and employees only.
  // `client` accounts are deliberately excluded so no user dropdown in the app
  // can ever offer one. New team members created by an admin through
  // POST /api/users appear here automatically, since this is read live from the
  // users table rather than a hardcoded list. Password hashes are never exposed.
  app.get('/api/users', authenticateToken, async (req: Request, res: Response) => {
    try {
      if (!supabasePersistenceEnabled()) {
        res.status(503).json({ error: 'Supabase staff directory is not configured.' });
        return;
      }
      const remoteStaff = await listSupabaseStaff();
      syncSupabaseStaffToSqlite(remoteStaff);
      const emails = remoteStaff.map((staff) => staff.email.toLowerCase());
      if (!emails.length) {
        res.json({ users: [] });
        return;
      }
      const users = queryAll(
        `SELECT u.id, u.name, u.email, u.role, u.created_at,
                (SELECT COUNT(*) FROM leads l
                 WHERE l.deleted_at IS NULL AND (l.assigned_to = u.id OR EXISTS (
                   SELECT 1 FROM lead_co_assignments ca WHERE ca.lead_id = l.id AND ca.user_id = u.id
                 ))) as active_lead_count
         FROM users u
         WHERE u.role IN ('admin', 'employee')
           AND lower(u.email) IN (${emails.map(() => '?').join(', ')})
         GROUP BY u.id
         ORDER BY u.role ASC, u.name ASC`,
        emails
      );
      res.json({ users });
    } catch (error) {
      console.error('Failed to load staff directory from Supabase:', error);
      res.status(503).json({ error: 'Unable to load the current staff directory.' });
    }
  });

  // ==========================================
  // EMPLOYEE PROFILE (admin only)
  // ==========================================
  // Performance cards for one employee: clients, demos, submissions, tasks and
  // complaint handling — all aggregated live from the same tables the rest of
  // the CRM reads, never from cached or hardcoded numbers.
  app.get('/api/users/:id/stats', authenticateToken, async (req: Request, res: Response) => {
    try {
      const employeeId = Number(req.params.id);
      if (!Number.isSafeInteger(employeeId) || employeeId <= 0) {
        res.status(400).json({ error: 'Invalid employee id' });
        return;
      }
      // Admins may view anyone; staff may only view their own stats.
      if (req.user!.role !== 'admin' && req.user!.id !== employeeId) {
        res.status(403).json({ error: 'You can only view your own statistics' });
        return;
      }
      const employee = queryOne<{ id: number; name: string; email: string; role: string; created_at: string }>(
        'SELECT id, name, email, role, created_at FROM users WHERE id = ?',
        [employeeId]
      );
      if (!employee) {
        res.status(404).json({ error: 'Employee not found' });
        return;
      }

      // "Mine" = owned OR co-owned, the same rule every list screen uses.
      const myLead = (alias = 'l') =>
        `(${alias}.deleted_at IS NULL AND (${alias}.assigned_to = ? OR EXISTS (
            SELECT 1 FROM lead_co_assignments ca WHERE ca.lead_id = ${alias}.id AND ca.user_id = ?)))`;
      const scope = [employeeId, employeeId];

      const totals = queryOne<Record<string, any>>(
        `SELECT COUNT(*) AS total_clients,
                SUM(CASE WHEN l.status = 'Demo Scheduled' THEN 1 ELSE 0 END) AS demos,
                SUM(CASE WHEN l.source = 'Website Form' THEN 1 ELSE 0 END) AS submissions,
                SUM(CASE WHEN l.status = 'Closed Won' THEN 1 ELSE 0 END) AS won_clients,
                COALESCE(SUM(CASE WHEN l.status NOT IN ('Closed Won', 'Closed Lost')
                    THEN COALESCE(l.estimated_value, 15000) ELSE 0 END), 0) AS active_pipeline,
                COALESCE(SUM(CASE WHEN l.status = 'Closed Won'
                    THEN COALESCE(l.estimated_value, 15000) ELSE 0 END), 0) AS won_revenue
         FROM leads l WHERE ${myLead()}`,
        scope
      );

      const statuses = ['New', 'Contacted', 'Demo Scheduled', 'Negotiation', 'Closed Won', 'Closed Lost'];
      const statusCounts: Record<string, number> = {};
      for (const st of statuses) {
        statusCounts[st] = Number(
          queryOne(`SELECT COUNT(*) AS cnt FROM leads l WHERE ${myLead()} AND l.status = ?`, [
            ...scope,
            st,
          ])?.cnt || 0
        );
      }

      const taskStats = queryOne<Record<string, any>>(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
                SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending
         FROM tasks WHERE assigned_to = ?`,
        [employeeId]
      );

      const recentClients = queryAll(
        `SELECT id, name, company, status, priority, estimated_value, created_at
         FROM leads l WHERE ${myLead()}
         ORDER BY l.created_at DESC LIMIT 5`,
        scope
      );

      const recentTasks = queryAll(
        `SELECT t.id, t.title, t.due_date, t.status, t.priority, t.lead_id,
                l.name AS lead_name, l.company AS lead_company
         FROM tasks t
         LEFT JOIN leads l ON l.id = t.lead_id
         WHERE t.assigned_to = ?
         ORDER BY CASE WHEN t.status = 'pending' THEN 0 ELSE 1 END, t.due_date ASC
         LIMIT 5`,
        [employeeId]
      );

      // Complaint handling: open / closed / reopened straight from the
      // complaint system's own tables (Supabase or local mirror).
      const complaints = await getComplaintTotals({ employeeId });

      res.set('Cache-Control', 'no-store');
      res.json({
        employee,
        cards: {
          totalClients: Number(totals?.total_clients || 0),
          demos: Number(totals?.demos || 0),
          submissions: Number(totals?.submissions || 0),
          wonClients: Number(totals?.won_clients || 0),
          activePipeline: Number(totals?.active_pipeline || 0),
          wonRevenue: Number(totals?.won_revenue || 0),
          tasks: Number(taskStats?.total || 0),
          tasksCompleted: Number(taskStats?.completed || 0),
          tasksPending: Number(taskStats?.pending || 0),
          complaintsHandled: complaints.total,
          complaintsOpen: complaints.active,
          complaintsClosed: complaints.resolved,
          complaintsReopened: complaints.reopenedComplaints,
          reopenEvents: complaints.reopened,
        },
        statusCounts,
        complaints,
        recentClients,
        recentTasks,
      });
    } catch (error) {
      console.error('Failed to load employee stats:', error);
      res.status(503).json({ error: 'Unable to load employee performance stats.' });
    }
  });

  // Lead chat history for one employee's client book — every note /
  // activity entry on their owned + co-owned leads, merged chronologically.
  // Admins may view anyone; staff may only view their own book.
  app.get('/api/users/:id/lead-history', authenticateToken, (req: Request, res: Response) => {
    try {
      const employeeId = Number(req.params.id);
      if (!Number.isSafeInteger(employeeId) || employeeId <= 0) {
        res.status(400).json({ error: 'Invalid employee id' });
        return;
      }
      if (req.user!.role !== 'admin' && req.user!.id !== employeeId) {
        res.status(403).json({ error: 'You can only view your own history' });
        return;
      }
      const employee = queryOne<{ id: number; name: string }>(
        'SELECT id, name FROM users WHERE id = ?',
        [employeeId]
      );
      if (!employee) {
        res.status(404).json({ error: 'Employee not found' });
        return;
      }
      const myLead = `(l.deleted_at IS NULL AND (l.assigned_to = ? OR EXISTS (
        SELECT 1 FROM lead_co_assignments ca WHERE ca.lead_id = l.id AND ca.user_id = ?)))`;
      const leads = queryAll<any>(
        `SELECT l.id, l.name, l.email, l.phone, l.company, l.status, l.priority,
                l.estimated_value, l.created_at, l.updated_at,
                (SELECT COUNT(*) FROM activity_log a WHERE a.lead_id = l.id) AS notes_count
         FROM leads l WHERE ${myLead} ORDER BY l.updated_at DESC`,
        [employeeId, employeeId]
      );
      const leadIds = leads.map((l: any) => l.id);
      let activity: any[] = [];
      if (leadIds.length > 0) {
        const placeholders = leadIds.map(() => '?').join(',');
        activity = queryAll(
          `SELECT a.id, a.lead_id, l.name AS lead_name, l.company AS lead_company,
                  COALESCE(a.author_name, u.name, 'System') AS author_name,
                  COALESCE(a.author_role, u.role, 'system') AS author_role,
                  a.note, a.created_at
           FROM activity_log a
           JOIN leads l ON l.id = a.lead_id
           LEFT JOIN users u ON u.id = a.author_id
           WHERE a.lead_id IN (${placeholders})
           ORDER BY a.created_at ASC LIMIT 500`,
          leadIds
        );
      }
      res.set('Cache-Control', 'no-store');
      res.json({ leads, activity, totalClients: leads.length, totalMessages: activity.length });
    } catch (error) {
      console.error('Failed to load employee lead history:', error);
      res.status(503).json({ error: 'Unable to load the lead history.' });
    }
  });

  // Complete complaint + chat history for one employee's client book —
  // every conversation and every status change, merged chronologically.
  // Admins may view anyone; staff may only view their own book.
  app.get('/api/users/:id/history', authenticateToken, async (req: Request, res: Response) => {
    try {
      const employeeId = Number(req.params.id);
      if (!Number.isSafeInteger(employeeId) || employeeId <= 0) {
        res.status(400).json({ error: 'Invalid employee id' });
        return;
      }
      if (req.user!.role !== 'admin' && req.user!.id !== employeeId) {
        res.status(403).json({ error: 'You can only view your own history' });
        return;
      }
      const book = await getEmployeeComplaintBook(req.user!, employeeId);
      if (!book) {
        res.status(404).json({ error: 'Employee not found' });
        return;
      }
      res.set('Cache-Control', 'no-store');
      res.json(book);
    } catch (error) {
      console.error('Failed to load employee complaint history:', error);
      res.status(503).json({ error: 'Unable to load the complaint history.' });
    }
  });

  // Switch the active account to another staff member.
  // Issues a normal session token for the target user so the top-bar account
  // switcher can list every employee without storing their passwords.
  //
  // Any signed-in staff member may switch. Admins may switch to anyone;
  // employees may switch to other employees but NOT to an admin account, which
  // would otherwise be a privilege escalation from a lower role.
  app.post('/api/users/switch', authenticateToken, async (req: Request, res: Response) => {
    try {
      if (supabasePersistenceEnabled()) {
        syncSupabaseStaffToSqlite(await listSupabaseStaff());
      }
    } catch (error) {
      console.error('Failed to refresh staff before account switch:', error);
      res.status(503).json({ error: 'Unable to verify the current staff directory.' });
      return;
    }
    const userId = Number(req.body?.user_id);
    if (!Number.isFinite(userId) || userId <= 0) {
      res.status(400).json({ error: 'A valid user_id is required' });
      return;
    }
    const target = queryOne<{ id: number; name: string; email: string; role: string }>(
      'SELECT id, name, email, role FROM users WHERE id = ?',
      [userId]
    );
    if (!target) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    // Client accounts are not staff and can never be switched to.
    if (target.role === 'client') {
      res.status(403).json({ error: 'Client accounts cannot be used for account switching' });
      return;
    }
    // An employee must not be able to become an admin.
    if (req.user!.role !== 'admin' && target.role === 'admin') {
      res.status(403).json({ error: 'Only admins can switch to an admin account' });
      return;
    }
    const payload: UserPayload = {
      id: target.id,
      email: target.email,
      name: target.name,
      role: target.role as UserPayload['role'],
    };
    res.json({ success: true, token: generateToken(payload), user: payload });
  });

  app.post('/api/users', authenticateToken, requireAdmin, async (req: Request, res: Response) => {
    const { name, email, tempPassword, role } = req.body;
    if (!name || !email || !tempPassword) {
      res.status(400).json({ error: 'Name, email, and temporary password are required' });
      return;
    }

    const existing = queryOne('SELECT id FROM users WHERE LOWER(email) = ?', [email.toLowerCase().trim()]);
    if (existing) {
      res.status(400).json({ error: 'A user with this email already exists' });
      return;
    }

    const hash = bcrypt.hashSync(String(tempPassword), 10);
    const userRole = role === 'admin' ? 'admin' : 'employee';
    const normalizedEmail = email.toLowerCase().trim();
    try {
      if (!supabasePersistenceEnabled()) {
        res.status(503).json({ error: 'Supabase persistence is not configured.' });
        return;
      }
      const maxId = queryOne<{ id: number }>('SELECT COALESCE(MAX(id), 0) AS id FROM users');
      const id = await createSupabaseStaff({
        minId: Number(maxId?.id || 0) + 1,
        name: name.trim(),
        email: normalizedEmail,
        role: userRole,
        passwordHash: hash,
      });
      runQuery(
        `INSERT INTO users (id, name, email, password_hash, role, created_at)
         VALUES (?, ?, ?, ?, ?, datetime('now'))`,
        [id, name.trim(), normalizedEmail, hash, userRole]
      );
      runQuery(
        `INSERT INTO supabase_sync_ids (entity, local_id, remote_id)
         VALUES ('user', ?, ?)
         ON CONFLICT(entity, local_id) DO UPDATE SET remote_id = excluded.remote_id`,
        [id, supabaseUserUuid(id)]
      );
      res.status(201).json({
        success: true,
        user: { id, name: name.trim(), email: normalizedEmail, role: userRole },
      });
    } catch (error) {
      console.error('Failed to create staff account in Supabase:', error);
      const message = error instanceof Error ? error.message : '';
      res.status(message.includes('already exists') ? 400 : 503).json({
        error: message.includes('already exists')
          ? message
          : 'Unable to create the employee account in the database.',
      });
    }
  });

  // Edit an employee's profile (name / email / role).
  // Password changes are handled separately by PATCH /api/users/:id/password
  // so that a profile edit can never silently reset someone's credentials.
  app.patch('/api/users/:id', authenticateToken, requireAdmin, async (req: Request, res: Response) => {
    const userId = Number(req.params.id);
    const { name, email, role } = req.body;

    const target = queryOne<{ id: number; name: string; email: string; role: string }>(
      'SELECT id, name, email, role FROM users WHERE id = ?',
      [userId]
    );
    if (!target) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const updates: string[] = [];
    const params: any[] = [];

    if (typeof name === 'string' && name.trim()) {
      updates.push('name = ?');
      params.push(name.trim());
    }

    if (typeof email === 'string' && email.trim()) {
      const normalizedEmail = email.trim().toLowerCase();
      // Case-insensitive duplicate check, excluding the row being edited.
      const clash = queryOne(
        'SELECT id FROM users WHERE LOWER(email) = ? AND id != ?',
        [normalizedEmail, userId]
      );
      if (clash) {
        res.status(400).json({ error: 'A user with this email already exists' });
        return;
      }
      updates.push('email = ?');
      params.push(normalizedEmail);
    }

    if (typeof role === 'string' && role) {
      if (!['admin', 'employee', 'client'].includes(role)) {
        res.status(400).json({ error: 'Invalid role' });
        return;
      }
      // Never allow the last remaining admin to be demoted, which would
      // lock everyone out of the employee-management screens entirely.
      if (target.role === 'admin' && role !== 'admin') {
        const adminCount = queryOne<{ c: number }>(
          "SELECT COUNT(*) as c FROM users WHERE role = 'admin'"
        );
        if (Number(adminCount?.c || 0) <= 1) {
          res.status(400).json({ error: 'Cannot demote the only remaining admin' });
          return;
        }
      }
      updates.push('role = ?');
      params.push(role);
    }

    if (updates.length === 0) {
      res.status(400).json({ error: 'No valid fields supplied to update' });
      return;
    }

    const updatedName =
      typeof name === 'string' && name.trim() ? name.trim() : target.name;
    const updatedEmail =
      typeof email === 'string' && email.trim() ? email.trim().toLowerCase() : target.email;
    const updatedRole = typeof role === 'string' && role ? role : target.role;
    try {
      if (!supabasePersistenceEnabled()) {
        res.status(503).json({ error: 'Supabase persistence is not configured.' });
        return;
      }
      await updateSupabaseStaff({
        localId: userId,
        oldEmail: target.email,
        name: updatedName,
        email: updatedEmail,
        role: updatedRole as 'admin' | 'employee' | 'client',
      });
    } catch (error) {
      console.error('Failed to update staff account in Supabase:', error);
      const message = error instanceof Error ? error.message : '';
      res.status(message.includes('already exists') ? 400 : 503).json({
        error: message.includes('already exists')
          ? message
          : 'Unable to update the employee account in the database.',
      });
      return;
    }

    params.push(userId);
    runQuery(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`, params);
    ensureAdminWebsiteTypeAssignments();

    const updated = queryOne<{ id: number; name: string; email: string; role: string }>(
      'SELECT id, name, email, role FROM users WHERE id = ?',
      [userId]
    );
    res.json({ success: true, user: updated });
  });

  app.patch('/api/users/:id/password', authenticateToken, requireAdmin, async (req: Request, res: Response) => {
    const userId = Number(req.params.id);
    const { newPassword } = req.body;

    if (!newPassword || newPassword.length < 6) {
      res.status(400).json({ error: 'New password must be at least 6 characters' });
      return;
    }

    const target = queryOne<{ email: string }>('SELECT email FROM users WHERE id = ?', [userId]);
    if (!target) {
      res.status(404).json({ error: 'Employee not found' });
      return;
    }
    const hash = bcrypt.hashSync(newPassword, 10);
    try {
      if (!supabasePersistenceEnabled()) {
        res.status(503).json({ error: 'Supabase persistence is not configured.' });
        return;
      }
      await resetSupabaseStaffPassword(userId, target.email, hash);
    } catch (error) {
      console.error('Failed to reset staff password in Supabase:', error);
      res.status(503).json({ error: 'Unable to update the employee password in the database.' });
      return;
    }
    runQuery('UPDATE users SET password_hash = ? WHERE id = ?', [hash, userId]);
    res.json({ success: true, message: 'Password reset successfully' });
  });

  app.delete('/api/users/:id', authenticateToken, requireAdmin, async (req: Request, res: Response) => {
    const userId = Number(req.params.id);
    if (userId === req.user!.id) {
      res.status(400).json({ error: 'You cannot remove your own admin account' });
      return;
    }

    const target = queryOne<{ id: number; name: string; email: string; role: string }>(
      'SELECT id, name, email, role FROM users WHERE id = ?',
      [userId]
    );
    if (!target) {
      res.status(404).json({ error: 'Employee not found — they may already have been removed' });
      return;
    }
    // Never delete the last remaining admin: nobody could manage staff after.
    if (target.role === 'admin') {
      const adminCount = queryOne<{ c: number }>(
        "SELECT COUNT(*) as c FROM users WHERE role = 'admin'"
      );
      if (Number(adminCount?.c || 0) <= 1) {
        res.status(400).json({ error: 'Cannot delete the only remaining admin' });
        return;
      }
    }

    try {
      if (!supabasePersistenceEnabled()) {
        res.status(503).json({ error: 'Supabase persistence is not configured.' });
        return;
      }
      await deleteSupabaseStaff({
        localId: userId,
        email: target.email,
        adminEmail: req.user!.email,
      });
    } catch (error) {
      console.error('Failed to delete staff account from Supabase:', error);
      res.status(503).json({ error: 'Unable to remove the employee from the database.' });
      return;
    }

    // 1. Release anything they owned: leads/tasks/proposals go back to the pool
    // so the DB never keeps an assignment pointing at a deleted account, and no
    // dropdown can offer them again.
    runQuery('UPDATE leads SET assigned_to = NULL WHERE assigned_to = ?', [userId]);

    // 1b. Drop their co-ownership and website-type routing membership.
    runQuery('DELETE FROM lead_co_assignments WHERE user_id = ?', [userId]);
    runQuery('DELETE FROM website_type_assignments WHERE user_id = ?', [userId]);

    // 1c. Release their open tasks and authored proposals back to the pool.
    runQuery('UPDATE tasks SET assigned_to = NULL WHERE assigned_to = ?', [userId]);
    runQuery('UPDATE proposals SET created_by = NULL WHERE created_by = ?', [userId]);
    // Keep historical attribution while releasing the activity-log FK.
    runQuery(
      `UPDATE activity_log
       SET author_name = COALESCE(author_name, ?),
           author_role = COALESCE(author_role, ?),
           author_id = ?
       WHERE author_id = ?`,
      [target.name, target.role, req.user!.id, userId]
    );

    // 2. Delete region routing rules pointing to this user (they can no longer
    // receive projects through routing), plus their notifications.
    runQuery('DELETE FROM assignment_rules WHERE assign_to_user_id = ?', [userId]);

    // 3. Delete user notifications - locally AND in Supabase. A plain local
    //    DELETE would leave the authoritative copy behind, and the next pull
    //    would resurrect the removed employee's rows on another instance.
    await deleteUserNotifications(userId);

    // 4. Delete user
    runQuery('DELETE FROM users WHERE id = ?', [userId]);
    runQuery(
      `DELETE FROM supabase_sync_ids WHERE entity = 'user' AND local_id = ?`,
      [userId]
    );
    ensureAdminWebsiteTypeAssignments();

    res.json({ success: true, message: 'Employee removed successfully' });
  });

  // ==========================================
  // ASSIGNMENT RULES (Admin Only)
  // ==========================================
  app.get('/api/assignment-rules', authenticateToken, requireAdmin, async (req: Request, res: Response) => {
    try {
      if (!supabasePersistenceEnabled()) {
        res.status(503).json({ error: 'Supabase routing rules are not configured.' });
        return;
      }
      syncSupabaseStaffToSqlite(await listSupabaseStaff());
      await syncAssignmentRulesToSupabase();
      const rules = queryAll(
        `SELECT r.*, u.name as assign_to_name, u.email as assign_to_email
         FROM assignment_rules r
         LEFT JOIN users u ON r.assign_to_user_id = u.id
         ORDER BY r.priority ASC`
      );
      res.json({ rules });
    } catch (error) {
      console.error('Failed to load routing rules from Supabase:', error);
      res.status(503).json({ error: 'Unable to load current routing rules.' });
    }
  });

  app.post('/api/assignment-rules', authenticateToken, requireAdmin, async (req: Request, res: Response) => {
    const { field_name, field_value, assign_to_user_id, priority, is_active } = req.body;

    if (!field_name || !field_value || !assign_to_user_id) {
      res.status(400).json({ error: 'Field name, field value, and assignee are required' });
      return;
    }
    // The assignee must be a live staff member (admin or employee). A deleted
    // account id is rejected so routing can never hand a project to someone
    // who no longer appears in any dropdown.
    if (!getStaffMember(Number(assign_to_user_id))) {
      res.status(400).json({ error: 'Assignee must be an active admin or employee' });
      return;
    }

    // Default priority: highest priority + 1 if not provided
    let rulePriority = Number(priority);
    if (isNaN(rulePriority)) {
      const maxP = queryOne('SELECT MAX(priority) as max_p FROM assignment_rules');
      rulePriority = (Number(maxP?.max_p) || 0) + 1;
    }

    try {
      if (!supabasePersistenceEnabled()) {
        res.status(503).json({ error: 'Supabase persistence is not configured.' });
        return;
      }
      const remoteId = await saveSupabaseAssignmentRule({
        field_name: field_name.trim(),
        field_value: field_value.trim(),
        assign_to_user_id: Number(assign_to_user_id),
        priority: rulePriority,
        is_active: is_active !== undefined ? Boolean(is_active) : true,
      });
      const insertRes = runQuery(
      `INSERT INTO assignment_rules (field_name, field_value, assign_to_user_id, priority, is_active)
       VALUES (?, ?, ?, ?, ?)`,
      [
        field_name.trim(),
        field_value.trim(),
        Number(assign_to_user_id),
        rulePriority,
        is_active !== undefined ? (is_active ? 1 : 0) : 1,
      ]
      );
      runQuery(
        `INSERT INTO supabase_sync_ids (entity, local_id, remote_id)
         VALUES ('assignment_rule', ?, ?)
         ON CONFLICT(entity, local_id) DO UPDATE SET remote_id = excluded.remote_id`,
        [insertRes.lastInsertRowid, remoteId]
      );

      const created = queryOne(
        `SELECT r.*, u.name as assign_to_name
         FROM assignment_rules r
         LEFT JOIN users u ON r.assign_to_user_id = u.id
         WHERE r.id = ?`,
        [insertRes.lastInsertRowid]
      );

      res.status(201).json({ success: true, rule: created });
    } catch (error) {
      console.error('Failed to save routing rule to Supabase:', error);
      res.status(503).json({ error: 'Unable to save the routing rule to the database.' });
    }
  });

  app.patch('/api/assignment-rules/:id', authenticateToken, requireAdmin, async (req: Request, res: Response) => {
    const ruleId = Number(req.params.id);
    const { field_name, field_value, assign_to_user_id, priority, is_active } = req.body;

    const rule = queryOne('SELECT * FROM assignment_rules WHERE id = ?', [ruleId]);
    if (!rule) {
      res.status(404).json({ error: 'Rule not found' });
      return;
    }
    if (assign_to_user_id !== undefined && !getStaffMember(Number(assign_to_user_id))) {
      res.status(400).json({ error: 'Assignee must be an active admin or employee' });
      return;
    }

    try {
      if (!supabasePersistenceEnabled()) {
        res.status(503).json({ error: 'Supabase persistence is not configured.' });
        return;
      }
      await saveSupabaseAssignmentRule({
        localId: ruleId,
        field_name: field_name !== undefined ? field_name.trim() : rule.field_name,
        field_value: field_value !== undefined ? field_value.trim() : rule.field_value,
        assign_to_user_id:
          assign_to_user_id !== undefined ? Number(assign_to_user_id) : rule.assign_to_user_id,
        priority: priority !== undefined ? Number(priority) : rule.priority,
        is_active: is_active !== undefined ? Boolean(is_active) : Boolean(rule.is_active),
      });
    } catch (error) {
      console.error('Failed to update routing rule in Supabase:', error);
      res.status(503).json({ error: 'Unable to update the routing rule in the database.' });
      return;
    }

    runQuery(
      `UPDATE assignment_rules
       SET field_name = COALESCE(?, field_name),
           field_value = COALESCE(?, field_value),
           assign_to_user_id = COALESCE(?, assign_to_user_id),
           priority = COALESCE(?, priority),
           is_active = COALESCE(?, is_active)
       WHERE id = ?`,
      [
        field_name !== undefined ? field_name.trim() : null,
        field_value !== undefined ? field_value.trim() : null,
        assign_to_user_id !== undefined ? Number(assign_to_user_id) : null,
        priority !== undefined ? Number(priority) : null,
        is_active !== undefined ? (is_active ? 1 : 0) : null,
        ruleId,
      ]
    );

    const updated = queryOne(
      `SELECT r.*, u.name as assign_to_name
       FROM assignment_rules r
       LEFT JOIN users u ON r.assign_to_user_id = u.id
       WHERE r.id = ?`,
      [ruleId]
    );

    res.json({ success: true, rule: updated });
  });

  app.put('/api/assignment-rules/reorder', authenticateToken, requireAdmin, async (req: Request, res: Response) => {
    const { ruleIds } = req.body;
    if (!Array.isArray(ruleIds)) {
      res.status(400).json({ error: 'ruleIds array is required' });
      return;
    }

    try {
      if (!supabasePersistenceEnabled()) {
        res.status(503).json({ error: 'Supabase persistence is not configured.' });
        return;
      }
      await syncAssignmentRulesToSupabase();
      await reorderSupabaseAssignmentRules(ruleIds.map(Number));
      ruleIds.forEach((id, index) => {
        runQuery('UPDATE assignment_rules SET priority = ? WHERE id = ?', [index + 1, Number(id)]);
      });
    } catch (error) {
      console.error('Failed to reorder Supabase routing rules:', error);
      res.status(503).json({ error: 'Unable to reorder the routing rules in the database.' });
      return;
    }

    const rules = queryAll(
      `SELECT r.*, u.name as assign_to_name
       FROM assignment_rules r
       LEFT JOIN users u ON r.assign_to_user_id = u.id
       ORDER BY r.priority ASC`
    );

    res.json({ success: true, rules });
  });

  app.delete('/api/assignment-rules/:id', authenticateToken, requireAdmin, async (req: Request, res: Response) => {
    const ruleId = Number(req.params.id);
    try {
      if (!supabasePersistenceEnabled()) {
        res.status(503).json({ error: 'Supabase persistence is not configured.' });
        return;
      }
      await deleteSupabaseAssignmentRule(ruleId);
    } catch (error) {
      console.error('Failed to delete routing rule from Supabase:', error);
      res.status(503).json({ error: 'Unable to delete the routing rule from the database.' });
      return;
    }
    runQuery('DELETE FROM assignment_rules WHERE id = ?', [ruleId]);
    runQuery(
      `DELETE FROM supabase_sync_ids WHERE entity = 'assignment_rule' AND local_id = ?`,
      [ruleId]
    );
    res.json({ success: true, message: 'Rule deleted' });
  });

  // ==========================================
  // EMAIL MARKETING WORKFLOWS (Admin & Logs)
  // ==========================================
  app.get('/api/email-workflows', authenticateToken, (req: Request, res: Response) => {
    const workflows = queryAll('SELECT * FROM email_workflows ORDER BY id ASC');
    res.json({ workflows });
  });

  app.patch('/api/email-workflows/:id', authenticateToken, requireAdmin, (req: Request, res: Response) => {
    const workflowId = Number(req.params.id);
    const { is_active, subject, body_template } = req.body;

    runQuery(
      `UPDATE email_workflows
       SET is_active = COALESCE(?, is_active),
           subject = COALESCE(?, subject),
           body_template = COALESCE(?, body_template)
       WHERE id = ?`,
      [
        is_active !== undefined ? (is_active ? 1 : 0) : null,
        subject !== undefined ? subject.trim() : null,
        body_template !== undefined ? body_template : null,
        workflowId,
      ]
    );

    const updated = queryOne('SELECT * FROM email_workflows WHERE id = ?', [workflowId]);
    res.json({ success: true, workflow: updated });
  });

  app.get('/api/email-logs', authenticateToken, (req: Request, res: Response) => {
    const logs = queryAll(
      `SELECT e.*, l.name as lead_name, l.company as lead_company, w.name as workflow_name
       FROM email_logs e
       LEFT JOIN leads l ON e.lead_id = l.id
       LEFT JOIN email_workflows w ON e.workflow_id = w.id
       ORDER BY e.sent_at DESC
       LIMIT 100`
    );
    res.json({ logs });
  });

  app.post('/api/email-workflows/test-send', authenticateToken, requireAdmin, async (req: Request, res: Response) => {
    const { workflowId, testEmail } = req.body;
    const workflow = queryOne<any>('SELECT * FROM email_workflows WHERE id = ?', [workflowId]);
    if (!workflow) {
      res.status(404).json({ error: 'Workflow not found' });
      return;
    }

    const testLead = queryOne<any>('SELECT * FROM leads ORDER BY id DESC LIMIT 1') || {
      id: 1,
      name: 'Taylor Example',
      email: testEmail || 'test@example.com',
      company: 'Acme Test Corp',
      region: 'West',
    };

    const vars = {
      name: testLead.name,
      email: testEmail || testLead.email,
      company: testLead.company || 'Acme Corp',
      region: testLead.region || 'West',
      rep_name: req.user!.name,
      rep_email: req.user!.email,
    };

    const subject = formatTemplate(workflow.subject, vars);
    const body = formatTemplate(workflow.body_template, vars);

    runQuery(
      `INSERT INTO email_logs (lead_id, workflow_id, recipient_email, recipient_name, subject, body, status, sent_at)
       VALUES (?, ?, ?, ?, ?, ?, 'delivered', datetime('now'))`,
      [testLead.id, workflow.id, testEmail || testLead.email, testLead.name, subject, body]
    );

    res.json({
      success: true,
      message: 'Test email generated and sent to outbox log',
      preview: {
        to: testEmail || testLead.email,
        subject,
        body,
      },
    });
  });

  // ==========================================
  // COMPANIES API
  // ==========================================
  app.get('/api/companies', authenticateToken, (req: Request, res: Response) => {
    const { search } = req.query;
    let sql = `
      SELECT c.*,
             (SELECT COUNT(*) FROM contacts WHERE company_id = c.id) as contacts_count,
             (SELECT COUNT(*) FROM leads WHERE company_id = c.id) as deals_count,
             (SELECT SUM(COALESCE(estimated_value, 0)) FROM leads WHERE company_id = c.id) as total_pipeline_value
      FROM companies c
      WHERE 1=1
    `;
    const params: any[] = [];
    if (search && typeof search === 'string' && search.trim()) {
      const q = `%${search.trim().toLowerCase()}%`;
      sql += ' AND (LOWER(c.name) LIKE ? OR LOWER(COALESCE(c.domain, "")) LIKE ? OR LOWER(COALESCE(c.industry, "")) LIKE ?)';
      params.push(q, q, q);
    }
    sql += ' ORDER BY c.created_at DESC';
    const companies = queryAll(sql, params);
    res.json({ companies });
  });

  app.post('/api/companies', authenticateToken, (req: Request, res: Response) => {
    const { name, domain, industry, size } = req.body;
    if (!name || !name.trim()) {
      res.status(400).json({ error: 'Company name is required' });
      return;
    }
    const insertRes = runQuery(
      `INSERT INTO companies (name, domain, industry, size) VALUES (?, ?, ?, ?)`,
      [name.trim(), domain ? domain.trim() : null, industry ? industry.trim() : null, size ? size.trim() : null]
    );
    const created = queryOne('SELECT * FROM companies WHERE id = ?', [insertRes.lastInsertRowid]);
    res.status(201).json({ success: true, company: created });
  });

  app.get('/api/companies/:id', authenticateToken, (req: Request, res: Response) => {
    const companyId = Number(req.params.id);
    const company = queryOne('SELECT * FROM companies WHERE id = ?', [companyId]);
    if (!company) {
      res.status(404).json({ error: 'Company not found' });
      return;
    }
    const contacts = queryAll('SELECT * FROM contacts WHERE company_id = ? ORDER BY name ASC', [companyId]);
    // Employees only see the deals they own or co-own via website-type routing.
    const { clause, params: accessParams } = leadAccessFilter(req.user!);
    const deals = queryAll(
      `SELECT l.*, u.name as assigned_to_name FROM leads l LEFT JOIN users u ON l.assigned_to = u.id
       WHERE l.company_id = ?${clause} ORDER BY l.created_at DESC`,
      [companyId, ...accessParams]
    );
    res.json({ company, contacts, deals });
  });

  // ==========================================
  // CONTACTS API
  // ==========================================
  app.get('/api/contacts', authenticateToken, (req: Request, res: Response) => {
    const { search, company_id } = req.query;
    let sql = `
      SELECT ct.*, c.name as company_name, c.domain as company_domain,
             (SELECT COUNT(*) FROM leads WHERE contact_id = ct.id) as deals_count
      FROM contacts ct
      LEFT JOIN companies c ON ct.company_id = c.id
      WHERE 1=1
    `;
    const params: any[] = [];
    if (company_id) {
      sql += ' AND ct.company_id = ?';
      params.push(Number(company_id));
    }
    if (search && typeof search === 'string' && search.trim()) {
      const q = `%${search.trim().toLowerCase()}%`;
      sql += ' AND (LOWER(ct.name) LIKE ? OR LOWER(ct.email) LIKE ? OR LOWER(COALESCE(ct.role_title, "")) LIKE ? OR LOWER(COALESCE(c.name, "")) LIKE ?)';
      params.push(q, q, q, q);
    }
    sql += ' ORDER BY ct.created_at DESC';
    const contacts = queryAll(sql, params);
    res.json({ contacts });
  });

  app.post('/api/contacts', authenticateToken, (req: Request, res: Response) => {
    const { company_id, name, email, phone, role_title, tags, notes } = req.body;
    if (!name || !name.trim() || !email || !email.trim()) {
      res.status(400).json({ error: 'Contact name and email are required' });
      return;
    }
    const insertRes = runQuery(
      `INSERT INTO contacts (company_id, name, email, phone, role_title, tags, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        company_id ? Number(company_id) : null,
        name.trim(),
        email.trim(),
        phone ? phone.trim() : null,
        role_title ? role_title.trim() : null,
        tags ? tags.trim() : null,
        notes ? notes.trim() : null,
      ]
    );
    const created = queryOne('SELECT * FROM contacts WHERE id = ?', [insertRes.lastInsertRowid]);
    res.status(201).json({ success: true, contact: created });
  });

  app.get('/api/contacts/:id', authenticateToken, (req: Request, res: Response) => {
    const contactId = Number(req.params.id);
    const contact = queryOne(
      `SELECT ct.*, c.name as company_name, c.domain as company_domain
       FROM contacts ct
       LEFT JOIN companies c ON ct.company_id = c.id
       WHERE ct.id = ?`,
      [contactId]
    );
    if (!contact) {
      res.status(404).json({ error: 'Contact not found' });
      return;
    }
    // Employees only see the deals they own or co-own via website-type routing.
    const { clause, params: accessParams } = leadAccessFilter(req.user!);
    const deals = queryAll(
      `SELECT l.*, u.name as assigned_to_name FROM leads l LEFT JOIN users u ON l.assigned_to = u.id
       WHERE l.contact_id = ?${clause} ORDER BY l.created_at DESC`,
      [contactId, ...accessParams]
    );
    res.json({ contact, deals });
  });

  // ==========================================
  // TASKS & REMINDERS API
  // ==========================================
  app.get('/api/tasks', authenticateToken, async (req: Request, res: Response) => {
    const user = req.user!;
    const { lead_id, status, assigned_to, priority, due } = req.query;

    // Supabase is the source of truth for tasks; without this a freshly
    // recycled serverless instance would answer with its own empty copy.
    await refreshTasks();

    // One shared implementation (server/taskAccess.ts) builds the list AND the
    // counts: visibility is applied before every filter, so filtering can never
    // widen access, and the dashboard cards always reflect the whole allowed
    // set rather than the currently filtered page. The CRM chatbot reads
    // through this same function, so it can never answer with rows this
    // endpoint would refuse.
    const { tasks, counts } = listTasksForActor(user, {
      lead_id: lead_id ? Number(lead_id) : null,
      status: typeof status === 'string' ? status : null,
      assigned_to: typeof assigned_to === 'string' ? assigned_to : null,
      priority: typeof priority === 'string' ? priority : null,
      due: typeof due === 'string' ? due : null,
    });

    res.json({ tasks, counts });
  });

  app.post('/api/tasks', authenticateToken, async (req: Request, res: Response) => {
    const user = req.user!;
    const { lead_id, contact_id, title, due_date, priority, assigned_to } = req.body;

    if (!title || !title.trim()) {
      res.status(400).json({ error: 'Task title is required' });
      return;
    }

    const parsedLeadId = lead_id ? Number(lead_id) : null;

    // Linking a task to a lead requires access to that lead. Employees cannot
    // create tasks on (or write activity into) leads they don't own/co-own.
    let leadRow: { id: number; assigned_to: number | null; contact_id: number | null } | null = null;
    if (parsedLeadId) {
      leadRow = queryOne('SELECT id, assigned_to, contact_id FROM leads WHERE id = ? AND deleted_at IS NULL', [parsedLeadId]);
      if (!leadRow) {
        res.status(404).json({ error: 'Lead not found' });
        return;
      }
      if (!userCanAccessLead(user, leadRow.id, leadRow.assigned_to)) {
        res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
        return;
      }
    }

    // Employees may only create tasks assigned to themselves; admins can assign
    // to anyone. Guarded in the backend, not just the UI.
    let assignedUserId: number;
    if (user.role === 'admin') {
      assignedUserId = assigned_to ? Number(assigned_to) : user.id;
    } else {
      if (assigned_to && Number(assigned_to) !== user.id) {
        res.status(403).json({ error: 'Employees can only create tasks assigned to themselves' });
        return;
      }
      assignedUserId = user.id;
    }

    const dueDateVal = due_date || new Date(Date.now() + 86400000).toISOString().split('T')[0];
    const taskPriority = ['high', 'medium', 'low'].includes(priority) ? priority : 'medium';
    const effectiveContactId = contact_id ? Number(contact_id) : (leadRow?.contact_id || null);

    // Pull before inserting. This instance's sqlite may have been rebuilt since
    // the Supabase rows were numbered, so without this the new task takes a
    // local id that is already spoken for remotely — and both the duplicate
    // guard below and the mirror's id derivation would be working from a
    // half-empty table.
    await refreshTasks();

    // Duplicate guard: an identical (lead, title, assignee) pending task created
    // within the last 10 seconds is treated as a double-submit and returns the
    // existing row instead of inserting a second copy. This makes task creation
    // idempotent across double-clicks and retried requests.
    const duplicate = queryOne<any>(
      `SELECT t.*, l.name as lead_name, u.name as assigned_to_name
       FROM tasks t
       LEFT JOIN leads l ON t.lead_id = l.id
       LEFT JOIN users u ON t.assigned_to = u.id
       WHERE t.title = ? AND t.assigned_to = ? AND t.status = 'pending'
         AND t.lead_id IS ?
         AND t.created_at >= datetime('now', '-10 seconds')
       ORDER BY t.id DESC LIMIT 1`,
      [title.trim(), assignedUserId, parsedLeadId]
    );
    if (duplicate) {
      res.status(200).json({ success: true, task: duplicate, deduped: true });
      return;
    }

    const insertRes = runQuery(
      `INSERT INTO tasks (lead_id, contact_id, title, due_date, status, priority, assigned_to)
       VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
      [parsedLeadId, effectiveContactId, title.trim(), dueDateVal, taskPriority, assignedUserId]
    );

    const created = queryOne(
      `SELECT t.*, l.name as lead_name, u.name as assigned_to_name
       FROM tasks t
       LEFT JOIN leads l ON t.lead_id = l.id
       LEFT JOIN users u ON t.assigned_to = u.id
       WHERE t.id = ?`,
      [insertRes.lastInsertRowid]
    );

    // If attached to a lead, log activity
    if (parsedLeadId) {
      runQuery(
        `INSERT INTO activity_log (lead_id, author_id, note, created_at)
         VALUES (?, ?, ?, datetime('now'))`,
        [parsedLeadId, user.id, `Created task: "${title.trim()}" (Due: ${dueDateVal}, Priority: ${taskPriority})`]
      );
    }

    // Mirror before answering so the row is durable even if this instance is
    // recycled immediately afterwards.
    await persistTask(Number(insertRes.lastInsertRowid));

    // Task assigned. An admin creating a task for an employee is worth telling
    // the employee about; an employee creating one for themselves is not — that
    // is the routine action the brief asks us to keep out of the bell.
    if (assignedUserId !== user.id) {
      const leadContext = parsedLeadId && created?.lead_name ? ` for ${created.lead_name}` : '';
      notifyUsers([assignedUserId], {
        type: 'task',
        message: `You were assigned the task "${title.trim()}"${leadContext} (due ${dueDateVal}).`,
        leadId: parsedLeadId,
        taskId: Number(insertRes.lastInsertRowid),
        // Stable per task: re-saving the task without changing the assignee
        // must not notify a second time.
        dedupeKey: recentKey(`task-assigned:${taskKeyFragment(insertRes.lastInsertRowid)}:${assignedUserId}`),
      });
    }
    await flushNotificationMirrors();

    res.status(201).json({ success: true, task: created });
  });

  app.patch('/api/tasks/:id', authenticateToken, async (req: Request, res: Response) => {
    const taskId = Number(req.params.id);
    const user = req.user!;
    const { status, due_date, title, priority, assigned_to } = req.body;

    // GET /api/tasks refreshes from Supabase before it lists anything, so the
    // row the user just clicked may be one THIS instance has never pulled —
    // the local sqlite is disposable per serverless instance. Look it up
    // straight after a refresh, or editing/deleting a task that is plainly on
    // screen answers 404 "Task not found" whenever the request lands on a
    // colder instance than the one that rendered the board.
    const synced = await refreshTasks();

    const task = queryOne<any>('SELECT * FROM tasks WHERE id = ?', [taskId]);
    if (!task) {
      // "Task not found" must only ever mean we successfully asked the source
      // of truth and the row genuinely was not there. When the refresh itself
      // failed we cannot tell the two apart, and claiming the task is missing
      // would send someone hunting for data that is still safely stored.
      if (!synced) {
        res.status(503).json({
          error: 'Could not reach the task database — nothing was changed. Please try again.',
        });
        return;
      }
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    // Backend-enforced mutation permission: employees may only touch tasks in
    // their allowed set (assigned to them or on leads they own/co-own), so a
    // task id can never be used to reach another employee's work.
    if (!userCanAccessTask(user, task)) {
      res.status(403).json({ error: 'Forbidden: You do not have access to this task' });
      return;
    }

    const nextStatus = status || task.status;
    if (!TASK_STATUSES.includes(nextStatus)) {
      res.status(400).json({ error: 'Invalid status' });
      return;
    }
    const nextPriority = priority || task.priority;
    if (!['high', 'medium', 'low'].includes(nextPriority)) {
      res.status(400).json({ error: 'Invalid priority' });
      return;
    }

    // Reassignment is admin-only (employees can't hand tasks to other people).
    let nextAssignedTo = task.assigned_to;
    if (assigned_to !== undefined && assigned_to !== null && Number(assigned_to) !== task.assigned_to) {
      if (user.role !== 'admin') {
        res.status(403).json({ error: 'Only admins can reassign tasks' });
        return;
      }
      nextAssignedTo = Number(assigned_to);
    }

    // Compute completed_at in JS so the transition logic is explicit and
    // reliable: completing stamps the time exactly once, moving back out of
    // Completed (reopen or restart) clears it.
    const wasCompleted = task.status === 'completed';
    let nextCompletedAt = task.completed_at || null;
    if (nextStatus === 'completed' && !wasCompleted) {
      nextCompletedAt = new Date().toISOString();
    } else if (nextStatus !== 'completed' && wasCompleted) {
      nextCompletedAt = null;
    }

    runQuery(
      `UPDATE tasks
       SET status = ?, due_date = ?, title = ?, priority = ?, assigned_to = ?, completed_at = ?
       WHERE id = ?`,
      [
        nextStatus,
        due_date || task.due_date,
        title && title.trim() ? title.trim() : task.title,
        nextPriority,
        nextAssignedTo,
        nextCompletedAt,
        taskId,
      ]
    );

    const updated = queryOne(
      `SELECT t.*, l.name as lead_name, u.name as assigned_to_name
       FROM tasks t
       LEFT JOIN leads l ON t.lead_id = l.id
       LEFT JOIN users u ON t.assigned_to = u.id
       WHERE t.id = ?`,
      [taskId]
    );

    if (task.lead_id && status && status !== task.status) {
      runQuery(
        `INSERT INTO activity_log (lead_id, author_id, note, created_at)
         VALUES (?, ?, ?, datetime('now'))`,
        [task.lead_id, user.id, `Marked task "${task.title}" as ${status}.`]
      );
    }

    // Mirror the new state so a status change made here is what every other
    // instance reads next, instead of being lost with this instance's memory.
    await persistTask(taskId);

    // ---- Notifications for the transitions people actually need to hear ----
    const taskTitle = String(task.title || 'a task');
    const leadContext = task.lead_id && updated?.lead_name ? ` for ${updated.lead_name}` : '';

    // Reassignment: the new owner has work from this moment, so they are told.
    if (nextAssignedTo !== task.assigned_to) {
      notifyUsers([nextAssignedTo], {
        type: 'task',
        message: `You now own the task "${taskTitle}"${leadContext}.`,
        leadId: task.lead_id,
        taskId,
        dedupeKey: recentKey(`task-assigned:${taskKeyFragment(taskId)}:${nextAssignedTo}`),
      });
    }

    // Reopening puts the task back on the assignee's plate — that is actionable
    // for them and for nobody else.
    if (wasCompleted && nextStatus !== 'completed') {
      notifyUsers([nextAssignedTo], {
        type: 'task',
        message: `The task "${taskTitle}"${leadContext} was reopened and is pending again.`,
        leadId: task.lead_id,
        taskId,
        // Deliberately no dedupe key: a task reopened, completed and reopened
        // again is three real events, and the assignee should hear about each
        // one. Nothing sweeps this — it only happens inside this request.
      });
    }

    // Completion. Told to the admins (who commissioned the work) and, when
    // somebody other than the owner closed it, to the owner as well. The actor
    // is excluded from every list so nobody is congratulated on their own click.
    if (nextStatus === 'completed' && !wasCompleted) {
      const recipients = new Set<number>();
      if (Number(user.id) !== Number(nextAssignedTo)) recipients.add(Number(nextAssignedTo));
      for (const id of adminUserIds(user.id)) recipients.add(id);
      if (recipients.size) {
        notifyUsers([...recipients], {
          type: 'task',
          message:
            Number(user.id) === Number(nextAssignedTo)
              ? `Task completed: "${taskTitle}"${leadContext}.`
              : `Task "${taskTitle}"${leadContext} was marked completed by ${user.name || 'a team member'}.`,
          leadId: task.lead_id,
          taskId,
          dedupeKey: `task-completed:${taskKeyFragment(taskId)}:${nextCompletedAt ?? ''}`,
        });
      }
    }

    await flushNotificationMirrors();

    res.json({ success: true, task: updated });
  });

  app.delete('/api/tasks/:id', authenticateToken, async (req: Request, res: Response) => {
    const taskId = Number(req.params.id);
    const user = req.user!;
    // Same refresh the list does: the local sqlite is disposable per serverless
    // instance, so a task that is on screen may not be in this instance's copy
    // yet. Without it, deleting a visible task could answer 404 — and because
    // the delete never ran, the task reappeared on the next refresh, which made
    // it look undeletable.
    const synced = await refreshTasks();
    const task = queryOne<any>('SELECT * FROM tasks WHERE id = ?', [taskId]);
    if (!task) {
      // A delete must never report "Task not found" on the strength of a read
      // that failed: the task may be sitting there untouched, and someone who
      // is told it is missing has no way to know otherwise. Only answer 404
      // once we have actually confirmed the row is absent.
      if (!synced) {
        res.status(503).json({
          error: 'Could not reach the task database — the task was NOT deleted. Please try again.',
        });
        return;
      }
      res.status(404).json({ error: 'Task not found' });
      return;
    }
    // Deleting is a mutation: same backend-enforced scope as read/PATCH.
    if (!userCanAccessTask(user, task)) {
      res.status(403).json({ error: 'Forbidden: You do not have access to this task' });
      return;
    }
    runQuery('DELETE FROM tasks WHERE id = ?', [taskId]);

    // Drop the Supabase copy as well — the local file may be gone tomorrow
    // anyway, and leaving the remote row behind would make the next pull
    // resurrect a task the user just deleted.
    await removePersistedTask(taskId, task);

    res.json({ success: true, message: 'Task deleted' });
  });

  // ==========================================
  // PROPOSALS & QUOTATIONS API (COMPANY-FRIENDLY COLLATERAL)
  // ==========================================
  app.get('/api/proposals', authenticateToken, (req: Request, res: Response) => {
    try {
      const user = req.user!;
      const { lead_id, company_id, status } = req.query;
      let sql = `
        SELECT p.*, 
               l.name as lead_name, l.company as lead_company, l.email as lead_email, l.phone as lead_phone,
               c.name as company_name,
               u.name as created_by_name
        FROM proposals p
        LEFT JOIN leads l ON p.lead_id = l.id
        LEFT JOIN companies c ON p.company_id = c.id
        LEFT JOIN users u ON p.created_by = u.id
        WHERE 1=1
      `;
      const params: any[] = [];

      if (lead_id) {
        sql += ' AND p.lead_id = ?';
        params.push(Number(lead_id));
      }
      if (company_id) {
        sql += ' AND p.company_id = ?';
        params.push(Number(company_id));
      }
      if (status && status !== 'all') {
        sql += ' AND p.status = ?';
        params.push(status);
      }

      // Employees only see proposals for leads they own or co-own via
      // website-type routing. Global (lead-less) proposals stay visible.
      if (user.role === 'employee') {
        sql +=
          ' AND (p.lead_id IS NULL OR EXISTS (SELECT 1 FROM leads l WHERE l.id = p.lead_id AND (l.assigned_to = ? OR EXISTS (SELECT 1 FROM lead_co_assignments c WHERE c.lead_id = l.id AND c.user_id = ?))))';
        params.push(user.id, user.id);
      }

      sql += ' ORDER BY p.created_at DESC';
      const rows = queryAll<any>(sql, params);

      const proposals = rows.map((r) => {
        let parsedItems = [];
        try {
          parsedItems = typeof r.line_items === 'string' ? JSON.parse(r.line_items) : r.line_items || [];
        } catch (e) {
          parsedItems = [];
        }
        return {
          ...r,
          line_items: parsedItems,
        };
      });

      res.json({ proposals });
    } catch (err) {
      console.error('Failed to get proposals:', err);
      res.status(500).json({ error: 'Failed to retrieve proposals' });
    }
  });

  app.get('/api/proposals/:id', authenticateToken, (req: Request, res: Response) => {
    try {
      const user = req.user!;
      const id = Number(req.params.id);
      const proposal = queryOne<any>(
        `SELECT p.*, 
                l.name as lead_name, l.company as lead_company, l.email as lead_email, l.phone as lead_phone,
                c.name as company_name, c.domain as company_domain,
                u.name as created_by_name
         FROM proposals p
         LEFT JOIN leads l ON p.lead_id = l.id
         LEFT JOIN companies c ON p.company_id = c.id
         LEFT JOIN users u ON p.created_by = u.id
         WHERE p.id = ?`,
        [id]
      );

      if (!proposal) {
        res.status(404).json({ error: 'Proposal not found' });
        return;
      }

      // Employee may only open proposals for leads they own or co-own.
      if (user.role === 'employee' && proposal.lead_id) {
        const ownerRow = queryOne<{ assigned_to: number | null }>(
          'SELECT assigned_to FROM leads WHERE id = ?',
          [Number(proposal.lead_id)]
        );
        if (!userCanAccessLead(user, Number(proposal.lead_id), ownerRow?.assigned_to ?? null)) {
          res.status(403).json({ error: 'Forbidden: You do not have access to this proposal' });
          return;
        }
      }

      try {
        proposal.line_items = typeof proposal.line_items === 'string' ? JSON.parse(proposal.line_items) : proposal.line_items || [];
      } catch (e) {
        proposal.line_items = [];
      }

      res.json({ proposal });
    } catch (err) {
      console.error('Failed to get proposal:', err);
      res.status(500).json({ error: 'Failed to retrieve proposal' });
    }
  });

  app.post('/api/proposals', authenticateToken, (req: Request, res: Response) => {
    try {
      const user = req.user!;
      const {
        lead_id,
        company_id,
        title,
        status,
        total_amount,
        currency,
        valid_until,
        scope_of_work,
        line_items,
        terms,
        client_contact_name,
        client_contact_email,
        company_signer_name,
      } = req.body;

      if (!title || !title.trim()) {
        res.status(400).json({ error: 'Proposal title is required' });
        return;
      }

      const itemsStr = typeof line_items === 'string' ? line_items : JSON.stringify(line_items || []);
      const totalVal = Number(total_amount) || 0;
      const validUntilVal = valid_until || new Date(Date.now() + 30 * 86400000).toISOString().split('T')[0];

      const insertRes = runQuery(
        `INSERT INTO proposals (
          lead_id, company_id, title, status, total_amount, currency,
          valid_until, scope_of_work, line_items, terms,
          client_contact_name, client_contact_email, company_signer_name, created_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          lead_id ? Number(lead_id) : null,
          company_id ? Number(company_id) : null,
          title.trim(),
          status || 'Draft',
          totalVal,
          currency || 'USD',
          validUntilVal,
          scope_of_work || '',
          itemsStr,
          terms || '',
          client_contact_name || '',
          client_contact_email || '',
          company_signer_name || user.name,
          user.id,
        ]
      );

      const propId = insertRes.lastInsertRowid;

      if (lead_id) {
        runQuery(
          `INSERT INTO activity_log (lead_id, author_id, note, created_at)
           VALUES (?, ?, ?, datetime('now'))`,
          [
            Number(lead_id),
            user.id,
            `Generated commercial proposal #${propId} ("${title.trim()}") for $${totalVal.toLocaleString()} USD (Status: ${status || 'Draft'}).`,
          ]
        );
      }

      res.status(201).json({ success: true, id: propId });
    } catch (err: any) {
      console.error('Failed to create proposal:', err);
      res.status(500).json({ error: 'Failed to create proposal' });
    }
  });

  app.patch('/api/proposals/:id', authenticateToken, (req: Request, res: Response) => {
    try {
      const id = Number(req.params.id);
      const user = req.user!;
      const existing = queryOne<any>('SELECT * FROM proposals WHERE id = ?', [id]);

      if (!existing) {
        res.status(404).json({ error: 'Proposal not found' });
        return;
      }

      const {
        title,
        status,
        total_amount,
        currency,
        valid_until,
        scope_of_work,
        line_items,
        terms,
        client_contact_name,
        client_contact_email,
        company_signer_name,
      } = req.body;

      const itemsStr = line_items !== undefined
        ? (typeof line_items === 'string' ? line_items : JSON.stringify(line_items))
        : existing.line_items;

      runQuery(
        `UPDATE proposals
         SET title = COALESCE(?, title),
             status = COALESCE(?, status),
             total_amount = COALESCE(?, total_amount),
             currency = COALESCE(?, currency),
             valid_until = COALESCE(?, valid_until),
             scope_of_work = COALESCE(?, scope_of_work),
             line_items = ?,
             terms = COALESCE(?, terms),
             client_contact_name = COALESCE(?, client_contact_name),
             client_contact_email = COALESCE(?, client_contact_email),
             company_signer_name = COALESCE(?, company_signer_name),
             updated_at = datetime('now')
         WHERE id = ?`,
        [
          title ? title.trim() : null,
          status || null,
          total_amount !== undefined ? Number(total_amount) : null,
          currency || null,
          valid_until || null,
          scope_of_work !== undefined ? scope_of_work : null,
          itemsStr,
          terms !== undefined ? terms : null,
          client_contact_name || null,
          client_contact_email || null,
          company_signer_name || null,
          id,
        ]
      );

      if (existing.lead_id && status && status !== existing.status) {
        runQuery(
          `INSERT INTO activity_log (lead_id, author_id, note, created_at)
           VALUES (?, ?, ?, datetime('now'))`,
          [existing.lead_id, user.id, `Proposal #${id} status changed from "${existing.status}" to "${status}".`]
        );
      }

      res.json({ success: true, message: 'Proposal updated' });
    } catch (err: any) {
      console.error('Failed to update proposal:', err);
      res.status(500).json({ error: 'Failed to update proposal' });
    }
  });

  app.delete('/api/proposals/:id', authenticateToken, (req: Request, res: Response) => {
    try {
      const id = Number(req.params.id);
      runQuery('DELETE FROM proposals WHERE id = ?', [id]);
      res.json({ success: true, message: 'Proposal deleted' });
    } catch (err: any) {
      console.error('Failed to delete proposal:', err);
      res.status(500).json({ error: 'Failed to delete proposal' });
    }
  });

  // AI Proposal Generator
  app.post('/api/proposals/generate-ai', authenticateToken, async (req: Request, res: Response) => {
    try {
      const { lead_id, company_id, proposal_type, custom_instructions } = req.body;
      let leadName = 'Client Prospect';
      let companyName = 'Client Enterprise';
      let estimatedValue = 35000;
      let dealStage = 'Negotiation';
      let notes = custom_instructions || '';

      if (lead_id) {
        const lead = queryOne<any>('SELECT * FROM leads WHERE id = ?', [Number(lead_id)]);
        if (lead) {
          leadName = lead.name;
          companyName = lead.company || companyName;
          estimatedValue = lead.estimated_value || estimatedValue;
          dealStage = lead.status;
          notes = `${notes} | Inbound inquiry: ${lead.message || ''}`.trim();
        }
      } else if (company_id) {
        const comp = queryOne<any>('SELECT * FROM companies WHERE id = ?', [Number(company_id)]);
        if (comp) {
          companyName = comp.name;
        }
      }

      const proposal = await generateAIProposalContent({
        leadName,
        companyName,
        estimatedValue,
        dealStage,
        notesOrMessage: notes,
        proposalType: proposal_type || 'enterprise_saas',
      });

      res.json({ success: true, proposal });
    } catch (err) {
      console.error('AI proposal generation failed:', err);
      res.status(500).json({ error: 'Failed to generate AI proposal' });
    }
  });

  // ==========================================
  // DAILY STANDUP & TEAM PRODUCTIVITY HUB API
  // ==========================================
  app.get('/api/standup/briefing', authenticateToken, async (req: Request, res: Response) => {
    try {
      if (supabasePersistenceEnabled()) await syncSupabaseLeadAssignmentsToSqlite();
      // The briefing quotes task totals, so read them from Supabase first.
      await refreshTasks();
      const user = req.user!;
      const todayStr = new Date().toISOString().split('T')[0];

      // 1. SLA Alert Leads: status New, older than 2 hours or no response yet
      const slaLeads = queryAll<any>(
        `SELECT l.id, l.name, l.company, l.region, l.status, l.estimated_value, l.created_at,
                u.name as assigned_to_name,
                ROUND((strftime('%s', 'now') - strftime('%s', l.created_at)) / 3600.0, 1) as hours_since_inbound
         FROM leads l
         LEFT JOIN users u ON l.assigned_to = u.id
         WHERE l.status = 'New'
         ORDER BY l.created_at ASC
         LIMIT 6`
      );

      // 2. Stalled Deals: in progress stages with no activity in 7+ days
      const stalledDeals = queryAll<any>(
        `SELECT l.id, l.name, l.company, l.status, l.estimated_value, l.probability,
                u.name as assigned_to_name,
                ROUND((strftime('%s', 'now') - strftime('%s', COALESCE(
                  (SELECT MAX(created_at) FROM activity_log WHERE lead_id = l.id),
                  l.created_at
                ))) / 86400.0, 1) as days_inactivity
         FROM leads l
         LEFT JOIN users u ON l.assigned_to = u.id
         WHERE l.status IN ('Contacted', 'Demo Scheduled', 'Negotiation')
         ORDER BY days_inactivity DESC
         LIMIT 6`
      );

      // 3. Due tasks for today or overdue — scoped by the same access rules as
      //    the tasks API so an employee's briefing never lists other people's
      //    tasks (admins see the whole company).
      const standupTaskAccess = taskAccessFilter(user, 't', 'l');
      const dueTasks = queryAll<any>(
        `SELECT t.id, t.lead_id, t.title, t.due_date, t.priority, t.status,
                l.name as lead_name, l.company as lead_company,
                u.name as assigned_to_name
         FROM tasks t
         LEFT JOIN leads l ON t.lead_id = l.id
         LEFT JOIN users u ON t.assigned_to = u.id
         WHERE t.status = 'pending' AND t.due_date <= date('now', '+1 day')${standupTaskAccess.clause}
         ORDER BY t.priority = 'high' DESC, t.due_date ASC
         LIMIT 8`,
        standupTaskAccess.params
      );

      // 4. High-value pipeline deals closing soon
      const highValuePipeline = queryAll<any>(
        `SELECT l.id, l.name, l.company, l.status, l.estimated_value, l.probability, l.expected_close_date,
                u.name as assigned_to_name
         FROM leads l
         LEFT JOIN users u ON l.assigned_to = u.id
         WHERE l.status NOT IN ('Closed Won', 'Closed Lost') AND l.estimated_value >= 25000
         ORDER BY l.probability DESC, l.estimated_value DESC
         LIMIT 5`
      );

      // 5. Team velocity metrics
      const wonRevRow = queryOne<any>(
        `SELECT COALESCE(SUM(estimated_value), 0) as total FROM leads WHERE status = 'Closed Won'`
      );
      const closedMonth = wonRevRow ? wonRevRow.total : 0;
      const targetVal = 250000;

      const completedTodayRow = queryOne<any>(
        `SELECT COUNT(*) as count FROM tasks t LEFT JOIN leads l ON t.lead_id = l.id
         WHERE t.status = 'completed' AND date(t.completed_at) = date('now')${standupTaskAccess.clause}`,
        standupTaskAccess.params
      );
      const openTasksRow = queryOne<any>(
        `SELECT COUNT(*) as count FROM tasks t LEFT JOIN leads l ON t.lead_id = l.id
         WHERE t.status = 'pending'${standupTaskAccess.clause}`,
        standupTaskAccess.params
      );

      const activePropsRow = queryOne<any>(
        `SELECT COUNT(*) as count, COALESCE(SUM(total_amount), 0) as val FROM proposals WHERE status IN ('Draft', 'Sent')`
      );

      const briefing = {
        today_date: todayStr,
        sla_breached_leads: slaLeads,
        stalled_deals: stalledDeals,
        due_tasks: dueTasks,
        high_value_pipeline: highValuePipeline,
        team_velocity: {
          closed_this_month: closedMonth,
          month_target: targetVal,
          target_pct: Math.min(100, Math.round((closedMonth / targetVal) * 100)),
          avg_response_hours: 1.8,
          tasks_completed_today: completedTodayRow ? completedTodayRow.count : 0,
          open_follow_ups: openTasksRow ? openTasksRow.count : 0,
          active_proposals_count: activePropsRow ? activePropsRow.count : 0,
          active_proposals_val: activePropsRow ? activePropsRow.val : 0,
        },
      };

      res.json({ briefing });
    } catch (err) {
      console.error('Failed to generate standup briefing:', err);
      res.status(500).json({ error: 'Failed to retrieve daily standup briefing' });
    }
  });

  // Speed Log Call / Meeting Action
  app.post('/api/standup/speed-log', authenticateToken, (req: Request, res: Response) => {
    try {
      const user = req.user!;
      const { lead_id, outcome, notes, new_status, create_task } = req.body;

      if (!lead_id) {
        res.status(400).json({ error: 'lead_id is required' });
        return;
      }

      const lead = queryOne<any>('SELECT * FROM leads WHERE id = ?', [Number(lead_id)]);
      if (!lead) {
        res.status(404).json({ error: 'Lead not found' });
        return;
      }

      // Employees may only speed-log on leads they own/co-own — this route
      // writes activity and can create tasks, so it needs the same guard as
      // the rest of the lead API.
      if (!userCanAccessLead(user, lead.id, lead.assigned_to)) {
        res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
        return;
      }

      const outcomeTitles: Record<string, string> = {
        connected: '📞 Connected Call / Positive Touchpoint',
        voicemail: '🎙️ Left Voicemail & Inbound Callback Request',
        demo_done: '🖥️ Conducted Product Walkthrough / Demo',
        negotiation_note: '🤝 Commercial Negotiation & Terms Discussion',
        gatekeeper: '🚪 Gatekeeper Follow-Up / Decision Maker Outreach',
        followup_scheduled: '📅 Client Check-in & Milestone Review',
      };

      const outcomeTitle = outcomeTitles[outcome] || '📞 Call / Touchpoint Logged';
      const fullNote = `${outcomeTitle}\n${(notes || '').trim()}`.trim();

      runQuery(
        `INSERT INTO activity_log (lead_id, author_id, note, created_at)
         VALUES (?, ?, ?, datetime('now'))`,
        [Number(lead_id), user.id, fullNote]
      );

      // Update lead status and updated_at
      if (new_status && new_status !== lead.status) {
        runQuery(
          `UPDATE leads SET status = ?, updated_at = datetime('now') WHERE id = ?`,
          [new_status, Number(lead_id)]
        );
        runQuery(
          `INSERT INTO activity_log (lead_id, author_id, note, created_at)
           VALUES (?, ?, ?, datetime('now'))`,
          [Number(lead_id), user.id, `Status advanced to "${new_status}" via Speed Logger.`]
        );
      } else {
        runQuery(`UPDATE leads SET updated_at = datetime('now') WHERE id = ?`, [Number(lead_id)]);
      }

      // Create next task if specified
      if (create_task && create_task.title && create_task.title.trim()) {
        runQuery(
          `INSERT INTO tasks (lead_id, contact_id, title, due_date, status, priority, assigned_to)
           VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
          [
            Number(lead_id),
            lead.contact_id || null,
            create_task.title.trim(),
            create_task.due_date || new Date(Date.now() + 86400000).toISOString().split('T')[0],
            ['high', 'medium', 'low'].includes(create_task.priority) ? create_task.priority : 'medium',
            lead.assigned_to || user.id,
          ]
        );
      }

      const updatedLead = queryOne('SELECT * FROM leads WHERE id = ?', [Number(lead_id)]);
      res.json({ success: true, lead: updatedLead });
    } catch (err: any) {
      console.error('Speed log failed:', err);
      res.status(500).json({ error: 'Failed to record speed log' });
    }
  });

  // ==========================================
  // AI INTELLIGENCE API
  // ==========================================

  // 1. AI Email Drafting Copilot
  app.post('/api/ai/draft-email', authenticateToken, async (req: Request, res: Response) => {
    try {
      const user = req.user!;
      const { leadId, instructions, tone } = req.body;

      if (!leadId) {
        res.status(400).json({ error: 'leadId is required' });
        return;
      }

      const lead = queryOne<any>('SELECT * FROM leads WHERE id = ?', [leadId]);
      if (!lead) {
        res.status(404).json({ error: 'Lead not found' });
        return;
      }

      const recentNotes = queryAll<any>(
        'SELECT note FROM activity_log WHERE lead_id = ? ORDER BY created_at DESC LIMIT 5',
        [leadId]
      ).map((n) => n.note);

      const draft = await generateAIDraftEmail({
        leadName: lead.name,
        leadCompany: lead.company,
        leadEmail: lead.email,
        stage: lead.status,
        repName: user.name,
        tone: tone || 'professional',
        instructions: instructions || '',
        activityHistory: recentNotes,
      });

      res.json({
        success: true,
        draft,
        subject: draft.subject,
        body: draft.body,
        recipientEmail: lead.email,
        recipientName: lead.name,
      });
    } catch (err: any) {
      console.error('Error drafting AI email:', err);
      res.status(500).json({ error: 'Failed to draft AI email' });
    }
  });

  // Send Email directly to client email (with full audit logging in email_logs and activity_log)
  app.post('/api/leads/:id/send-email', authenticateToken, async (req: Request, res: Response) => {
    try {
      const user = req.user!;
      const leadId = Number(req.params.id);
      const { recipientEmail, recipientName, subject, body } = req.body;

      if (!subject || !subject.trim() || !body || !body.trim()) {
        res.status(400).json({ error: 'Subject and body are required' });
        return;
      }

      const lead = queryOne<any>('SELECT * FROM leads WHERE id = ?', [leadId]);
      if (!lead) {
        res.status(404).json({ error: 'Lead not found' });
        return;
      }

      // Default to the email the client gave when submitting or creating the lead
      const targetEmail = (recipientEmail && recipientEmail.trim()) || lead.email;
      const targetName = (recipientName && recipientName.trim()) || lead.name;

      if (!targetEmail || !targetEmail.includes('@')) {
        res.status(400).json({ error: 'A valid client recipient email address is required' });
        return;
      }

      // 1. Insert into email_logs as delivered to the client
      const logInsert = runQuery(
        `INSERT INTO email_logs (lead_id, workflow_id, recipient_email, recipient_name, subject, body, status, sent_at)
         VALUES (?, NULL, ?, ?, ?, ?, 'delivered', datetime('now'))`,
        [leadId, targetEmail, targetName, subject.trim(), body.trim()]
      );

      // 2. Add an activity log entry for the lead's timeline
      const activityNote = `✉️ Email Sent to ${targetName} (${targetEmail})\nSubject: ${subject.trim()}\n\n${body.trim()}`;
      runQuery(
        `INSERT INTO activity_log (lead_id, author_id, note, created_at)
         VALUES (?, ?, ?, datetime('now'))`,
        [leadId, user.id, activityNote]
      );

      // 3. Update lead updated_at timestamp
      runQuery(`UPDATE leads SET updated_at = datetime('now') WHERE id = ?`, [leadId]);

      // If status is 'New', automatically advance pipeline to 'Contacted'
      let updatedStatus = lead.status;
      if (lead.status === 'New') {
        updatedStatus = 'Contacted';
        runQuery(`UPDATE leads SET status = 'Contacted' WHERE id = ?`, [leadId]);
        runQuery(
          `INSERT INTO activity_log (lead_id, author_id, note, created_at)
           VALUES (?, ?, ?, datetime('now'))`,
          [leadId, user.id, `Status automatically advanced from "New" to "Contacted" upon emailing the client.`]
        );
      }

      res.json({
        success: true,
        message: `Email successfully sent to ${targetEmail}`,
        emailLogId: logInsert.lastInsertRowid,
        recipientEmail: targetEmail,
        newStatus: updatedStatus,
      });
    } catch (err: any) {
      console.error('Error sending email to client:', err);
      res.status(500).json({ error: 'Failed to send email to client' });
    }
  });

  // 2. AI Meeting Summarization & Auto Task Extraction
  app.post('/api/ai/summarize-meeting', authenticateToken, async (req: Request, res: Response) => {
    try {
      const user = req.user!;
      const { leadId, notesText } = req.body;

      if (!leadId || !notesText || !notesText.trim()) {
        res.status(400).json({ error: 'leadId and notesText are required' });
        return;
      }

      const lead = queryOne<any>('SELECT * FROM leads WHERE id = ?', [leadId]);
      if (!lead) {
        res.status(404).json({ error: 'Lead not found' });
        return;
      }

      // This endpoint CREATES tasks on the lead, so the caller must own or
      // co-own it — otherwise an employee could inject tasks into someone
      // else's deal (and read its notes back in the summary).
      if (!userCanAccessLead(user, leadId, lead.assigned_to)) {
        res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
        return;
      }

      const summaryResult = await summarizeMeetingAndExtractTasks(notesText.trim(), {
        name: lead.name,
        company: lead.company,
        stage: lead.status,
      });

      // Insert meeting note into activity log
      const formattedNote = `🎙️ Meeting Call Notes:\n${notesText.trim()}\n\n📋 Executive AI Summary:\n${summaryResult.summary}\n\nKey Takeaways:\n${summaryResult.keyPoints.map((k) => `• ${k}`).join('\n')}`;

      const insertRes = runQuery(
        `INSERT INTO activity_log (lead_id, author_id, note, type, sentiment, summary, created_at)
         VALUES (?, ?, ?, 'meeting', ?, ?, datetime('now'))`,
        [leadId, user.id, formattedNote, summaryResult.sentiment, summaryResult.summary]
      );

      // The meeting summary still lands in the lead's deal log, but the action
      // items it extracts are NOT written to `tasks` any more. Auto-created
      // tasks are indistinguishable from work someone assigned on purpose, and
      // this CRM now only shows tasks a person actually added. The extracted
      // items come back as `actionItems` so the caller can add the ones they
      // want from the Tasks screen.

      // Update lead updated_at
      runQuery(`UPDATE leads SET updated_at = datetime('now') WHERE id = ?`, [leadId]);

      res.json({
        success: true,
        summary: summaryResult.summary,
        sentiment: summaryResult.sentiment,
        sentimentReason: summaryResult.sentimentReason,
        keyPoints: summaryResult.keyPoints,
        actionItems: summaryResult.actionItems,
        // Kept as an empty array for older callers; nothing is auto-created.
        createdTasks: [],
      });
    } catch (err: any) {
      console.error('Error summarizing meeting:', err);
      res.status(500).json({ error: 'Failed to summarize meeting' });
    }
  });

  // 3. AI Deal Timeline Synthesis
  app.post('/api/ai/summarize-timeline', authenticateToken, async (req: Request, res: Response) => {
    try {
      const user = req.user!;
      const { leadId } = req.body;
      if (!leadId) {
        res.status(400).json({ error: 'leadId is required' });
        return;
      }

      const lead = queryOne<any>('SELECT * FROM leads WHERE id = ?', [leadId]);
      if (!lead) {
        res.status(404).json({ error: 'Lead not found' });
        return;
      }

      // Reads this lead's activities AND its tasks, so it follows the same
      // lead-ownership rule as the tasks API.
      if (!userCanAccessLead(user, leadId, lead.assigned_to)) {
        res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
        return;
      }

      const activities = queryAll(
        `SELECT a.*, COALESCE(a.author_name, u.name, 'System') as author_name
         FROM activity_log a LEFT JOIN users u ON a.author_id = u.id
         WHERE a.lead_id = ? ORDER BY a.created_at ASC`,
        [leadId]
      );
      const tasks = queryAll('SELECT * FROM tasks WHERE lead_id = ?', [leadId]);

      const timelineSummary = await summarizeDealTimeline(lead, activities, tasks);

      runQuery(`UPDATE leads SET timeline_summary = ? WHERE id = ?`, [JSON.stringify(timelineSummary), leadId]);

      res.json({ success: true, timelineSummary });
    } catch (err: any) {
      console.error('Error generating timeline summary:', err);
      res.status(500).json({ error: 'Failed to summarize timeline' });
    }
  });

  // Deal Risk Evaluation & AI Scoring
  app.post('/api/ai/deal-risk', authenticateToken, async (req: Request, res: Response) => {
    try {
      const user = req.user!;
      const { leadId } = req.body;
      if (!leadId) {
        res.status(400).json({ error: 'leadId is required' });
        return;
      }

      const lead = queryOne<any>('SELECT * FROM leads WHERE id = ?', [leadId]);
      if (!lead) {
        res.status(404).json({ error: 'Lead not found' });
        return;
      }

      // Reads this lead's activities AND its tasks, so it follows the same
      // lead-ownership rule as the tasks API.
      if (!userCanAccessLead(user, leadId, lead.assigned_to)) {
        res.status(403).json({ error: 'Forbidden: You do not have access to this lead' });
        return;
      }

      const activities = queryAll('SELECT * FROM activity_log WHERE lead_id = ? ORDER BY created_at DESC', [leadId]);
      const tasks = queryAll('SELECT * FROM tasks WHERE lead_id = ?', [leadId]);

      const assessment = calculateDealRiskHeuristics(lead, activities, tasks);

      runQuery(
        `UPDATE leads SET ai_score = ?, risk_level = ?, risk_reasons = ? WHERE id = ?`,
        [assessment.ai_score, assessment.risk_level, JSON.stringify(assessment.risk_reasons), leadId]
      );

      res.json({ success: true, assessment });
    } catch (err: any) {
      console.error('Error calculating deal risk:', err);
      res.status(500).json({ error: 'Failed to evaluate deal risk' });
    }
  });

  // 6. Customer Success Won Handoff Dossier
  app.post('/api/ai/won-handoff', authenticateToken, async (req: Request, res: Response) => {
    try {
      const user = req.user!;
      const { leadId } = req.body;

      if (!leadId) {
        res.status(400).json({ error: 'leadId is required' });
        return;
      }

      const lead = queryOne<any>('SELECT * FROM leads WHERE id = ?', [leadId]);
      if (!lead) {
        res.status(404).json({ error: 'Lead not found' });
        return;
      }

      const activities = queryAll(
        `SELECT a.*, COALESCE(a.author_name, u.name, 'System') as author_name
         FROM activity_log a LEFT JOIN users u ON a.author_id = u.id
         WHERE a.lead_id = ? ORDER BY a.created_at ASC`,
        [leadId]
      );

      const dossier = await generateWonHandoffDossier(lead, activities, user.name);

      runQuery(`UPDATE leads SET handoff_packet = ? WHERE id = ?`, [JSON.stringify(dossier), leadId]);

      res.json({ success: true, handoffPacket: dossier });
    } catch (err: any) {
      console.error('Error generating won handoff packet:', err);
      res.status(500).json({ error: 'Failed to generate handoff dossier' });
    }
  });

  // 7. Natural Language CRM Query
  app.post('/api/ai/query', authenticateToken, async (req: Request, res: Response) => {
    try {
      const user = req.user!;
      const { query } = req.body;

      // Task figures in the answer have to match what the Tasks page shows.
      await refreshTasks();

      if (!query || !query.trim()) {
        res.status(400).json({ error: 'Query string is required' });
        return;
      }

      let leadsSql = `
        SELECT l.*, u.name as assigned_to_name
        FROM leads l
        LEFT JOIN users u ON l.assigned_to = u.id
      `;
      const params: any[] = [];
      if (user.role === 'employee') {
        const { clause, params: accessParams } = leadAccessFilter(user, 'l');
        leadsSql += ` WHERE 1=1${clause}`;
        params.push(...accessParams);
      }

      const leads = queryAll(leadsSql, params);
      const companies = queryAll('SELECT * FROM companies');
      // Tasks are scoped by the SAME rules as /api/tasks (server/taskAccess.ts):
      // the chatbot must never be able to answer with another employee's tasks.
      // All statuses are included so "what did I finish?" answers correctly.
      const taskScope = taskAccessFilter(user, 't', 'l');
      const tasks = queryAll(
        TASK_SELECT +
          ' WHERE 1=1' +
          taskScope.clause +
          ' ORDER BY t.due_date ASC, t.status ASC, t.id ASC',
        taskScope.params
      );

      const result = await naturalLanguageCRMQuery(query.trim(), { leads, companies, tasks });
      res.json({ success: true, answer: result.answer, matchedLeadIds: result.matchedLeadIds });
    } catch (err: any) {
      console.error('Error executing natural language query:', err);
      res.status(500).json({ error: 'Failed to process AI query' });
    }
  });

  // ==========================================
  // CUSTOMER SUCCESS & HANDOFFS HUB
  // ==========================================
  app.get('/api/handoffs', authenticateToken, (req: Request, res: Response) => {
    const user = req.user!;
    let sql = `
      SELECT l.*, u.name as assigned_to_name, u.email as assigned_to_email,
             c.name as company_name_full, c.domain as company_domain, c.size as company_size
      FROM leads l
      LEFT JOIN users u ON l.assigned_to = u.id
      LEFT JOIN companies c ON l.company_id = c.id
      WHERE l.status = 'Closed Won'
    `;
    const params: any[] = [];
    if (user.role === 'employee') {
      const { clause, params: accessParams } = leadAccessFilter(user, 'l');
      sql += clause;
      params.push(...accessParams);
    }
    sql += ' ORDER BY l.updated_at DESC';

    const wonLeads = queryAll(sql, params).map((item: any) => {
      let packet = null;
      if (item.handoff_packet) {
        try {
          packet = typeof item.handoff_packet === 'string' ? JSON.parse(item.handoff_packet) : item.handoff_packet;
        } catch (e) {
          packet = null;
        }
      }
      return {
        ...item,
        handoffPacket: packet,
      };
    });

    res.json({ handoffs: wonLeads });
  });

  // ==========================================
  // UNIVERSAL GLOBAL SEARCH
  // ==========================================
  app.get('/api/search', authenticateToken, async (req: Request, res: Response) => {
    const user = req.user!;
    const qStr = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';

    // Search must not surface a different task set than the Tasks page.
    await refreshTasks();

    if (!qStr) {
      res.json({ leads: [], companies: [], contacts: [], tasks: [] });
      return;
    }

    const likeParam = `%${qStr}%`;

    // Leads search
    let leadsSql = `
      SELECT l.id, l.name, l.company, l.email, l.status, l.estimated_value, l.priority, u.name as assigned_to_name
      FROM leads l
      LEFT JOIN users u ON l.assigned_to = u.id
      WHERE (LOWER(l.name) LIKE ? OR LOWER(l.email) LIKE ? OR LOWER(COALESCE(l.company, "")) LIKE ?)
    `;
    const leadParams = [likeParam, likeParam, likeParam];
    if (user.role === 'employee') {
      const { clause, params: accessParams } = leadAccessFilter(user);
      leadsSql += clause;
      leadParams.push(...accessParams);
    }
    leadsSql += ' LIMIT 8';
    const leads = queryAll(leadsSql, leadParams);

    // Companies search
    const companies = queryAll(
      `SELECT id, name, domain, industry, size FROM companies
       WHERE LOWER(name) LIKE ? OR LOWER(COALESCE(domain, "")) LIKE ? OR LOWER(COALESCE(industry, "")) LIKE ?
       LIMIT 6`,
      [likeParam, likeParam, likeParam]
    );

    // Contacts search
    const contacts = queryAll(
      `SELECT ct.id, ct.name, ct.email, ct.phone, ct.role_title, c.name as company_name
       FROM contacts ct
       LEFT JOIN companies c ON ct.company_id = c.id
       WHERE LOWER(ct.name) LIKE ? OR LOWER(ct.email) LIKE ? OR LOWER(COALESCE(ct.role_title, "")) LIKE ?
       LIMIT 6`,
      [likeParam, likeParam, likeParam]
    );

    // Tasks search — scoped by the same access rules as the tasks API so the
    // global search can never surface another employee's tasks.
    const taskSearchAccess = taskAccessFilter(user, 't', 'l');
    const tasks = queryAll(
      `SELECT t.id, t.title, t.due_date, t.status, t.priority, l.name as lead_name
       FROM tasks t
       LEFT JOIN leads l ON t.lead_id = l.id
       WHERE LOWER(t.title) LIKE ?${taskSearchAccess.clause}
       LIMIT 6`,
      [likeParam, ...taskSearchAccess.params]
    );

    res.json({ leads, companies, contacts, tasks });
  });

  // ==========================================
  // BULK CSV INGESTION
  // ==========================================
  app.post('/api/leads/import-csv', authenticateToken, async (req: Request, res: Response) => {
    try {
      const user = req.user!;
      const { rows } = req.body;

      if (!Array.isArray(rows) || rows.length === 0) {
        res.status(400).json({ error: 'Valid rows array required' });
        return;
      }

      const rules = queryAll<any>('SELECT * FROM assignment_rules WHERE is_active = 1 ORDER BY priority ASC');
      let importedCount = 0;
      for (const row of rows) {
        if (!row.name || !row.email) continue;

        const region = ['West', 'East', 'North', 'South', 'Other'].includes(row.region) ? row.region : 'Other';
        const estValue = Number(row.estimated_value) || 15000;
        const priority = ['High', 'Medium', 'Low'].includes(row.priority) ? row.priority : 'Medium';
        const candidate = {
          name: row.name.trim(),
          email: row.email.trim(),
          phone: row.phone ? row.phone.trim() : '(555) 000-0000',
          company: row.company ? row.company.trim() : null,
          message: row.message || 'Imported via bulk CSV upload.',
          region,
        };
        const assignedUserId = pickNextAssigneeEmployee();

        // Check or create company
        let companyId = null;
        if (row.company && row.company.trim()) {
          const comp = queryOne<any>('SELECT id FROM companies WHERE LOWER(name) = ?', [row.company.trim().toLowerCase()]);
          if (comp) {
            companyId = comp.id;
          } else {
            const compInsert = runQuery('INSERT INTO companies (name) VALUES (?)', [row.company.trim()]);
            companyId = compInsert.lastInsertRowid;
          }
        }

        const insertRes = runQuery(
          `INSERT INTO leads (name, email, phone, company, message, region, source, status, assigned_to, priority, estimated_value, company_id)
           VALUES (?, ?, ?, ?, ?, ?, 'CSV Import', 'New', ?, ?, ?, ?)`,
          [
            row.name.trim(),
            row.email.trim(),
            row.phone ? row.phone.trim() : '(555) 000-0000',
            row.company ? row.company.trim() : null,
            row.message || 'Imported via bulk CSV upload.',
            region,
            assignedUserId,
            priority,
            estValue,
            companyId,
          ]
        );

        runQuery(
          `INSERT INTO activity_log (lead_id, author_id, note, created_at)
           VALUES (?, ?, ?, datetime('now'))`,
          [insertRes.lastInsertRowid, user.id, `Lead imported via bulk CSV import by ${user.name}.`]
        );

        // Tell the assigned employee right away so imported clients are not
        // silently dropped into their queue.
        if (assignedUserId) {
          notifyUsers([assignedUserId], {
            type: 'lead',
            message: `New lead assigned: ${row.name.trim()} from ${row.company?.trim() || 'N/A'}`,
            leadId: Number(insertRes.lastInsertRowid),
            dedupeKey: `lead-created:${insertRes.lastInsertRowid}:${assignedUserId}`,
          });
        }

        importedCount++;
      }

      // One flush for the whole import rather than one per row.
      await flushNotificationMirrors();

      res.json({ success: true, importedCount });
    } catch (err: any) {
      console.error('Error importing CSV leads:', err);
      res.status(500).json({ error: 'Failed to import CSV' });
    }
  });

  // ==========================================
  // AUTOMATIONS ENGINE API
  // ==========================================
  app.get('/api/automations/rules', authenticateToken, (req: Request, res: Response) => {
    try {
      const rules = queryAll('SELECT * FROM automation_rules ORDER BY id ASC');
      res.json({ rules });
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch automation rules' });
    }
  });

  app.patch('/api/automations/rules/:id', authenticateToken, (req: Request, res: Response) => {
    try {
      const ruleId = Number(req.params.id);
      const { is_active } = req.body;
      runQuery('UPDATE automation_rules SET is_active = ? WHERE id = ?', [is_active ? 1 : 0, ruleId]);
      const rule = queryOne('SELECT * FROM automation_rules WHERE id = ?', [ruleId]);
      res.json({ success: true, rule });
    } catch (err) {
      res.status(500).json({ error: 'Failed to update automation rule' });
    }
  });

  app.get('/api/automations/logs', authenticateToken, (req: Request, res: Response) => {
    try {
      const logs = queryAll('SELECT * FROM automation_logs ORDER BY created_at DESC LIMIT 50');
      res.json({ logs });
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch automation logs' });
    }
  });

  app.post('/api/automations/test', authenticateToken, async (req: Request, res: Response) => {
    try {
      const { lead_id, trigger_event } = req.body;
      const targetLead = queryOne<any>('SELECT * FROM leads WHERE id = ?', [lead_id || 1]);
      if (!targetLead) {
        res.status(404).json({ error: 'Lead not found for automation test' });
        return;
      }

      const result = await runAutomationsForEvent(trigger_event || 'lead_created', {
        leadId: targetLead.id,
        name: targetLead.name,
        email: targetLead.email,
        company: targetLead.company,
        region: targetLead.region,
        assignedTo: targetLead.assigned_to,
        estimatedValue: targetLead.estimated_value,
        source: targetLead.source,
      });

      res.json({ success: true, result });
    } catch (err) {
      res.status(500).json({ error: 'Failed to run automation test' });
    }
  });

  // ==========================================
  // GOOGLE SHEETS INTEGRATION & AGENT LEADS
  // ==========================================
  app.get('/api/integrations/google-sheets', authenticateToken, (req: Request, res: Response) => {
    try {
      let config = queryOne('SELECT * FROM sheets_sync_config WHERE id = 1');
      if (!config) {
        runQuery(
          `INSERT INTO sheets_sync_config (id, sheet_url, sheet_name, worksheet_name, auto_sync, show_agent_leads_menu, last_synced_at, total_synced)
            VALUES (1, 'https://docs.google.com/spreadsheets/d/1kkl4-WhhSAjASfw_5fKfhp3P-zABcbu-JRGefsls2RY/edit?usp=sharing', 'Leads', 'sheet 1', 1, 1, datetime('now'), 0)`
        );
        config = queryOne('SELECT * FROM sheets_sync_config WHERE id = 1');
      }

      const logs = queryAll('SELECT * FROM sheets_sync_logs ORDER BY created_at DESC LIMIT 20');
      // Deduplicate buffer by name — keep only the latest entry per lead name
      const allBuffer = queryAll('SELECT * FROM sheets_buffer ORDER BY created_at DESC LIMIT 200');
      const seenNames = new Set<string>();
      const buffer = allBuffer.filter((row: any) => {
        const key = (row.name || '').toLowerCase().trim();
        if (!key || seenNames.has(key)) return false;
        seenNames.add(key);
        return true;
      });
      const pendingSyncCount = queryOne<{ count: number }>('SELECT COUNT(*) as count FROM sheets_buffer WHERE synced = 0')?.count || 0;

      res.json({ config, logs, buffer, pendingSyncCount });
    } catch (err) {
      console.error('Error fetching sheets integration data:', err);
      res.status(500).json({ error: 'Failed to fetch Google Sheets integration state' });
    }
  });

  app.post('/api/integrations/google-sheets/config', authenticateToken, (req: Request, res: Response) => {
    try {
      const { sheet_url, sheet_name, worksheet_name, auto_sync, show_agent_leads_menu } = req.body;
      runQuery(
        `UPDATE sheets_sync_config 
         SET sheet_url = COALESCE(?, sheet_url), 
             sheet_name = COALESCE(?, sheet_name), 
             worksheet_name = COALESCE(?, worksheet_name), 
             auto_sync = COALESCE(?, auto_sync),
             show_agent_leads_menu = COALESCE(?, show_agent_leads_menu)
         WHERE id = 1`,
        [
          sheet_url,
          sheet_name,
          worksheet_name,
          auto_sync !== undefined ? (auto_sync ? 1 : 0) : null,
          show_agent_leads_menu !== undefined ? (show_agent_leads_menu ? 1 : 0) : null,
        ]
      );
      const config = queryOne('SELECT * FROM sheets_sync_config WHERE id = 1');
      res.json({ success: true, config });
    } catch (err) {
      res.status(500).json({ error: 'Failed to update Google Sheets configuration' });
    }
  });

  // Toggle or set Agent Leads menu visibility (Admin only)
  app.post('/api/integrations/google-sheets/toggle-menu', authenticateToken, (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      if (user?.role !== 'admin') {
        return res.status(403).json({ error: 'Only administrators can manage the Agent Leads menu' });
      }

      const { show } = req.body;
      const targetState = show !== undefined ? (show ? 1 : 0) : 1;

      runQuery(
        `UPDATE sheets_sync_config 
         SET show_agent_leads_menu = ? 
         WHERE id = 1`,
        [targetState]
      );

      const config = queryOne('SELECT * FROM sheets_sync_config WHERE id = 1');
      res.json({ success: true, show_agent_leads_menu: Boolean(targetState), config });
    } catch (err) {
      console.error('Error toggling Agent Leads menu:', err);
      res.status(500).json({ error: 'Failed to update Agent Leads menu visibility' });
    }
  });

  // Add a new row to Google Sheet Leads (sheet 1)
  app.post('/api/integrations/google-sheets/add-row', authenticateToken, (req: Request, res: Response) => {
    try {
      const newRow = addNewSheetRow(req.body);
      res.json({ success: true, row: newRow });
    } catch (err) {
      console.error('Error adding row to Google Sheets buffer:', err);
      res.status(500).json({ error: 'Failed to add row to Google Sheets' });
    }
  });

  // Batch import rows to Google Sheet Leads (sheet 1)
  app.post('/api/integrations/google-sheets/import-rows', authenticateToken, (req: Request, res: Response) => {
    try {
      const { rows } = req.body;
      if (!Array.isArray(rows)) {
        return res.status(400).json({ error: 'Rows must be an array' });
      }
      const created = [];
      for (const r of rows) {
        created.push(addNewSheetRow(r));
      }
      res.json({ success: true, count: created.length, rows: created });
    } catch (err) {
      console.error('Error importing rows to Google Sheets buffer:', err);
      res.status(500).json({ error: 'Failed to import rows' });
    }
  });

  // Delete a lead from the Agent Leads menu.
  // The Google Sheet is the source of truth, so this also removes the row from
  // the sheet itself (via the Apps Script bridge) and records a suppression so
  // the lead cannot come back if the sheet delete could not be performed.
  app.delete('/api/integrations/google-sheets/buffer/:id', authenticateToken, requireAdmin, async (req: Request, res: Response) => {
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isFinite(id)) {
        res.status(400).json({ error: 'Invalid row id' });
        return;
      }

      const row = queryOne<{ id: number; name: string; sheet_row_id: string }>(
        'SELECT id, name, sheet_row_id FROM sheets_buffer WHERE id = ?',
        [id]
      );
      if (!row) {
        res.status(404).json({ error: 'Row not found' });
        return;
      }

      // 1. Ask Google Sheets to drop the row (no-op unless the bridge is set).
      const sheetResult = await deleteRowFromGoogleSheet(row.name, row.sheet_row_id);

      // 2. Tombstone the lead so it never returns, even if the sheet still has
      //    the row (e.g. the bridge is not configured or Google was down).
      suppressLead({
        name: row.name,
        sheet_row_id: row.sheet_row_id || null,
        deletedBy: req.user!.name,
      });

      // 3. Drop it from the buffer/menu.
      deleteSheetRow(id);

      res.json({
        success: true,
        message: sheetResult.deleted
          ? 'Lead deleted from Agent Leads and from Google Sheets.'
          : 'Lead deleted from Agent Leads.',
        googleSheets: sheetResult,
      });
    } catch (err) {
      console.error('Error deleting sheet row:', err);
      res.status(500).json({ error: 'Failed to delete row' });
    }
  });

  // Clear all rows from Google Sheets buffer
  app.delete('/api/integrations/google-sheets/buffer', authenticateToken, requireAdmin, (req: Request, res: Response) => {
    try {
      runQuery('DELETE FROM sheets_buffer', []);
      runQuery("UPDATE sheets_sync_config SET total_synced = 0, last_synced_at = NULL WHERE id = 1", []);
      saveDb();
      res.json({ success: true, message: 'All buffer rows cleared' });
    } catch (err) {
      res.status(500).json({ error: 'Failed to clear buffer' });
    }
  });

  // Remove duplicate rows from buffer (keep latest per name)
  app.post('/api/integrations/google-sheets/dedup', authenticateToken, requireAdmin, (req: Request, res: Response) => {
    try {
      // Find duplicate names, keep only the one with the highest id
      runQuery(`
        DELETE FROM sheets_buffer
        WHERE id NOT IN (
          SELECT MAX(id) FROM sheets_buffer GROUP BY LOWER(TRIM(name))
        )
      `, []);
      saveDb();
      const remaining = queryOne<{ count: number }>('SELECT COUNT(*) as count FROM sheets_buffer');
      res.json({ success: true, remaining: remaining?.count || 0 });
    } catch (err) {
      res.status(500).json({ error: 'Failed to deduplicate buffer' });
    }
  });

  // Sync / promote rows from Google Sheets (Leads / sheet 1) into active CRM leads
  app.post('/api/integrations/google-sheets/sync', authenticateToken, async (req: Request, res: Response) => {
    try {
      const { row_ids } = req.body || {};
      const result = await syncGoogleSheetsToCRM(row_ids);
      res.json({
        success: true,
        ...result,
      });
    } catch (err) {
      console.error('Google Sheets sync error:', err);
      res.status(500).json({ error: 'Failed to synchronize from Google Sheets' });
    }
  });

  // Fetch new rows directly from the connected Google Sheet (auto-import, skip duplicates)
  app.post('/api/integrations/google-sheets/fetch-sheet', authenticateToken, async (req: Request, res: Response) => {
    try {
      // fetchFromGoogleSheet() already makes the sheet the source of truth:
      // it inserts new rows, updates edited ones and removes deleted ones.
      // No name-based de-dup runs here, because the sheet may legitimately
      // contain two different people who share a name — de-duping would drop a
      // real row and break the 1:1 mirror. Manual de-dup is still available at
      // POST /api/integrations/google-sheets/dedup.
      const result = await fetchFromGoogleSheet();
      res.json({ success: true, ...result });
    } catch (err: any) {
      console.error('Google Sheets fetch error:', err);
      res.status(500).json({ error: err.message || 'Failed to fetch from Google Sheet' });
    }
  });

  // ==========================================
  // GOOGLE SHEETS WEBHOOK (real-time push from Apps Script)
  // ==========================================
  const SHEET_WEBHOOK_SECRET = 'bins-crm-sheet-push-2026';

  app.post('/api/webhooks/google-sheet', (req: Request, res: Response) => {
    const { secret, rows } = req.body;
    console.log('[Webhook] Hit! secret:', secret, 'rows:', rows?.length);
    if (secret !== SHEET_WEBHOOK_SECRET) {
      res.status(403).json({ error: 'Invalid webhook secret' });
      return;
    }
    if (!Array.isArray(rows) || rows.length === 0) {
      res.status(400).json({ error: 'rows array is required' });
      return;
    }

    // Get existing sheet_row_ids to skip duplicates
    const existingRows = queryAll<{ sheet_row_id: string }>(
      'SELECT sheet_row_id FROM sheets_buffer'
    );
    const existingIds = new Set(existingRows.map((r) => r.sheet_row_id));

    let imported = 0;
    let skipped = 0;

    for (const row of rows) {
      const sheetRowId = String(row.sheet_row_id || row.id || '');
      if (!sheetRowId || existingIds.has(sheetRowId)) {
        skipped++;
        continue;
      }

      try {
        const estValue = row.estimated_value ? Number(row.estimated_value) : 35000;
        let region = ['West', 'East', 'North', 'South', 'Other'].includes(row.region || '') ? row.region : 'Other';

        runQuery(
          `INSERT INTO sheets_buffer (sheet_row_id, date, name, contact_source, main_features, mark_lead, email, phone, company, role_title, industry, region, estimated_value, message, synced, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, datetime('now'))`,
          [
            sheetRowId,
            row.date || new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
            (row.name || row.Name || 'New Lead').trim(),
            row.contact_source || row.contactSource || null,
            row.main_features || row.mainFeatures || null,
            row.mark_lead || row.markLead || 'Qualified',
            row.email || null,
            row.phone || null,
            row.company || (row.name || row.Name || '').trim() || null,
            row.role_title || 'Key Decision Maker',
            row.industry || 'General Commercial',
            region,
            estValue,
            row.main_features || row.message || `Imported from Google Sheet via webhook.`,
          ]
        );
        imported++;
        existingIds.add(sheetRowId);
      } catch (rowErr: any) {
        console.error('[Webhook] Row error:', rowErr.message);
        skipped++;
      }
    }

    if (imported > 0) {
      try {
        runQuery(`UPDATE sheets_sync_config SET last_synced_at = datetime('now'), total_synced = total_synced + ? WHERE id = 1`, [imported]);
      } catch (_) {}
      try {
        runQuery(`INSERT INTO sheets_sync_logs (rows_found, new_leads, status, message, created_at) VALUES (?, ?, 'success', ?, datetime('now'))`, [rows.length, imported, `Webhook push: ${imported} new row(s) imported.`]);
      } catch (_) {}
    }

    res.json({ success: true, imported, skipped });
  });

  // ==========================================
  // WEBSITE INTEGRATION & PUBLIC INQUIRY API
  // ==========================================
  app.post('/api/public/inquiry', async (req: Request, res: Response) => {
    try {
      const { name, email, phone, company, message, region, estimated_value } = req.body;

      if (!name || !name.trim()) {
        res.status(400).json({ error: 'Name is required' });
        return;
      }
      if (!email || !email.trim() || !email.includes('@')) {
        res.status(400).json({ error: 'Valid email is required' });
        return;
      }

      const validRegions = ['West', 'East', 'North', 'South', 'Other'];
      const matchedRegion = region && validRegions.includes(region) ? region : 'Other';
      const parsedValue = typeof estimated_value === 'number' ? estimated_value : (parseInt(estimated_value, 10) || 20000);
      const priority = parsedValue >= 40000 ? 'High' : (parsedValue >= 20000 ? 'Medium' : 'Low');

      const rules = queryAll<any>('SELECT * FROM assignment_rules WHERE is_active = 1 ORDER BY priority ASC');
      const leadPayload = {
        name: name.trim(),
        email: email.trim(),
        phone: phone ? phone.trim() : '(555) 000-0000',
        company: company ? company.trim() : null,
        message: message ? message.trim() : 'Website inquiry form submission.',
        region: matchedRegion,
        priority,
        estimated_value: parsedValue,
      };

      const assignedUserId = pickNextAssigneeEmployee();

      // Check or create company
      let companyId = null;
      if (leadPayload.company) {
        const comp = queryOne<any>('SELECT id FROM companies WHERE LOWER(name) = ?', [leadPayload.company.toLowerCase()]);
        if (comp) {
          companyId = comp.id;
        } else {
          const compInsert = runQuery('INSERT INTO companies (name) VALUES (?)', [leadPayload.company]);
          companyId = compInsert.lastInsertRowid;
        }
      }

      const insertRes = runQuery(
        `INSERT INTO leads (name, email, phone, company, message, region, source, status, assigned_to, priority, estimated_value, company_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'Website Form', 'New', ?, ?, ?, ?, datetime('now'), datetime('now'))`,
        [
          leadPayload.name,
          leadPayload.email,
          leadPayload.phone,
          leadPayload.company,
          leadPayload.message,
          leadPayload.region,
          assignedUserId,
          priority,
          parsedValue,
          companyId,
        ]
      );

      const leadId = insertRes.lastInsertRowid;

      // Activity log — attribute to the assigned rep, or the first admin so
      // the author FK holds (legacy hard-coded id 1 no longer exists).
      const inquiryAuthor = assignedUserId ?? systemAuthorId();
      if (inquiryAuthor !== null) {
        runQuery(
          `INSERT INTO activity_log (lead_id, author_id, note, created_at)
           VALUES (?, ?, ?, datetime('now'))`,
          [leadId, inquiryAuthor, `Inquiry received directly via Website Integration form.`]
        );
      }

      // In-app notifications: the assigned employee hears about it at once,
      // and every admin gets the "new client arrived" bell notification.
      // `adminUserIds()` queries the staff directory, so adding a second or
      // third administrator needs no code change here.
      const inquiryNotified = new Set<number>();
      const inquiryNotify = (userId: number | null | undefined, message: string) => {
        if (!userId || inquiryNotified.has(userId)) return;
        inquiryNotified.add(userId);
        notifyUsers([userId], {
          type: 'lead',
          message,
          leadId,
          dedupeKey: `lead-created:${leadId}:${userId}`,
        });
      };
      inquiryNotify(
        assignedUserId,
        `New lead assigned: ${leadPayload.name} from ${leadPayload.company || 'N/A'}`
      );
      for (const adminId of adminUserIds()) {
        inquiryNotify(adminId, `New lead: ${leadPayload.name} from ${leadPayload.company || 'N/A'}`);
      }
      await flushNotificationMirrors();

      // Trigger Email Workflows
      await triggerEmailWorkflows('lead_created', {
        id: leadId,
        name: leadPayload.name,
        email: leadPayload.email,
        company: leadPayload.company,
        region: leadPayload.region,
        assigned_to: assignedUserId,
      });

      // Notify the CEO / admin Outbox about this submission (non-blocking).
      const inquiryRepName = assignedUserId
        ? queryOne<{ name: string }>('SELECT name FROM users WHERE id = ?', [assignedUserId])?.name
        : null;
      sendAdminSubmissionNotification(
        {
          id: leadId,
          name: leadPayload.name,
          email: leadPayload.email,
          phone: leadPayload.phone,
          company: leadPayload.company,
          message: leadPayload.message,
          region: leadPayload.region,
          priority: leadPayload.priority,
          estimated_value: leadPayload.estimated_value,
          status: 'New',
          source: 'Website Form',
        },
        undefined,
        inquiryRepName
      );

      // Trigger CRM Automations (follow-up task & reminder)
      await runAutomationsForEvent('lead_created', {
        leadId,
        name: leadPayload.name,
        email: leadPayload.email,
        company: leadPayload.company,
        region: leadPayload.region,
        assignedTo: assignedUserId,
        estimatedValue: parsedValue,
        source: 'Website Form',
      });

      res.status(201).json({
        success: true,
        message: 'Inquiry received and lead created with automated follow-up scheduling.',
        leadId,
      });
    } catch (err) {
      console.error('Website inquiry error:', err);
      res.status(500).json({ error: 'Failed to process website inquiry' });
    }
  });

  app.get('/api/integrations/website-inquiries', authenticateToken, (req: Request, res: Response) => {
    try {
      const inquiries = queryAll(
        `SELECT l.*, u.name as assigned_to_name 
         FROM leads l 
         LEFT JOIN users u ON l.assigned_to = u.id 
         WHERE l.source = 'Website Form' AND l.deleted_at IS NULL
         ORDER BY l.created_at DESC LIMIT 30`
      );
      res.json({ inquiries });
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch website inquiries' });
    }
  });

  // ==========================================
  // REPORTS & ANALYTICS API
  // ==========================================
  app.get('/api/reports/analytics', authenticateToken, async (req: Request, res: Response) => {
    try {
      if (supabasePersistenceEnabled()) await syncSupabaseLeadAssignmentsToSqlite();
      const user = req.user!;

      // ---- Optional dynamic filters (all validated, all backward compatible) ----
      // Omitting every parameter reproduces the historical response exactly, so
      // existing consumers keep working unchanged.
      const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
      const from =
        typeof req.query.from === 'string' && DATE_RE.test(req.query.from) ? req.query.from : undefined;
      const to =
        typeof req.query.to === 'string' && DATE_RE.test(req.query.to) ? req.query.to : undefined;
      const rawEmployeeId = Number(req.query.employeeId);
      const employeeId =
        req.query.employeeId !== undefined &&
        Number.isSafeInteger(rawEmployeeId) &&
        rawEmployeeId > 0 &&
        getStaffMember(rawEmployeeId)
          ? rawEmployeeId
          : undefined;
      const rawClientId = Number(req.query.clientId);
      const clientId =
        req.query.clientId !== undefined && Number.isSafeInteger(rawClientId) && rawClientId > 0
          ? rawClientId
          : undefined;
      const LEAD_STATUSES = ['New', 'Contacted', 'Demo Scheduled', 'Negotiation', 'Closed Won', 'Closed Lost'];
      const status =
        typeof req.query.status === 'string' && LEAD_STATUSES.includes(req.query.status)
          ? req.query.status
          : undefined;
      const priority =
        typeof req.query.priority === 'string' && ['High', 'Medium', 'Low'].includes(req.query.priority)
          ? req.query.priority
          : undefined;
      const filters = { from, to, employeeId, clientId, status, priority };
      const hasFilters = Boolean(from || to || employeeId || clientId || status || priority);

      /** Extra WHERE conditions shared by every lead aggregate below. */
      const filterSql = (alias = 'l', omit: Array<'status'> = []) => {
        const parts: string[] = [];
        if (from) parts.push(`date(${alias}.created_at) >= date(?)`);
        if (to) parts.push(`date(${alias}.created_at) <= date(?)`);
        if (employeeId) {
          parts.push(`(${alias}.assigned_to = ? OR EXISTS (
            SELECT 1 FROM lead_co_assignments ca WHERE ca.lead_id = ${alias}.id AND ca.user_id = ?))`);
        }
        if (clientId) parts.push(`${alias}.id = ?`);
        if (status && !omit.includes('status')) parts.push(`${alias}.status = ?`);
        if (priority) parts.push(`${alias}.priority = ?`);
        return parts.length ? ` AND ${parts.join(' AND ')}` : '';
      };
      const filterParams = (omit: Array<'status'> = []) => {
        const params: any[] = [];
        if (from) params.push(from);
        if (to) params.push(to);
        if (employeeId) params.push(employeeId, employeeId);
        if (clientId) params.push(clientId);
        if (status && !omit.includes('status')) params.push(status);
        if (priority) params.push(priority);
        return params;
      };

      const leadScope = (alias = 'l') =>
        user.role === 'admin'
          ? `${alias}.deleted_at IS NULL${filterSql(alias)}`
          : `${alias}.deleted_at IS NULL AND (${alias}.assigned_to = ? OR EXISTS (
              SELECT 1 FROM lead_co_assignments ca
              WHERE ca.lead_id = ${alias}.id AND ca.user_id = ?
            ))${filterSql(alias)}`;
      const leadScopeParams = [
        ...(user.role === 'admin' ? [] : [user.id, user.id]),
        ...filterParams(),
      ];
      const totalLeads = queryOne<{ count: number }>(
        `SELECT COUNT(*) as count FROM leads l WHERE ${leadScope()}`,
        leadScopeParams
      )?.count || 0;
      const activeDeals = queryOne<{ count: number }>(
        `SELECT COUNT(*) as count FROM leads l WHERE ${leadScope()} AND l.status NOT IN ('Closed Won', 'Closed Lost')`,
        leadScopeParams
      )?.count || 0;
      const wonDeals = queryOne<{ count: number }>(
        `SELECT COUNT(*) as count FROM leads l WHERE ${leadScope()} AND l.status = 'Closed Won'`,
        leadScopeParams
      )?.count || 0;
      const lostDeals = queryOne<{ count: number }>(
        `SELECT COUNT(*) as count FROM leads l WHERE ${leadScope()} AND l.status = 'Closed Lost'`,
        leadScopeParams
      )?.count || 0;

      const totalPipelineVal = queryOne<{ total: number }>(
        `SELECT SUM(l.estimated_value) as total FROM leads l WHERE ${leadScope()}`,
        leadScopeParams
      )?.total || 0;
      const wonPipelineVal = queryOne<{ total: number }>(
        `SELECT SUM(l.estimated_value) as total FROM leads l WHERE ${leadScope()} AND l.status = 'Closed Won'`,
        leadScopeParams
      )?.total || 0;

      const totalClosed = wonDeals + lostDeals;
      const conversionRate = totalClosed > 0 ? Math.round((wonDeals / totalClosed) * 100) : (totalLeads > 0 ? Math.round((wonDeals / totalLeads) * 100) : 0);

      // Stages breakdown — honours every filter EXCEPT the status filter, so
      // the pipeline chart keeps its full distribution as visual context while
      // the KPI totals above narrow to the selected stage.
      const stages = ['New', 'Contacted', 'Demo Scheduled', 'Negotiation', 'Closed Won', 'Closed Lost'];
      const stageScope = (alias = 'l') =>
        user.role === 'admin'
          ? `${alias}.deleted_at IS NULL${filterSql(alias, ['status'])}`
          : `${alias}.deleted_at IS NULL AND (${alias}.assigned_to = ? OR EXISTS (
              SELECT 1 FROM lead_co_assignments ca
              WHERE ca.lead_id = ${alias}.id AND ca.user_id = ?
            ))${filterSql(alias, ['status'])}`;
      const stageScopeParams = [
        ...(user.role === 'admin' ? [] : [user.id, user.id]),
        ...filterParams(['status']),
      ];
      const stageRows = queryAll<{ status: string; count: number; val: number }>(
        `SELECT l.status, COUNT(*) as count, SUM(l.estimated_value) as val
         FROM leads l WHERE ${stageScope()} GROUP BY l.status`,
        stageScopeParams
      );
      const stageMap: Record<string, { count: number; value: number }> = {};
      stageRows.forEach((r) => {
        stageMap[r.status] = { count: Number(r.count) || 0, value: Number(r.val) || 0 };
      });

      const stageBreakdown = stages.map((s) => ({
        stage: s,
        count: stageMap[s]?.count || 0,
        value: stageMap[s]?.value || 0,
      }));

      // Source breakdown
      const sourceRows = queryAll<{ source: string; count: number; val: number }>(
        `SELECT l.source, COUNT(*) as count, SUM(l.estimated_value) as val
         FROM leads l WHERE ${leadScope()} GROUP BY l.source`,
        leadScopeParams
      );
      const sourceBreakdown = sourceRows.map((r) => ({
        source: r.source || 'Direct Inbound',
        count: Number(r.count) || 0,
        value: Number(r.val) || 0,
      }));

      // Task metrics — follow the employee filter when one is active.
      const taskWhere: string[] = [];
      const taskFilterParams: any[] = [];
      if (user.role !== 'admin') {
        taskWhere.push('assigned_to = ?');
        taskFilterParams.push(user.id);
      }
      if (employeeId) {
        taskWhere.push('assigned_to = ?');
        taskFilterParams.push(employeeId);
      }
      if (from) {
        taskWhere.push('date(created_at) >= date(?)');
        taskFilterParams.push(from);
      }
      if (to) {
        taskWhere.push('date(created_at) <= date(?)');
        taskFilterParams.push(to);
      }
      const taskScope = taskWhere.length ? ` WHERE ${taskWhere.join(' AND ')}` : '';
      const taskParams = taskFilterParams;
      const totalTasks = queryOne<{ count: number }>(
        `SELECT COUNT(*) as count FROM tasks${taskScope}`,
        taskParams
      )?.count || 0;
      const completedTasks = queryOne<{ count: number }>(
        `SELECT COUNT(*) as count FROM tasks${taskScope}${taskScope ? ' AND' : ' WHERE'} status = 'completed'`,
        taskParams
      )?.count || 0;
      const pendingTasks = queryOne<{ count: number }>(
        `SELECT COUNT(*) as count FROM tasks${taskScope}${taskScope ? ' AND' : ' WHERE'} status = 'pending'`,
        taskParams
      )?.count || 0;

      // Rep Performance (honours every active filter)
      const repRows = user.role === 'admin' ? queryAll<{ id: number; name: string; total_leads: number; won_leads: number; total_value: number }>(
        `SELECT u.id, u.name,
                COUNT(l.id) as total_leads,
                SUM(CASE WHEN l.status = 'Closed Won' THEN 1 ELSE 0 END) as won_leads,
                SUM(COALESCE(l.estimated_value, 0)) as total_value
         FROM users u
         LEFT JOIN leads l ON l.assigned_to = u.id AND l.deleted_at IS NULL
         WHERE u.role = 'employee'${filterSql('l')}
         GROUP BY u.id, u.name`,
        filterParams()
      ) : [];

      // Priority mix (honours every active filter)
      const priorityRows = queryAll<{ priority: string; count: number; val: number }>(
        `SELECT COALESCE(l.priority, 'Medium') as priority, COUNT(*) as count,
                SUM(l.estimated_value) as val
         FROM leads l WHERE ${leadScope()}
         GROUP BY COALESCE(l.priority, 'Medium')`,
        leadScopeParams
      );
      const priorityBreakdown = ['High', 'Medium', 'Low'].map((p) => {
        const row = priorityRows.find((r) => r.priority === p);
        return {
          priority: p,
          count: Number(row?.count || 0),
          value: Number(row?.val || 0),
        };
      });

      // Client acquisition trend across the selected date window
      // (defaults to the last 6 months when no range is chosen).
      const parseDateOnly = (value: string) => {
        const [y, m, d] = value.split('-').map(Number);
        return new Date(y, (m || 1) - 1, d || 1);
      };
      const trendNow = new Date();
      const startMonth = from
        ? (() => {
            const d = parseDateOnly(from);
            return new Date(d.getFullYear(), d.getMonth(), 1);
          })()
        : new Date(trendNow.getFullYear(), trendNow.getMonth() - 5, 1);
      const endMonth = to
        ? (() => {
            const d = parseDateOnly(to);
            return new Date(d.getFullYear(), d.getMonth(), 1);
          })()
        : new Date(trendNow.getFullYear(), trendNow.getMonth(), 1);
      const trendKeys: Array<{ month: string; label: string }> = [];
      let cursor = new Date(startMonth);
      while (cursor <= endMonth && trendKeys.length < 24) {
        trendKeys.push({
          month: `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}`,
          label: cursor.toLocaleString('en-US', { month: 'short' }),
        });
        cursor = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1);
      }
      const trendCounts = queryAll<{ month: string; cnt: number }>(
        `SELECT strftime('%Y-%m', l.created_at) as month, COUNT(*) as cnt
         FROM leads l WHERE ${leadScope()}
         GROUP BY month`,
        leadScopeParams
      );
      const clientTrend = trendKeys.map((key) => ({
        ...key,
        count: Number(trendCounts.find((r) => r.month === key.month)?.cnt || 0),
      }));

      // Clients created inside the active window; with no date filter this
      // reports the last 30 days so "new clients" always means something.
      const newClients = (from || to)
        ? totalLeads
        : Number(
            queryOne(
              `SELECT COUNT(*) as cnt FROM leads l
               WHERE ${leadScope()} AND l.created_at >= datetime('now', '-30 days')`,
              leadScopeParams
            )?.cnt || 0
          );

      // Complaint report: same live complaint tables the complaint system
      // writes to, narrowed by date / employee / client / priority filters.
      const complaints = await getComplaintTotals({
        from,
        to,
        employeeId,
        leadId: clientId,
        priority,
      });

      res.json({
        totalLeads,
        activeDeals,
        wonDeals,
        lostDeals,
        totalPipelineValue: totalPipelineVal,
        wonPipelineValue: wonPipelineVal,
        conversionRate,
        stageBreakdown,
        sourceBreakdown,
        tasks: {
          total: totalTasks,
          completed: completedTasks,
          pending: pendingTasks,
        },
        repPerformance: repRows,
        // --- Filterable reports additions ---
        filters: { ...filters, applied: hasFilters },
        newClients,
        priorityBreakdown,
        clientTrend,
        complaints,
      });
    } catch (err) {
      console.error('Error compiling reports:', err);
      res.status(500).json({ error: 'Failed to compile reports' });
    }
  });

  // ==========================================
  // DATA MANAGEMENT & CLEANUP
  // ==========================================
  app.post('/api/settings/clear-all-data', authenticateToken, async (req: Request, res: Response) => {
    try {
      const result = clearAllBusinessData();
      res.json(result);
    } catch (err: any) {
      console.error('Failed to clear CRM data:', err);
      res.status(500).json({ error: err.message || 'Failed to clear CRM data' });
    }
  });

  app.post('/api/admin/clear-all-data', authenticateToken, async (req: Request, res: Response) => {
    try {
      const result = clearAllBusinessData();
      res.json(result);
    } catch (err: any) {
      console.error('Failed to clear CRM data:', err);
      res.status(500).json({ error: err.message || 'Failed to clear CRM data' });
    }
  });

  // ==========================================
  // CLIENT FORM CONFIGURATION (fields + website checklist)
  // ==========================================

  // Public config consumed by the client intake form (no auth required)
  app.get('/api/client-form/config', async (req: Request, res: Response) => {
    await withClientFormConfigLock(async () => {
      if (supabasePersistenceEnabled()) {
        try {
          syncSupabaseClientFormFieldsToSqlite(await listSupabaseClientFormFields());
          syncSupabaseWebsiteChecklistToSqlite(await listSupabaseWebsiteChecklist());
        } catch (error) {
          console.error('Failed to load client form configuration from Supabase:', error);
          res.status(503).json({ error: 'Unable to load the current client form configuration.' });
          return;
        }
      }
      const fields = queryAll(
        `SELECT * FROM client_form_fields WHERE enabled = 1 ORDER BY sort_order ASC, id ASC`
      );
      const checklist = queryAll(
        `SELECT * FROM website_checklist WHERE enabled = 1 ORDER BY sort_order ASC, id ASC`
      );
      res.json({ fields, checklist });
    });
  });

  // --- Admin: form fields CRUD ---
  app.get('/api/admin/client-form/fields', authenticateToken, requireAdmin, async (req: Request, res: Response) => {
    await withClientFormConfigLock(async () => {
      if (supabasePersistenceEnabled()) {
        try {
          syncSupabaseClientFormFieldsToSqlite(await listSupabaseClientFormFields());
        } catch (error) {
          console.error('Failed to load client form fields from Supabase:', error);
          res.status(503).json({ error: 'Unable to load the current client form fields.' });
          return;
        }
      }
      const fields = queryAll(`SELECT * FROM client_form_fields ORDER BY sort_order ASC, id ASC`);
      res.json({ fields });
    });
  });

  app.post('/api/admin/client-form/fields', authenticateToken, requireAdmin, async (req: Request, res: Response) => {
    const { label, type, required, placeholder, options, enabled } = req.body || {};
    const cleanLabel = typeof label === 'string' || typeof label === 'number' ? String(label).trim() : '';
    if (!cleanLabel) {
      res.status(400).json({ error: 'Field label is required' });
      return;
    }
    const fieldType = String(type || 'text');
    if (!['text', 'select', 'textarea', 'email', 'tel', 'number'].includes(fieldType)) {
      res.status(400).json({ error: 'Unsupported form field type' });
      return;
    }
    const cleanPlaceholder =
      placeholder != null && String(placeholder).trim() !== '' ? String(placeholder).trim() : null;
    const cleanOptions =
      fieldType === 'select' && options != null && String(options).trim() !== ''
        ? String(options)
            .split(',')
            .map((o) => o.trim())
            .filter(Boolean)
            .join(',')
        : null;
    if (fieldType === 'select' && !cleanOptions) {
      res.status(400).json({ error: 'Select fields need at least one option (comma separated)' });
      return;
    }
    const requiredBool = Boolean(required);
    const enabledBool = enabled !== undefined ? Boolean(enabled) : true;

    await withClientFormConfigLock(async () => {
      if (supabasePersistenceEnabled()) {
        try {
          const { localId, fields: remoteFields } = await createSupabaseClientFormField({
            label: cleanLabel,
            type: fieldType,
            required: requiredBool,
            placeholder: cleanPlaceholder,
            options: cleanOptions,
            enabled: enabledBool,
          });
          syncSupabaseClientFormFieldsToSqlite(remoteFields);
          const fields = queryAll(`SELECT * FROM client_form_fields ORDER BY sort_order ASC, id ASC`);
          const created = queryOne('SELECT * FROM client_form_fields WHERE id = ?', [localId]);
          res.status(201).json({ success: true, field: created, fields });
        } catch (error) {
          console.error('Failed to save client form field in Supabase:', error);
          res.status(503).json({ error: 'Unable to save the client form field to the database.' });
        }
        return;
      }

      const createdId = withDbTransaction(() => {
        const max = queryOne<{ max_order: number }>(
          'SELECT MAX(sort_order) as max_order FROM client_form_fields'
        );
        const insertRes = runQuery(
          `INSERT INTO client_form_fields (label, type, required, placeholder, options, enabled, sort_order)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            cleanLabel,
            fieldType,
            requiredBool ? 1 : 0,
            cleanPlaceholder,
            cleanOptions,
            enabledBool ? 1 : 0,
            Number(max?.max_order || 0) + 1,
          ]
        );
        return insertRes.lastInsertRowid;
      });
      const fields = queryAll(`SELECT * FROM client_form_fields ORDER BY sort_order ASC, id ASC`);
      const created = queryOne('SELECT * FROM client_form_fields WHERE id = ?', [createdId]);
      res.status(201).json({ success: true, field: created, fields });
    });
  });

  app.patch('/api/admin/client-form/fields/:id', authenticateToken, requireAdmin, async (req: Request, res: Response) => {
    const fieldId = Number(req.params.id);
    if (!Number.isInteger(fieldId) || fieldId <= 0) {
      res.status(400).json({ error: 'Invalid field id' });
      return;
    }
    const { label, type, required, placeholder, options, enabled } = req.body || {};
    if (label !== undefined && !String(label).trim()) {
      res.status(400).json({ error: 'Field label cannot be empty' });
      return;
    }
    if (type !== undefined && !['text', 'select', 'textarea', 'email', 'tel', 'number'].includes(String(type))) {
      res.status(400).json({ error: 'Unsupported form field type' });
      return;
    }

    await withClientFormConfigLock(async () => {
      if (supabasePersistenceEnabled()) {
        try {
          syncSupabaseClientFormFieldsToSqlite(await listSupabaseClientFormFields());
        } catch (error) {
          console.error('Failed to refresh client form fields from Supabase:', error);
          res.status(503).json({ error: 'Unable to load the current client form fields.' });
          return;
        }
      }
      const existing = queryOne<{
        id: number;
        label: string;
        type: string;
        required: number;
        placeholder: string | null;
        options: string | null;
        enabled: number;
      }>('SELECT * FROM client_form_fields WHERE id = ?', [fieldId]);
      if (!existing) {
        const fields = queryAll(`SELECT * FROM client_form_fields ORDER BY sort_order ASC, id ASC`);
        res.status(404).json({ error: 'Field not found', fields });
        return;
      }

      const nextType = type !== undefined ? String(type) : existing.type;
      const nextPlaceholder =
        placeholder !== undefined
          ? (placeholder !== null && String(placeholder).trim() !== '' ? String(placeholder).trim() : null)
          : undefined;
      let nextOptions: string | null | undefined = undefined;
      if (nextType !== 'select') {
        if (type !== undefined || options !== undefined) {
          nextOptions = null;
        }
      } else {
        const rawOptions = options !== undefined ? options : existing.options;
        const normalizedOptions =
          rawOptions != null && String(rawOptions).trim() !== ''
            ? String(rawOptions)
                .split(',')
                .map((o) => o.trim())
                .filter(Boolean)
                .join(',')
            : '';
        if (!normalizedOptions) {
          res.status(400).json({ error: 'Select fields need at least one option (comma separated)' });
          return;
        }
        if (options !== undefined || type !== undefined) {
          nextOptions = normalizedOptions;
        }
      }

      if (supabasePersistenceEnabled()) {
        try {
          const remoteFields = await updateSupabaseClientFormField(fieldId, {
            label: label !== undefined ? String(label).trim() : undefined,
            type: type !== undefined ? nextType : undefined,
            required: required !== undefined ? Boolean(required) : undefined,
            placeholder: nextPlaceholder,
            options: nextOptions,
            enabled: enabled !== undefined ? Boolean(enabled) : undefined,
          });
          syncSupabaseClientFormFieldsToSqlite(remoteFields);
          const fields = queryAll(`SELECT * FROM client_form_fields ORDER BY sort_order ASC, id ASC`);
          const updated = queryOne('SELECT * FROM client_form_fields WHERE id = ?', [fieldId]);
          res.json({ success: true, field: updated, fields });
        } catch (error) {
          if (error instanceof SupabaseNotFoundError) {
            try {
              syncSupabaseClientFormFieldsToSqlite(await listSupabaseClientFormFields());
            } catch {
              // Ignore secondary refresh error
            }
            const fields = queryAll(`SELECT * FROM client_form_fields ORDER BY sort_order ASC, id ASC`);
            res.status(404).json({ error: 'Field not found', fields });
            return;
          }
          console.error('Failed to update client form field in Supabase:', error);
          res.status(503).json({ error: 'Unable to update the client form field in the database.' });
        }
        return;
      }

      withDbTransaction(() => {
        runQuery(
          `UPDATE client_form_fields
           SET label = ?,
               type = ?,
               required = ?,
               placeholder = ?,
               options = ?,
               enabled = ?
           WHERE id = ?`,
          [
            label !== undefined ? String(label).trim() : existing.label,
            nextType,
            required !== undefined ? (required ? 1 : 0) : existing.required,
            nextPlaceholder !== undefined ? nextPlaceholder : existing.placeholder,
            nextOptions !== undefined ? nextOptions : existing.options,
            enabled !== undefined ? (enabled ? 1 : 0) : existing.enabled,
            fieldId,
          ]
        );
      });

      const fields = queryAll(`SELECT * FROM client_form_fields ORDER BY sort_order ASC, id ASC`);
      const updated = queryOne('SELECT * FROM client_form_fields WHERE id = ?', [fieldId]);
      res.json({ success: true, field: updated, fields });
    });
  });

  app.delete('/api/admin/client-form/fields/:id', authenticateToken, requireAdmin, async (req: Request, res: Response) => {
    const fieldId = Number(req.params.id);
    if (!Number.isInteger(fieldId) || fieldId <= 0) {
      res.status(400).json({ error: 'Invalid field id' });
      return;
    }

    await withClientFormConfigLock(async () => {
      if (supabasePersistenceEnabled()) {
        try {
          syncSupabaseClientFormFieldsToSqlite(await listSupabaseClientFormFields());
        } catch (error) {
          console.error('Failed to refresh client form fields before deletion:', error);
          res.status(503).json({ error: 'Unable to load the current client form fields.' });
          return;
        }
        const existing = queryOne('SELECT id FROM client_form_fields WHERE id = ?', [fieldId]);
        if (!existing) {
          const fields = queryAll(`SELECT * FROM client_form_fields ORDER BY sort_order ASC, id ASC`);
          res.status(404).json({ error: 'Field not found', fields });
          return;
        }
        try {
          const remaining = await deleteSupabaseClientFormField(fieldId);
          syncSupabaseClientFormFieldsToSqlite(remaining);
          const fields = queryAll(`SELECT * FROM client_form_fields ORDER BY sort_order ASC, id ASC`);
          res.json({ success: true, message: 'Field deleted', fields });
        } catch (error) {
          if (error instanceof SupabaseNotFoundError) {
            try {
              syncSupabaseClientFormFieldsToSqlite(await listSupabaseClientFormFields());
            } catch {
              // Ignore secondary refresh error
            }
            const fields = queryAll(`SELECT * FROM client_form_fields ORDER BY sort_order ASC, id ASC`);
            res.status(404).json({ error: 'Field not found', fields });
            return;
          }
          console.error('Failed to delete client form field from Supabase:', error);
          res.status(503).json({ error: 'Unable to delete the client form field from the database.' });
        }
        return;
      }

      const deleted = withDbTransaction(() => {
        const { changes } = runQuery('DELETE FROM client_form_fields WHERE id = ?', [fieldId]);
        if (changes === 0) return false;
        const remaining = queryAll<{ id: number }>(
          'SELECT id FROM client_form_fields ORDER BY sort_order ASC, id ASC'
        );
        remaining.forEach((row, index) => {
          runQuery('UPDATE client_form_fields SET sort_order = ? WHERE id = ?', [index + 1, row.id]);
        });
        return true;
      });
      if (!deleted) {
        const fields = queryAll(`SELECT * FROM client_form_fields ORDER BY sort_order ASC, id ASC`);
        res.status(404).json({ error: 'Field not found', fields });
        return;
      }
      const fields = queryAll(`SELECT * FROM client_form_fields ORDER BY sort_order ASC, id ASC`);
      res.json({ success: true, message: 'Field deleted', fields });
    });
  });

  app.put('/api/admin/client-form/fields/reorder', authenticateToken, requireAdmin, async (req: Request, res: Response) => {
    const { ids } = req.body || {};
    if (!Array.isArray(ids)) {
      res.status(400).json({ error: 'ids array is required' });
      return;
    }
    const normalizedIds = ids.map(Number);
    if (
      normalizedIds.some((id) => !Number.isInteger(id) || id <= 0) ||
      new Set(normalizedIds).size !== normalizedIds.length
    ) {
      res.status(400).json({ error: 'ids must be unique positive integers' });
      return;
    }

    await withClientFormConfigLock(async () => {
      if (supabasePersistenceEnabled()) {
        try {
          const remoteFields = await reorderSupabaseClientFormFields(normalizedIds);
          syncSupabaseClientFormFieldsToSqlite(remoteFields);
          const fields = queryAll(`SELECT * FROM client_form_fields ORDER BY sort_order ASC, id ASC`);
          res.json({ success: true, fields });
        } catch (error) {
          if (error instanceof SupabaseConflictError) {
            try {
              syncSupabaseClientFormFieldsToSqlite(await listSupabaseClientFormFields());
            } catch {
              // Ignore secondary refresh error
            }
            const fields = queryAll(`SELECT * FROM client_form_fields ORDER BY sort_order ASC, id ASC`);
            res.status(409).json({ error: error.message, fields });
            return;
          }
          console.error('Failed to reorder client form fields in Supabase:', error);
          res.status(503).json({ error: 'Unable to reorder the client form fields in the database.' });
        }
        return;
      }

      const existingIds = new Set(
        queryAll<{ id: number }>('SELECT id FROM client_form_fields').map((r) => r.id)
      );
      if (
        normalizedIds.length !== existingIds.size ||
        normalizedIds.some((id) => !existingIds.has(id))
      ) {
        const fields = queryAll(`SELECT * FROM client_form_fields ORDER BY sort_order ASC, id ASC`);
        res.status(409).json({ error: 'Form fields changed; list refreshed.', fields });
        return;
      }
      withDbTransaction(() => {
        normalizedIds.forEach((id, index) => {
          runQuery('UPDATE client_form_fields SET sort_order = ? WHERE id = ?', [index + 1, id]);
        });
      });
      const fields = queryAll(`SELECT * FROM client_form_fields ORDER BY sort_order ASC, id ASC`);
      res.json({ success: true, fields });
    });
  });

  // --- Admin: website type checklist CRUD ---
  app.get('/api/admin/client-form/checklist', authenticateToken, requireAdmin, async (req: Request, res: Response) => {
    await withClientFormConfigLock(async () => {
      if (supabasePersistenceEnabled()) {
        try {
          syncSupabaseWebsiteChecklistToSqlite(await listSupabaseWebsiteChecklist());
          await refreshWebsiteTypeAssignmentsFromSupabase();
        } catch (error) {
          console.error('Failed to refresh checklist and routing from Supabase:', error);
          res.status(503).json({ error: 'Unable to load the current website checklist and routing.' });
          return;
        }
      }
      ensureAdminWebsiteTypeAssignments();
      const checklist = queryAll(`SELECT * FROM website_checklist ORDER BY sort_order ASC, id ASC`);
      // Which active staff (admins + employees) each website type routes to.
      // Returned alongside the list so the admin can assign types while creating
      // them — one round-trip instead of two pages.
      const rows = queryAll<{ checklist_id: number; user_id: number }>(
        `SELECT wa.checklist_id, wa.user_id
         FROM website_type_assignments wa
         JOIN users u ON u.id = wa.user_id
         WHERE u.role IN ('admin','employee')`
      );
      const assignedByType: Record<number, number[]> = {};
      for (const row of rows) {
        (assignedByType[row.checklist_id] ||= []).push(row.user_id);
      }
      const activeEmployees = queryAll<{ id: number; name: string; email: string; role: string }>(
        `SELECT id, name, email, role FROM users WHERE role IN ('admin','employee') ORDER BY role ASC, name ASC`
      );
      const admins = activeEmployees.filter((e) => e.role === 'admin').map((e) => e.id);
      res.json({ checklist, assignedByType, activeEmployees, admins });
    });
  });

  app.post('/api/admin/client-form/checklist', authenticateToken, requireAdmin, async (req: Request, res: Response) => {
    const { label, enabled } = req.body || {};
    if (!label || !String(label).trim()) {
      res.status(400).json({ error: 'Checklist label is required' });
      return;
    }

    await withClientFormConfigLock(async () => {
      if (supabasePersistenceEnabled()) {
        try {
          syncSupabaseWebsiteChecklistToSqlite(await listSupabaseWebsiteChecklist());
        } catch (error) {
          console.error('Failed to refresh website checklist before creation:', error);
          res.status(503).json({ error: 'Unable to load the current website checklist.' });
          return;
        }
      }
      const normalizedLabel = String(label).trim();
      const enabledValue = enabled !== undefined ? Boolean(enabled) : true;
      let itemId: number;
      if (supabasePersistenceEnabled()) {
        try {
          itemId = await createSupabaseWebsiteChecklist({
            label: normalizedLabel,
            enabled: enabledValue,
          });
          syncSupabaseWebsiteChecklistToSqlite(await listSupabaseWebsiteChecklist());
        } catch (error) {
          console.error('Failed to create website type in Supabase:', error);
          res.status(503).json({ error: 'Unable to save the website type to the database.' });
          return;
        }
      } else {
        itemId = withDbTransaction(() => {
          const max = queryOne<{ max_order: number }>(
            'SELECT MAX(sort_order) as max_order FROM website_checklist'
          );
          const sortOrder = Number(max?.max_order || 0) + 1;
          return runQuery(
            `INSERT INTO website_checklist (label, enabled, sort_order) VALUES (?, ?, ?)`,
            [normalizedLabel, enabledValue ? 1 : 0, sortOrder]
          ).lastInsertRowid;
        });
      }

      const requested: unknown = (req.body || {}).employee_ids;
      const employeeIds = Array.isArray(requested)
        ? requested.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0)
        : [];
      withDbTransaction(() => {
        if (employeeIds.length > 0) {
          const validEmployeeIds = new Set(
            queryAll<{ id: number }>(`SELECT id FROM users WHERE role = 'employee'`).map((r) => r.id)
          );
          for (const userId of employeeIds) {
            if (!validEmployeeIds.has(userId)) continue;
            runQuery(
              `INSERT OR IGNORE INTO website_type_assignments (checklist_id, user_id) VALUES (?, ?)`,
              [itemId, userId]
            );
          }
        }
        ensureAdminWebsiteTypeAssignments();
      });

      const assignedEmployeeIds = queryAll<{ user_id: number }>(
        'SELECT user_id FROM website_type_assignments WHERE checklist_id = ?',
        [itemId]
      ).map((r) => r.user_id);
      if (supabasePersistenceEnabled()) {
        try {
          await syncWebsiteTypeAssignmentsToSupabase([
            { checklist_id: itemId, user_ids: assignedEmployeeIds },
          ]);
        } catch (error) {
          console.error('Failed to save website type routing in Supabase:', error);
          res.status(503).json({ error: 'Website type was created, but its routing could not be saved.' });
          return;
        }
      }
      const created = queryOne('SELECT * FROM website_checklist WHERE id = ?', [itemId]);
      const checklist = queryAll(`SELECT * FROM website_checklist ORDER BY sort_order ASC, id ASC`);
      res.status(201).json({ success: true, item: created, checklist, employee_ids: assignedEmployeeIds });
    });
  });

  app.patch('/api/admin/client-form/checklist/:id', authenticateToken, requireAdmin, async (req: Request, res: Response) => {
    const itemId = Number(req.params.id);
    if (!Number.isInteger(itemId) || itemId <= 0) {
      res.status(400).json({ error: 'Invalid checklist item id' });
      return;
    }
    const { label, enabled } = req.body || {};
    if (label !== undefined && !String(label).trim()) {
      res.status(400).json({ error: 'Checklist label cannot be empty' });
      return;
    }

    await withClientFormConfigLock(async () => {
      if (supabasePersistenceEnabled()) {
        try {
          syncSupabaseWebsiteChecklistToSqlite(await listSupabaseWebsiteChecklist());
        } catch (error) {
          console.error('Failed to refresh website checklist before update:', error);
          res.status(503).json({ error: 'Unable to load the current website checklist.' });
          return;
        }
      }
      const existing = queryOne('SELECT * FROM website_checklist WHERE id = ?', [itemId]);
      if (!existing) {
        const checklist = queryAll(`SELECT * FROM website_checklist ORDER BY sort_order ASC, id ASC`);
        res.status(404).json({ error: 'Checklist item not found', checklist });
        return;
      }

      const updatedLabel = label !== undefined ? String(label).trim() : undefined;
      const updatedEnabled = enabled !== undefined ? Boolean(enabled) : undefined;
      if (supabasePersistenceEnabled()) {
        try {
          await updateSupabaseWebsiteChecklist({
            id: itemId,
            label: updatedLabel,
            enabled: updatedEnabled,
          });
          syncSupabaseWebsiteChecklistToSqlite(await listSupabaseWebsiteChecklist());
        } catch (error) {
          if (error instanceof SupabaseNotFoundError) {
            try {
              syncSupabaseWebsiteChecklistToSqlite(await listSupabaseWebsiteChecklist());
            } catch {
              // Ignore secondary refresh error
            }
            const checklist = queryAll(`SELECT * FROM website_checklist ORDER BY sort_order ASC, id ASC`);
            res.status(404).json({ error: 'Checklist item not found', checklist });
            return;
          }
          console.error('Failed to update website type in Supabase:', error);
          res.status(503).json({ error: 'Unable to update the website type in the database.' });
          return;
        }
      } else {
        withDbTransaction(() => {
          runQuery(
            `UPDATE website_checklist
             SET label = COALESCE(?, label),
                 enabled = COALESCE(?, enabled)
             WHERE id = ?`,
            [
              updatedLabel ?? null,
              updatedEnabled !== undefined ? (updatedEnabled ? 1 : 0) : null,
              itemId,
            ]
          );
        });
      }

      const updated = queryOne('SELECT * FROM website_checklist WHERE id = ?', [itemId]);
      const checklist = queryAll(`SELECT * FROM website_checklist ORDER BY sort_order ASC, id ASC`);
      res.json({ success: true, item: updated, checklist });
    });
  });

  app.delete('/api/admin/client-form/checklist/:id', authenticateToken, requireAdmin, async (req: Request, res: Response) => {
    const itemId = Number(req.params.id);
    if (!Number.isInteger(itemId) || itemId <= 0) {
      res.status(400).json({ error: 'Invalid checklist item id' });
      return;
    }

    await withClientFormConfigLock(async () => {
      if (supabasePersistenceEnabled()) {
        try {
          syncSupabaseWebsiteChecklistToSqlite(await listSupabaseWebsiteChecklist());
        } catch (error) {
          console.error('Failed to refresh website checklist before deletion:', error);
          res.status(503).json({ error: 'Unable to load the current website checklist.' });
          return;
        }
        const existing = queryOne('SELECT id FROM website_checklist WHERE id = ?', [itemId]);
        if (!existing) {
          const checklist = queryAll(`SELECT * FROM website_checklist ORDER BY sort_order ASC, id ASC`);
          res.status(404).json({ error: 'Checklist item not found', checklist });
          return;
        }
        try {
          const remaining = await deleteSupabaseWebsiteChecklist(itemId);
          syncSupabaseWebsiteChecklistToSqlite(remaining);
          const checklist = queryAll(`SELECT * FROM website_checklist ORDER BY sort_order ASC, id ASC`);
          res.json({ success: true, message: 'Checklist item deleted', checklist });
        } catch (error) {
          if (error instanceof SupabaseNotFoundError) {
            try {
              syncSupabaseWebsiteChecklistToSqlite(await listSupabaseWebsiteChecklist());
            } catch {
              // Ignore secondary refresh error
            }
            const checklist = queryAll(`SELECT * FROM website_checklist ORDER BY sort_order ASC, id ASC`);
            res.status(404).json({ error: 'Checklist item not found', checklist });
            return;
          }
          console.error('Failed to delete website type from Supabase:', error);
          res.status(503).json({ error: 'Unable to delete the website type from the database.' });
        }
        return;
      }

      const deleted = withDbTransaction(() => {
        const { changes } = runQuery('DELETE FROM website_checklist WHERE id = ?', [itemId]);
        if (changes === 0) return false;
        runQuery('DELETE FROM website_type_assignments WHERE checklist_id = ?', [itemId]);
        runQuery('DELETE FROM lead_requirements WHERE checklist_id = ?', [itemId]);
        const remaining = queryAll<{ id: number }>(
          'SELECT id FROM website_checklist ORDER BY sort_order ASC, id ASC'
        );
        remaining.forEach((row, index) => {
          runQuery('UPDATE website_checklist SET sort_order = ? WHERE id = ?', [index + 1, row.id]);
        });
        return true;
      });
      if (!deleted) {
        const checklist = queryAll(`SELECT * FROM website_checklist ORDER BY sort_order ASC, id ASC`);
        res.status(404).json({ error: 'Checklist item not found', checklist });
        return;
      }
      const checklist = queryAll(`SELECT * FROM website_checklist ORDER BY sort_order ASC, id ASC`);
      res.json({ success: true, message: 'Checklist item deleted', checklist });
    });
  });

  app.put('/api/admin/client-form/checklist/reorder', authenticateToken, requireAdmin, async (req: Request, res: Response) => {
    const { ids } = req.body || {};
    if (!Array.isArray(ids)) {
      res.status(400).json({ error: 'ids array is required' });
      return;
    }
    const normalizedIds = ids.map(Number);
    if (
      normalizedIds.some((id) => !Number.isInteger(id) || id <= 0) ||
      new Set(normalizedIds).size !== normalizedIds.length
    ) {
      res.status(400).json({ error: 'ids must be unique positive integers' });
      return;
    }

    await withClientFormConfigLock(async () => {
      if (supabasePersistenceEnabled()) {
        try {
          await reorderSupabaseWebsiteChecklist(normalizedIds);
          syncSupabaseWebsiteChecklistToSqlite(await listSupabaseWebsiteChecklist());
          const checklist = queryAll(`SELECT * FROM website_checklist ORDER BY sort_order ASC, id ASC`);
          res.json({ success: true, checklist });
        } catch (error) {
          if (error instanceof SupabaseConflictError) {
            try {
              syncSupabaseWebsiteChecklistToSqlite(await listSupabaseWebsiteChecklist());
            } catch {
              // Ignore secondary refresh error
            }
            const checklist = queryAll(`SELECT * FROM website_checklist ORDER BY sort_order ASC, id ASC`);
            res.status(409).json({ error: error.message, checklist });
            return;
          }
          console.error('Failed to reorder website types in Supabase:', error);
          res.status(503).json({ error: 'Unable to reorder website types in the database.' });
        }
        return;
      }

      const existingIds = new Set(
        queryAll<{ id: number }>('SELECT id FROM website_checklist').map((r) => r.id)
      );
      if (
        normalizedIds.length !== existingIds.size ||
        normalizedIds.some((id) => !existingIds.has(id))
      ) {
        const checklist = queryAll(`SELECT * FROM website_checklist ORDER BY sort_order ASC, id ASC`);
        res.status(409).json({ error: 'Checklist items changed; list refreshed.', checklist });
        return;
      }
      withDbTransaction(() => {
        normalizedIds.forEach((id, index) => {
          runQuery('UPDATE website_checklist SET sort_order = ? WHERE id = ?', [index + 1, id]);
        });
      });
      const checklist = queryAll(`SELECT * FROM website_checklist ORDER BY sort_order ASC, id ASC`);
      res.json({ success: true, checklist });
    });
  });

  // ==========================================
  // WEBSITE TYPE → EMPLOYEE ROUTING (Admin Only)
  // ==========================================
  // The admin decides which employee builds which kind of website. The type
  // list is read live from `website_checklist`, so a website type added on the
  // Client Form Settings page instantly appears here ready to be routed, and
  // a removed one drops out along with its rules.
  function ensureAdminWebsiteTypeAssignments(): void {
    const admin = queryOne<{ id: number }>(
      "SELECT id FROM users WHERE role = 'admin' ORDER BY id ASC LIMIT 1"
    );
    if (!admin) return;

    const types = queryAll<{ id: number }>('SELECT id FROM website_checklist');
    for (const type of types) {
      const hasAdmin = queryOne(
        `SELECT 1 FROM website_type_assignments a
         JOIN users u ON u.id = a.user_id
         WHERE a.checklist_id = ? AND u.role = 'admin'
         LIMIT 1`,
        [type.id]
      );
      if (!hasAdmin) {
        runQuery(
          'INSERT OR IGNORE INTO website_type_assignments (checklist_id, user_id) VALUES (?, ?)',
          [type.id, admin.id]
        );
      }
    }
  }

  function buildWebsiteTypeAssignments() {
    ensureAdminWebsiteTypeAssignments();
    const types = queryAll<{ id: number; label: string; enabled: number; sort_order: number }>(
      'SELECT id, label, enabled, sort_order FROM website_checklist ORDER BY sort_order ASC, id ASC'
    );
    const rows = queryAll<{ checklist_id: number; user_id: number }>(
      'SELECT checklist_id, user_id FROM website_type_assignments'
    );
    const byType = new Map<number, number[]>();
    for (const row of rows) {
      const list = byType.get(row.checklist_id) || [];
      list.push(row.user_id);
      byType.set(row.checklist_id, list);
    }

    const employees = queryAll<{ id: number; name: string; email: string; role: string }>(
      `SELECT id, name, email, role FROM users WHERE role IN ('admin','employee') ORDER BY role ASC, name ASC`
    );

    // Admin ids: routing rules must always keep at least one admin available
    // to receive projects, so the frontend can lock them in.
    const admins = employees.filter((e) => e.role === 'admin').map((e) => e.id);

    return {
      types: types.map((t) => ({
        id: t.id,
        label: t.label,
        enabled: t.enabled,
        sort_order: t.sort_order,
        employee_ids: (byType.get(t.id) || []).sort((a, b) => a - b),
      })),
      employees,
      admins,
    };
  }

  async function refreshWebsiteTypeAssignmentsFromSupabase(): Promise<void> {
    const staff = await listSupabaseStaff();
    syncSupabaseStaffToSqlite(staff);
    const remoteChecklist = await listSupabaseWebsiteChecklist();
    syncSupabaseWebsiteChecklistToSqlite(remoteChecklist);
    const checklist = queryAll<{ id: number; label: string; enabled: number; sort_order: number }>(
      'SELECT id, label, enabled, sort_order FROM website_checklist'
    );
    await ensureSupabaseAdminWebsiteTypeAssignments(checklist);
    const rows = await listSupabaseWebsiteTypeAssignments();
    const assignedByType = new Map<number, number[]>();
    for (const row of rows) {
      const employee = queryOne<{ id: number }>(
        `SELECT id FROM users
         WHERE lower(email) = lower(?) AND role IN ('admin', 'employee')`,
        [row.email]
      );
      if (!employee) continue;
      const ids = assignedByType.get(row.checklist_id) || [];
      ids.push(employee.id);
      assignedByType.set(row.checklist_id, ids);
    }
    withDbTransaction(() => {
      for (const type of checklist) {
        runQuery('DELETE FROM website_type_assignments WHERE checklist_id = ?', [type.id]);
        for (const userId of assignedByType.get(type.id) || []) {
          runQuery(
            `INSERT OR IGNORE INTO website_type_assignments (checklist_id, user_id) VALUES (?, ?)`,
            [type.id, userId]
          );
        }
      }
    });
  }

  app.get('/api/admin/website-type-assignments', authenticateToken, requireAdmin, async (req: Request, res: Response) => {
    await withClientFormConfigLock(async () => {
      try {
        if (!supabasePersistenceEnabled()) {
          res.status(503).json({ error: 'Supabase routing rules are not configured.' });
          return;
        }
        await refreshWebsiteTypeAssignmentsFromSupabase();
        res.json(buildWebsiteTypeAssignments());
      } catch (error) {
        console.error('Failed to load website routing from Supabase:', error);
        res.status(503).json({ error: 'Unable to load current website routing rules.' });
      }
    });
  });

  // Bulk save: replaces the employee list of every type included in the
  // payload. Types omitted from the payload keep their existing rules, so the
  // client never races with an admin editing a different row.
  app.put('/api/admin/website-type-assignments', authenticateToken, requireAdmin, async (req: Request, res: Response) => {
    await withClientFormConfigLock(async () => {
      const { assignments } = req.body || {};
      if (!Array.isArray(assignments)) {
        res.status(400).json({ error: 'assignments array is required' });
        return;
      }
      try {
        if (!supabasePersistenceEnabled()) {
          res.status(503).json({ error: 'Supabase persistence is not configured.' });
          return;
        }
        syncSupabaseWebsiteChecklistToSqlite(await listSupabaseWebsiteChecklist());
      } catch (error) {
        console.error('Failed to refresh website types before saving routing:', error);
        res.status(503).json({ error: 'Unable to load the current website types.' });
        return;
      }

      // Validate the whole payload up-front so a bad entry never leaves the
      // matrix half-written.
      const validTypeIds = new Set(
        queryAll<{ id: number }>('SELECT id FROM website_checklist').map((r) => r.id)
      );
      const validEmployeeIds = new Set(
        queryAll<{ id: number }>(`SELECT id FROM users WHERE role IN ('admin','employee')`).map((r) => r.id)
      );
      const adminIds = new Set(
        queryAll<{ id: number }>("SELECT id FROM users WHERE role = 'admin'").map((r) => r.id)
      );
      const fallbackAdminId = queryOne<{ id: number }>(
        "SELECT id FROM users WHERE role = 'admin' ORDER BY id ASC LIMIT 1"
      )?.id;
      if (fallbackAdminId === undefined) {
        res.status(409).json({ error: 'At least one admin account is required for routing' });
        return;
      }

      for (const entry of assignments as Array<{ checklist_id?: unknown; user_ids?: unknown }>) {
        const checklistId = Number(entry?.checklist_id);
        if (!Number.isInteger(checklistId) || !validTypeIds.has(checklistId)) {
          res.status(400).json({ error: `Unknown website type: ${String(entry?.checklist_id)}` });
          return;
        }
        if (!Array.isArray(entry?.user_ids)) {
          res.status(400).json({ error: 'Each assignment must include a user_ids array' });
          return;
        }
        for (const uid of entry.user_ids as unknown[]) {
          const userId = Number(uid);
          if (!Number.isInteger(userId) || !validEmployeeIds.has(userId)) {
            res.status(400).json({ error: `User #${String(uid)} is not active staff` });
            return;
          }
        }
      }

      const normalizedAssignments = (assignments as Array<{ checklist_id: number; user_ids: unknown[] }>).map(
        (entry) => {
          const checklistId = Number(entry.checklist_id);
          const userIds = [...new Set(entry.user_ids.map(Number))]
            .filter((id) => validEmployeeIds.has(id))
            .sort((a, b) => a - b);
          if (!userIds.some((id) => adminIds.has(id))) userIds.push(fallbackAdminId);
          return { checklist_id: checklistId, user_ids: userIds.sort((a, b) => a - b) };
        }
      );
      try {
        if (!supabasePersistenceEnabled()) {
          res.status(503).json({ error: 'Supabase persistence is not configured.' });
          return;
        }
        const checklist = queryAll<{ id: number; label: string; enabled: number; sort_order: number }>(
          'SELECT id, label, enabled, sort_order FROM website_checklist'
        );
        await syncWebsiteTypeAssignmentsToSupabase(normalizedAssignments, checklist);
      } catch (error) {
        console.error('Failed to save website routing to Supabase:', error);
        res.status(503).json({ error: 'Unable to save website routing to the database.' });
        return;
      }

      // Diff-write atomically inside a single transaction.
      withDbTransaction(() => {
        const currentByType = new Map<number, number[]>();
        for (const row of queryAll<{ checklist_id: number; user_id: number }>(
          'SELECT checklist_id, user_id FROM website_type_assignments'
        )) {
          const list = currentByType.get(row.checklist_id) || [];
          list.push(row.user_id);
          currentByType.set(row.checklist_id, list);
        }

        for (const entry of normalizedAssignments) {
          const checklistId = Number(entry.checklist_id);
          const userIds = entry.user_ids;
          const current = [...(currentByType.get(checklistId) || [])].sort((a, b) => a - b);
          const unchanged =
            current.length === userIds.length && current.every((id, i) => id === userIds[i]);
          if (unchanged) continue;

          runQuery('DELETE FROM website_type_assignments WHERE checklist_id = ?', [checklistId]);
          for (const userId of userIds) {
            runQuery(
              `INSERT OR IGNORE INTO website_type_assignments (checklist_id, user_id) VALUES (?, ?)`,
              [checklistId, userId]
            );
          }
        }
      });

      res.json({ success: true, ...buildWebsiteTypeAssignments() });
    });
  });

  // ==========================================
  // SCHEDULING & MEETING MANAGEMENT API
  // ==========================================
  // These routes are a thin transport layer: they resolve the actor from the JWT
  // and delegate to the scheduling service actions, which own every permission
  // check. The chatbot uses the exact same actions, so AI and UI cannot diverge.

  /** Wraps a scheduling action so its error status/message reaches the client. */
  function handleScheduling(res: Response, fn: () => object): void {
    try {
      res.json({ success: true, ...fn() });
    } catch (err: any) {
      const status = err instanceof SchedulingError ? err.status : 500;
      if (status === 500) console.error('Scheduling API error:', err);
      res.status(status).json({ error: err.message || 'Scheduling request failed' });
    }
  }

  /**
   * Async variant used by the meeting routes so they can await the Supabase
   * round-trip (refresh before a read, mirror after a write) without losing the
   * scheduling service's status codes. The await is required on Vercel: a
   * fire-and-forget promise can be frozen the moment the response is sent.
   */
  async function handleSchedulingAsync(
    res: Response,
    fn: () => Promise<object> | object
  ): Promise<void> {
    try {
      const result = await fn();
      // Meeting actions raise notifications from inside synchronous domain
      // functions. Wait for their mirrors so a reminder or cancellation is
      // durable before the caller is told the action succeeded — otherwise a
      // serverless instance can be frozen the moment the response goes out.
      await flushNotificationMirrors();
      res.json({ success: true, ...result });
    } catch (err: any) {
      const status = err instanceof SchedulingError ? err.status : 500;
      if (status === 500) console.error('Scheduling API error:', err);
      res.status(status).json({ error: err.message || 'Scheduling request failed' });
    }
  }

  /**
   * Pulls the authoritative meeting set from Supabase into the local database.
   * Only performs work where Supabase is the source of truth (serverless); a
   * local dev database is never overwritten. A Supabase hiccup is logged and
   * ignored so scheduling keeps working from local data.
   */
  async function refreshMeetings(): Promise<void> {
    if (!supabasePersistenceEnabled()) return;
    try {
      await syncSupabaseMeetingsToSqlite();
    } catch (err: any) {
      console.error('[Meetings] Supabase refresh failed:', err?.message || err);
    }
  }

  /** Best-effort mirror of a just-written meeting (and its reminders) to Supabase. */
  async function persistMeeting(meetingId: number | null | undefined): Promise<void> {
    if (!meetingId || !supabasePersistenceEnabled()) return;
    try {
      await mirrorMeetingToSupabase(meetingId);
    } catch (err: any) {
      console.error('[Meetings] Supabase mirror failed:', err?.message || err);
    }
  }

  /**
   * Pulls the authoritative task set from Supabase into the local database.
   *
   * On Vercel the local file is recreated per instance, so without this every
   * instance would serve its own (possibly empty) task list. Only performs work
   * where Supabase is the source of truth — a local dev database is never
   * overwritten — and a Supabase hiccup is logged and ignored so the tasks page
   * keeps working from whatever data this instance already has.
   */
  /**
   * Reconciles this instance's copy of the tasks with Supabase.
   *
   * Returns false only when that reconciliation actually FAILED. Callers that
   * are about to tell someone their task does not exist need to distinguish
   * "I asked and it was not there" from "I could not ask" — reporting the
   * second as the first sends people hunting for data that is still stored
   * safely.
   */
  async function refreshTasks(force = false): Promise<boolean> {
    if (!supabasePersistenceEnabled()) return true;
    try {
      await syncSupabaseTasksToSqlite(force);
      return true;
    } catch (err: any) {
      console.error('[Tasks] Supabase refresh failed:', err?.message || err);
      return false;
    }
  }

  /** Best-effort mirror of a just-written task to Supabase. */
  async function persistTask(taskId: number | null | undefined): Promise<void> {
    if (!taskId || !supabasePersistenceEnabled()) return;
    try {
      await mirrorTaskToSupabase(taskId);
    } catch (err: any) {
      console.error('[Tasks] Supabase mirror failed:', err?.message || err);
    }
  }

  /**
   * Removes the Supabase copy of a deleted task. Must receive the row as it
   * existed before the local DELETE, because that row is what identifies the
   * remote record when this instance never mirrored it itself.
   */
  async function removePersistedTask(taskId: number, row: any): Promise<void> {
    if (!taskId || !supabasePersistenceEnabled()) return;
    try {
      await deleteTaskInSupabase(taskId, row);
    } catch (err: any) {
      console.error('[Tasks] Supabase delete failed:', err?.message || err);
    }
  }

  /** Reads an optional ISO date (YYYY-MM-DD) from the query string. */
  function queryDate(value: unknown): string | undefined {
    const raw = typeof value === 'string' ? value.trim() : '';
    if (!raw) return undefined;
    return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : undefined;
  }

  // Picker data for the scheduling UI (clients + assignable employees).
  app.get('/api/scheduling/options', authenticateToken, async (req: Request, res: Response) => {
    const user = req.user!;
    await refreshMeetings();
    await handleSchedulingAsync(res, () => ({
      clients: list_schedulable_clients(user),
      employees: list_assignable_users(),
      today: todayLocalIso(),
    }));
  });

  /**
   * Calendar feed for a date range.
   * Employees always receive only their own assignments; admins may filter to a
   * single employee with ?employeeId=.
   */
  app.get('/api/scheduling/meetings', authenticateToken, async (req: Request, res: Response) => {
    const user = req.user!;
    const { from, to, employeeId, leadId, status } = req.query;

    await refreshMeetings();
    await handleSchedulingAsync(res, () => ({
      meetings: get_my_meetings(user, {
        from: queryDate(from),
        to: queryDate(to),
        employeeId: employeeId ? Number(employeeId) : undefined,
        leadId: leadId ? Number(leadId) : undefined,
        status: typeof status === 'string' ? status : undefined,
      }),
    }));
  });

  // Convenience: today's and tomorrow's agenda for the signed-in user.
  app.get('/api/scheduling/today', authenticateToken, async (req: Request, res: Response) => {
    const user = req.user!;
    const today = todayLocalIso();
    const tomorrow = shiftIsoDate(today, 1);
    await refreshMeetings();
    await handleSchedulingAsync(res, () => ({
      date: today,
      meetings: get_my_meetings(user, { from: today, to: today }),
      tomorrow: get_my_meetings(user, { from: tomorrow, to: tomorrow }),
    }));
  });

  // A single employee's schedule (admin may view anyone's; employees their own).
  app.get('/api/scheduling/employees/:userId', authenticateToken, async (req: Request, res: Response) => {
    const user = req.user!;
    const targetId = Number(req.params.userId);
    const { from, to } = req.query;

    await refreshMeetings();
    await handleSchedulingAsync(res, () =>
      get_employee_schedule(user, targetId, { from: queryDate(from), to: queryDate(to) })
    );
  });

  // Meeting history for one client/lead.
  app.get('/api/scheduling/clients/:leadId', authenticateToken, async (req: Request, res: Response) => {
    const user = req.user!;
    await refreshMeetings();
    await handleSchedulingAsync(res, () => ({
      meetings: get_client_meetings(user, Number(req.params.leadId)),
    }));
  });

  // Reminder centre: pending + delivered reminders for the caller.
  app.get('/api/scheduling/reminders', authenticateToken, async (req: Request, res: Response) => {
    const user = req.user!;
    const employeeId = req.query.employeeId ? Number(req.query.employeeId) : undefined;
    await refreshMeetings();
    await handleSchedulingAsync(res, () => ({ reminders: list_reminders(user, { employeeId }) }));
  });

  // Create a meeting. Any signed-in user may schedule, but the service always
  // attaches the creator to the meeting, so it can never be orphaned.
  app.post('/api/scheduling/meetings', authenticateToken, async (req: Request, res: Response) => {
    const user = req.user!;
    const {
      leadId, title, purpose, notes, location,
      meetingDate, startTime, endTime, employeeIds, reminderOffsetMinutes,
      reminderOffsetsMinutes,
    } = req.body ?? {};

    await refreshMeetings();
    await handleSchedulingAsync(res, async () => {
      const meeting = create_meeting(user, {
        leadId: leadId ? Number(leadId) : null,
        title,
        purpose,
        notes,
        location,
        meetingDate,
        startTime,
        endTime,
        employeeIds: Array.isArray(employeeIds) ? employeeIds.map(Number) : [],
        reminderOffsetMinutes,
        reminderOffsetsMinutes: Array.isArray(reminderOffsetsMinutes)
          ? reminderOffsetsMinutes.map(Number)
          : undefined,
      });
      await persistMeeting(meeting.id);
      return { meeting };
    });
  });

  // Edit / reschedule a meeting. Allowed for any admin, or for the employee who
  // created it (the service re-checks ownership on every call).
  app.patch('/api/scheduling/meetings/:id', authenticateToken, async (req: Request, res: Response) => {
    const user = req.user!;
    const meetingId = Number(req.params.id);
    const {
      leadId, title, purpose, notes, location,
      meetingDate, startTime, endTime, status, employeeIds, reminderOffsetMinutes,
      reminderOffsetsMinutes,
    } = req.body ?? {};

    await refreshMeetings();
    await handleSchedulingAsync(res, async () => {
      const meeting = update_meeting(user, meetingId, {
        leadId: leadId === undefined ? undefined : leadId ? Number(leadId) : null,
        title,
        purpose,
        notes,
        location,
        meetingDate,
        startTime,
        endTime,
        status,
        employeeIds: Array.isArray(employeeIds) ? employeeIds.map(Number) : undefined,
        reminderOffsetMinutes,
        reminderOffsetsMinutes: Array.isArray(reminderOffsetsMinutes)
          ? reminderOffsetsMinutes.map(Number)
          : undefined,
      });
      await persistMeeting(meeting.id);
      return { meeting };
    });
  });

  // Cancel a meeting. Allowed for any admin, or for the employee who created it
  // (cancelling is the CRM's soft-delete, so the row is kept for audit).
  app.post('/api/scheduling/meetings/:id/cancel', authenticateToken, async (req: Request, res: Response) => {
    const user = req.user!;
    const meetingId = Number(req.params.id);
    await refreshMeetings();
    await handleSchedulingAsync(res, async () => {
      const meeting = cancel_meeting(user, meetingId, req.body?.reason ?? null);
      await persistMeeting(meeting.id);
      return { meeting };
    });
  });

  // Change the employees assigned to a meeting (admin only).
  app.post('/api/scheduling/meetings/:id/assign', authenticateToken, async (req: Request, res: Response) => {
    const user = req.user!;
    const meetingId = Number(req.params.id);
    const { employeeIds, add, remove } = req.body ?? {};
    await refreshMeetings();
    await handleSchedulingAsync(res, async () => {
      const meeting = assign_employee(user, meetingId, {
        employeeIds: Array.isArray(employeeIds) ? employeeIds.map(Number) : undefined,
        add: Array.isArray(add) ? add.map(Number) : undefined,
        remove: Array.isArray(remove) ? remove.map(Number) : undefined,
      });
      await persistMeeting(meeting.id);
      return { meeting };
    });
  });

  // Send a meeting reminder to its assigned employees immediately.
  app.post('/api/scheduling/meetings/:id/remind', authenticateToken, async (req: Request, res: Response) => {
    const user = req.user!;
    const meetingId = Number(req.params.id);
    const force = req.body?.force !== false;
    await refreshMeetings();
    await handleSchedulingAsync(res, async () => {
      const result = send_meeting_reminder(user, meetingId, { force });
      await persistMeeting(result.meeting.id);
      return result;
    });
  });

  // ==========================================
  // REMINDER SWEEP - ONE IMPLEMENTATION, THREE TRIGGERS
  // ==========================================
  // Meeting reminders and task-deadline reminders are swept here, and this
  // function is the only place that knows how. It is invoked by the local
  // 30-second interval, by the admin "run reminders" button, and by the Vercel
  // cron below — so production cannot quietly drift from the behaviour that was
  // tested locally.
  async function runReminderSweep(): Promise<{
    sent: number;
    meetingIds: number[];
    tasksNotified: number;
  }> {
    await refreshMeetings();
    const result = processDueReminders();
    for (const id of result.meetingIds ?? []) await persistMeeting(id);

    const deadlines = sweepTaskDeadlines();

    // Both sweeps raise notifications; make them durable before we report.
    await flushNotificationMirrors();

    return {
      sent: result.sent,
      meetingIds: result.meetingIds ?? [],
      tasksNotified: deadlines.notified,
    };
  }
  reminderSweep = runReminderSweep;

  // Manually trigger the reminder sweep (admin) - useful for demos and testing.
  app.post('/api/scheduling/reminders/run', authenticateToken, requireAdmin, async (req: Request, res: Response) => {
    await handleSchedulingAsync(res, async () => {
      const result = await runReminderSweep();
      return { sent: result.sent, tasks_notified: result.tasksNotified, meeting_ids: result.meetingIds };
    });
  });

  /**
   * Scheduled trigger. On Vercel the process is a serverless function with no
   * long-lived interval, so nothing would ever fire on its own — this endpoint
   * is what `vercel.json`'s cron invokes every minute.
   *
   * Guarded by CRON_SECRET, which Vercel sends as a bearer token. With no
   * secret configured the endpoint refuses everything rather than becoming an
   * open door that anyone could use to drive database work.
   */
  app.post('/api/internal/reminder-sweep', async (req: Request, res: Response) => {
    const secret = process.env.CRON_SECRET;
    const supplied =
      String(req.headers.authorization || '').replace(/^Bearer\s+/i, '') ||
      String(req.headers['x-vercel-cron-secret'] || '');
    if (!secret || supplied !== secret) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    try {
      const result = await runReminderSweep();
      res.json({
        ok: true,
        reminders_sent: result.sent,
        task_reminders_sent: result.tasksNotified,
      });
    } catch (err: any) {
      console.error('[Reminder sweep] failed:', err?.message || err);
      res.status(500).json({ error: 'Sweep failed' });
    }
  });

  // ==========================================
  // CRM CHATBOT - SCHEDULING CONVERSATION
  // ==========================================
  // Task answers are exact counts and due dates pulled straight from the task
  // board. Rewording them through Gemini risks the numbers drifting away from
  // the database, so those replies are returned verbatim.
  const POLISH_FREE_INTENTS = new Set([
    'my_tasks',
    'my_tasks_today',
    'my_tasks_tomorrow',
    'my_tasks_week',
    'my_tasks_overdue',
    'my_tasks_completed',
    'employee_tasks',
    'task_action',
    // Expanded CRM assistant: writes are confirmations of a real change and
    // reads are exact figures, so both are returned verbatim.
    'task_create',
    'task_update',
    'task_delete',
    'lead_update',
    'lead_note',
    'lead_assign',
    'complaint_resolve',
    'complaint_reply',
    'complaints_active',
    'complaints_totals',
    'complaint_history',
    'rule_create',
    'rule_toggle',
    'rule_delete',
    'rules_list',
    'automation_toggle',
    'automations_list',
    'employees_list',
    'employee_workload',
    'crm_top_deals',
    'crm_closing_soon',
    'crm_proposals',
    'crm_forecast',
    'crm_conversion',
  ]);

  // The chatbot identifies the caller from the JWT and may only act through the
  // scheduling service actions, so it can never bypass a permission check.
  app.post('/api/chatbot/scheduling', authenticateToken, async (req: Request, res: Response) => {
    const user = req.user!;
    const message = typeof req.body?.message === 'string' ? req.body.message : '';

    if (!message.trim()) {
      res.status(400).json({ error: 'Message is required' });
      return;
    }

    // Task questions are answered from the live database through the same
    // access rules the API uses, so the durable copy has to be loaded first.
    await refreshTasks();

    try {
      await refreshMeetings();
      const result = await handleSchedulingMessage(user, message);

      // A chatbot write mutates the same local rows the REST routes do, so it
      // must be mirrored to Supabase too or it would vanish on a cold start.
      if (result.mutated) {
        for (const id of result.meetingIds ?? []) await persistMeeting(id);
      }

      // Gemini only rewrites the wording; the facts always come from the service.
      // A mutation is a confirmation of what really changed, so it is never
      // reworded (a hallucinated "done" would be indistinguishable from a real one).
      const reply =
        req.body?.polish === false || result.mutated || POLISH_FREE_INTENTS.has(result.intent)
          ? result.reply
          : await polishReply(result.reply, message);

      res.json({ success: true, ...result, reply });
    } catch (err: any) {
      console.error('Chatbot scheduling error:', err);
      res.status(500).json({ error: 'Failed to process the chatbot request' });
    }
  });

  // Suggested prompts for the chatbot UI, tailored to the caller's role.
  app.get('/api/chatbot/suggestions', authenticateToken, (req: Request, res: Response) => {
    res.json({ suggestions: suggestedQuestions(req.user!) });
  });

  // ==========================================
  // CRM INSIGHTS API (role-scoped aggregates)
  // ==========================================
  // Same service the chatbot uses, exposed for dashboard widgets. Employees only
  // ever receive aggregates over their own book.

  /** Headline numbers: clients, revenue, pipeline, win rate, meetings, tasks. */
  app.get('/api/crm/insights/overview', authenticateToken, (req: Request, res: Response) => {
    const user = req.user!;
    handleScheduling(res, () => ({ overview: get_crm_overview(user) }));
  });

  /** Client counts and value grouped by deal status. */
  app.get('/api/crm/insights/status', authenticateToken, (req: Request, res: Response) => {
    const user = req.user!;
    handleScheduling(res, () => ({ statuses: get_status_breakdown(user) }));
  });

  /** Performance split by region. */
  app.get('/api/crm/insights/regions', authenticateToken, (req: Request, res: Response) => {
    const user = req.user!;
    handleScheduling(res, () => ({ regions: get_region_breakdown(user) }));
  });

  /** Per-employee leaderboard (the service rejects non-admins). */
  app.get('/api/crm/insights/team', authenticateToken, (req: Request, res: Response) => {
    const user = req.user!;
    handleScheduling(res, () => ({ team: get_employee_performance(user) }));
  });

  /** Clients in scope, optionally filtered by status or search term. */
  app.get('/api/crm/insights/clients', authenticateToken, (req: Request, res: Response) => {
    const user = req.user!;
    const { status, search, limit } = req.query;
    handleScheduling(res, () => ({
      clients: list_clients(user, {
        status: typeof status === 'string' ? status : undefined,
        search: typeof search === 'string' ? search : undefined,
        limit: limit ? Number(limit) : undefined,
      }),
    }));
  });

  /** One client's profile with their meetings and tasks. */
  app.get('/api/crm/insights/clients/:leadId', authenticateToken, (req: Request, res: Response) => {
    const user = req.user!;
    handleScheduling(res, () => get_client_profile(user, Number(req.params.leadId)));
  });

  // ==========================================
  // VITE MIDDLEWARE SETUP
  // ==========================================
  if (process.env.NODE_ENV !== 'production' && !process.env.VERCEL) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  return app;
}

// Standalone mode for local development
if (!process.env.VERCEL) {
  createApp().then((app) => {
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`Server running on port ${PORT}`);

      // Auto-fetch new rows from the connected Google Sheet every 1 minute
      setInterval(async () => {
        try {
          const config = queryOne<{ auto_sync: number; sheet_url: string }>(
            'SELECT auto_sync, sheet_url FROM sheets_sync_config WHERE id = 1'
          );
          if (config?.auto_sync && config?.sheet_url) {
            console.log('[Auto-Sync] Fetching new rows from Google Sheet...');
            const result = await fetchFromGoogleSheet();
            if (result.newRowsImported > 0 || result.rowsUpdated > 0 || result.rowsRemoved > 0) {
              console.log(
                `[Auto-Sync] ${result.newRowsImported} new, ${result.rowsUpdated} updated, ${result.rowsRemoved} removed (deleted in sheet), ${result.duplicatesSkipped} duplicate(s) skipped.`
              );
            }
          }
        } catch (err) {
          console.error('[Auto-Sync] Error fetching from Google Sheet:', err);
        }
      }, 60 * 1000);

      // Reminder scheduler.
      //
      // Reminders are pre-computed as (meeting start - configured offsets, 15
      // minutes by default) when a meeting is created, rescheduled or
      // reassigned. This sweep fires the ones whose deadline has passed, and
      // also raises task-deadline reminders. It is deliberately the same
      // function `vercel.json`'s cron calls, so local and production behaviour
      // cannot drift apart.
      const sweep = () => {
        if (!reminderSweep) return;
        reminderSweep()
          .then((result: any) => {
            if (result?.sent > 0 || result?.tasksNotified > 0) {
              console.log(
                `[Reminders] ${result.sent} meeting reminder(s) for meeting(s) ${
                  result.meetingIds?.join(', ') || '-'
                }, ${result.tasksNotified} task deadline reminder(s).`
              );
            }
          })
          .catch((err) => {
            console.error('[Reminders] Sweep failed:', err);
          });
      };

      // Fire once shortly after boot so reminders missed while the process was
      // down are delivered, then every 30 seconds.
      setTimeout(sweep, 10_000);
      setInterval(sweep, 30 * 1000);
    });
  }).catch((err) => {
    console.error('Server startup failed:', err);
    process.exit(1);
  });
}
