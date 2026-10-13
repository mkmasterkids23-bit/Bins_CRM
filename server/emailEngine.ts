import nodemailer from 'nodemailer';
import { queryAll, queryOne, runQuery } from './db.js';

// CEO / admin notification address for new client-form submissions.
// Override with ADMIN_NOTIFY_EMAIL in .env if needed.
export const DEFAULT_ADMIN_NOTIFY_EMAIL = 'mkmasterkids23@gmail.com';

// ==========================================
// SMTP OUTBOUND TRANSPORT (real email delivery)
// ==========================================
// The CRM logs every generated email as a row in `email_logs` (the Outbox on
// the Email Workflows page). When SMTP credentials are present in .env the
// notification is ALSO delivered to the real inbox (the CEO / admin address).
// Without credentials the app keeps working in "outbox only" mode.
export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  /** App-password auth. Omitted when OAuth is in use. */
  pass?: string;
  /** XOAUTH2 auth. Omitted when app-password auth is in use. */
  oauth?: {
    clientId: string;
    clientSecret: string;
    refreshToken: string;
  };
}

/**
 * Resolves outbound SMTP settings from the environment.
 * Returns null when unconfigured (outbox-only mode).
 *
 * Supported .env shapes:
 *   SMTP_HOST=smtp.gmail.com  SMTP_PORT=465  SMTP_USER=...  SMTP_PASS=...
 *   — or the Gmail shorthand —
 *   GMAIL_USER=you@gmail.com  GMAIL_APP_PASSWORD=xxxx-xxxx-xxxx
 *   — or Gmail OAuth 2.0 (no app password; see scripts/gmail-oauth-setup.ts) —
 *   GMAIL_USER=you@gmail.com
 *   GOOGLE_OAUTH_CLIENT_ID=...  GOOGLE_OAUTH_CLIENT_SECRET=...
 *   GOOGLE_OAUTH_REFRESH_TOKEN=...
 *
 * OAuth takes precedence when a refresh token is present; otherwise the
 * app-password path is used. Returns null when neither is configured
 * (outbox-only mode).
 */
export function getSmtpConfig(): SmtpConfig | null {
  try {
    const host = (process.env.SMTP_HOST || '').trim();
    const user = (process.env.SMTP_USER || process.env.GMAIL_USER || '').trim();
    const pass = (process.env.SMTP_PASS || process.env.GMAIL_APP_PASSWORD || '').trim();
    const refreshToken = (process.env.GOOGLE_OAUTH_REFRESH_TOKEN || '').trim();
    const clientId = (process.env.GOOGLE_OAUTH_CLIENT_ID || '').trim();
    const clientSecret = (process.env.GOOGLE_OAUTH_CLIENT_SECRET || '').trim();

    const resolvedHost =
      host || (user.toLowerCase().endsWith('@gmail.com') ? 'smtp.gmail.com' : '');
    if (!resolvedHost || !user) return null;

    // OAuth 2.0 takes precedence: it is the stronger credential and lets the
    // user avoid app passwords entirely.
    const oauth =
      refreshToken && clientId && clientSecret
        ? { clientId, clientSecret, refreshToken }
        : undefined;
    if (!oauth && !pass) return null;

    const defaultPort = resolvedHost.toLowerCase() === 'smtp.gmail.com' ? 465 : 587;
    const parsedPort = Number(process.env.SMTP_PORT);
    const port = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : defaultPort;

    const secureRaw = (process.env.SMTP_SECURE || '').trim().toLowerCase();
    const secure = secureRaw ? secureRaw === 'true' || secureRaw === '1' : port === 465;

    return { host: resolvedHost, port, secure, user, pass: pass || undefined, oauth };
  } catch {
    return null;
  }
}

// Reused across sends so we do not open a new SMTP connection per notification.
let cachedTransport: { key: string; transporter: nodemailer.Transporter } | null = null;

function getTransporter(cfg: SmtpConfig): nodemailer.Transporter {
  const key = `${cfg.host}:${cfg.port}:${cfg.secure}:${cfg.user}:${cfg.oauth ? 'oauth' : 'pass'}`;
  if (!cachedTransport || cachedTransport.key !== key) {
    cachedTransport = {
      key,
      transporter: nodemailer.createTransport({
        host: cfg.host,
        port: cfg.port,
        secure: cfg.secure,
        // With OAuth we hand nodemailer a refresh token and let it silently
        // exchange it for a fresh access token whenever the current one
        // expires, so no scheduled re-auth is needed.
        auth: cfg.oauth
          ? {
              type: 'OAuth2',
              user: cfg.user,
              clientId: cfg.oauth.clientId,
              clientSecret: cfg.oauth.clientSecret,
              refreshToken: cfg.oauth.refreshToken,
            }
          : { user: cfg.user, pass: cfg.pass },
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 20_000,
      }),
    };
  }
  return cachedTransport.transporter;
}

export interface EmailWorkflow {
  id: number;
  name: string;
  trigger_event: string;
  subject: string;
  body_template: string;
  is_active: number | boolean;
  created_at?: string;
}

export function formatTemplate(template: string, vars: Record<string, string>): string {
  let result = template;
  for (const [key, value] of Object.entries(vars)) {
    const regex = new RegExp(`{{\\s*${key}\\s*}}`, 'gi');
    result = result.replace(regex, value);
  }
  return result;
}

/**
 * Triggers matching automated email marketing workflows for a lead.
 */
export async function triggerEmailWorkflows(
  triggerEvent: string,
  lead: {
    id: number;
    name: string;
    email: string;
    company?: string | null;
    region?: string;
    assigned_to?: number | null;
  }
) {
  try {
    const workflows = queryAll<EmailWorkflow>(
      'SELECT * FROM email_workflows WHERE trigger_event = ? AND is_active = 1',
      [triggerEvent]
    );

    if (!workflows || workflows.length === 0) return;

    let repName = 'our team';
    let repEmail = 'team@company.com';
    let authorId = 1; // fallback admin

    if (lead.assigned_to) {
      const rep = queryOne<{ id: number; name: string; email: string }>(
        'SELECT id, name, email FROM users WHERE id = ?',
        [lead.assigned_to]
      );
      if (rep) {
        repName = rep.name;
        repEmail = rep.email;
        authorId = rep.id;
      }
    }

    const templateVars: Record<string, string> = {
      name: lead.name,
      email: lead.email,
      company: lead.company || 'your company',
      region: lead.region || '',
      rep_name: repName,
      rep_email: repEmail,
    };

    for (const workflow of workflows) {
      const subject = formatTemplate(workflow.subject, templateVars);
      const body = formatTemplate(workflow.body_template, templateVars);

      // Insert into email_logs
      runQuery(
        `INSERT INTO email_logs (lead_id, workflow_id, recipient_email, recipient_name, subject, body, status, sent_at)
         VALUES (?, ?, ?, ?, ?, ?, 'delivered', datetime('now'))`,
        [lead.id, workflow.id, lead.email, lead.name, subject, body]
      );

      // Add audit log into activity_log
      runQuery(
        `INSERT INTO activity_log (lead_id, author_id, note, created_at)
         VALUES (?, ?, ?, datetime('now'))`,
        [
          lead.id,
          authorId,
          `Automated Email Sent: "${subject}" (${workflow.name})`,
        ]
      );
    }
  } catch (err) {
    console.error('Error triggering email workflows:', err);
  }
}

export interface AdminNotificationLead {
  id: number;
  name: string;
  email: string;
  phone?: string | null;
  company?: string | null;
  message?: string | null;
  region?: string;
  priority?: string;
  estimated_value?: number;
  status?: string;
  source?: string;
}

/**
 * Sends the short CEO / admin notification email over SMTP, then updates the
 * matching Outbox row with the real delivery outcome.
 *
 * Fire-and-forget by design: called without `await` and wrapped in its own
 * try/catch, so an SMTP hiccup can never affect the client's form submission.
 */
async function deliverAdminNotification(
  cfg: SmtpConfig,
  opts: { logId: number; to: string; replyTo?: string | null; subject: string; body: string }
): Promise<void> {
  try {
    await getTransporter(cfg).sendMail({
      from: `"LeadTrack CRM" <${cfg.user}>`,
      to: opts.to,
      // Lets the CEO / admin hit "Reply" to answer the client directly.
      replyTo: opts.replyTo && opts.replyTo.includes('@') ? opts.replyTo : undefined,
      subject: opts.subject,
      text: opts.body,
    });
    runQuery(`UPDATE email_logs SET status = 'sent' WHERE id = ?`, [opts.logId]);
  } catch (err) {
    console.error('Admin submission notification email failed to send:', err);
    try {
      runQuery(`UPDATE email_logs SET status = 'failed' WHERE id = ?`, [opts.logId]);
    } catch {
      // Outbox bookkeeping must never throw into the request path.
    }
  }
}

/**
 * Creates an in-CRM (bell) notification for every admin whenever a client
 * submits the intake form. No email is sent — admins see it in the CRM
 * notification center. Also recorded in `email_logs` (Outbox) as
 * 'crm only' so there is an audit trail. Never throws: a failed
 * notification must not block form submission.
 */
export function sendAdminSubmissionNotification(
  lead: AdminNotificationLead,
  customValues?: Record<string, string>,
  assignedRepName?: string | null,
  requirements?: string[]
): void {
  try {
    const recipient = (process.env.ADMIN_NOTIFY_EMAIL || DEFAULT_ADMIN_NOTIFY_EMAIL).trim();

    // Resolve admin-configured field labels so the email lists what the
    // client actually filled in, not raw field ids.
    const fieldLabels = new Map<string, string>();
    try {
      queryAll<{ id: number; label: string }>('SELECT id, label FROM client_form_fields').forEach(
        (f) => fieldLabels.set(String(f.id), f.label)
      );
    } catch {
      // Labels are a nicety — fall back to field ids if the table is missing.
    }

    const money =
      typeof lead.estimated_value === 'number' && lead.estimated_value > 0
        ? `$${lead.estimated_value.toLocaleString('en-US')}`
        : 'Not specified';

    // Client's own answers, skipping the core columns already listed above.
    const coreLabels = ['name', 'email', 'phone', 'company', 'region', 'territory', 'location'];
    const answers: string[] = [];
    if (customValues && typeof customValues === 'object') {
      for (const [fieldId, rawValue] of Object.entries(customValues)) {
        const value = (rawValue || '').trim();
        if (!value) continue;
        const label = fieldLabels.get(String(fieldId)) || `Field #${fieldId}`;
        if (coreLabels.includes(label.trim().toLowerCase())) continue;
        answers.push(`${label}: ${value}`);
      }
    }

    const subject = `New Client Form Submission — ${lead.name} (#${lead.id})`;

    const lines: string[] = [
      'A new client has just submitted the client intake form.',
      '',
      'CLIENT DETAILS',
      `  Name:           ${lead.name}`,
      `  Email:          ${lead.email || 'Not provided'}`,
      `  Phone:          ${lead.phone || 'Not provided'}`,
      `  Company:        ${lead.company || 'Not provided'}`,
      `  Region:         ${lead.region || 'Not specified'}`,
      '',
      'SUBMISSION',
      `  Lead ID:        #${lead.id}`,
      `  Status:         ${lead.status || 'New'}`,
      `  Priority:       ${lead.priority || 'Not set'}`,
      `  Est. Value:     ${money}`,
      `  Assigned To:    ${assignedRepName && assignedRepName.trim() ? assignedRepName : 'Unassigned'}`,
      `  Received:       ${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC`,
    ];

    if (requirements && requirements.length > 0) {
      lines.push(
        '',
        `WEBSITE REQUIREMENTS (${requirements.length} different requirement${requirements.length > 1 ? 's' : ''})`,
        ...requirements.map((r) => `  • ${r}`)
      );
    }

    if (answers.length > 0) {
      lines.push('', 'FORM ANSWERS', ...answers.map((a) => `  ${a}`));
    }

    if (lead.message && lead.message.trim()) {
      lines.push('', 'ADDITIONAL NOTES', `  ${lead.message.trim()}`);
    }

    lines.push(
      '',
      '—',
      'This is an automated notification from the LeadTrack CRM intake form.'
    );

    const body = lines.join('\n');

    // 1. In-CRM bell notification for EVERY admin — no email is sent.
    //    One row per admin in `notifications` so each admin's bell lights up.
    const shortMsg = `New client form: ${lead.name}${lead.company ? ` (${lead.company})` : ''} — #${lead.id}`;
    try {
      const admins = queryAll<{ id: number }>(
        `SELECT id FROM users WHERE role = 'admin' ORDER BY id ASC`
      );
      for (const admin of admins) {
        try {
          runQuery(
            `INSERT INTO notifications (user_id, lead_id, message, is_read, created_at)
             VALUES (?, ?, ?, 0, datetime('now'))`,
            [admin.id, lead.id, shortMsg]
          );
        } catch {
          // One admin's bell failing must not block the others.
        }
      }
    } catch {
      // Notification lookup failing must never block form submission.
    }

    // 2. Audit trail in the CRM Outbox (status 'crm only' — never emailed).
    runQuery(
      `INSERT INTO email_logs (lead_id, workflow_id, recipient_email, recipient_name, subject, body, status, sent_at)
       VALUES (?, NULL, ?, ?, ?, ?, ?, datetime('now'))`,
      [lead.id, recipient, 'CEO / Admin', subject, body, 'crm only']
    );
  } catch (err) {
    console.error('Error sending admin submission notification:', err);
  }
}

// ==========================================
// COMPLAINT CHAT INVITATION EMAIL
// ==========================================
// One-click, fully server-side flow: when an employee opens a complaint chat
// and clicks "Email chat invite", the CRM fetches the client's email from
// their lead record, mints the secure client-session link, and sends this
// branded email — no copying or pasting by hand. Uses the same env-based
// SMTP/Gmail credentials as every other outbound email (never hardcoded):
// OAuth 2.0, Gmail App Password, or any SMTP provider. Without credentials
// the invite is still recorded in the `email_logs` Outbox (status
// 'outbox only') so nothing is silently lost.

export interface ComplaintInviteEmailOptions {
  /** Local numeric lead id — the email_logs foreign key. */
  leadId: number;
  clientName: string;
  clientEmail: string;
  company?: string | null;
  /** Staff member sending the invite (shown as the sender / reply-to). */
  staffName: string;
  staffEmail?: string;
  /** Absolute secure URL of THIS client's complaint chat session. */
  chatUrl: string;
}

export interface ComplaintInviteEmailResult {
  logId: number;
  /** 'sent' → delivered, 'outbox only' → no SMTP configured, 'failed' → SMTP error. */
  status: 'sent' | 'queued' | 'outbox only' | 'failed';
  subject: string;
}

/** Sender brand shown in the email. Override with BRAND_NAME in .env. */
function brandName(): string {
  return (process.env.BRAND_NAME || '').trim() || 'LeadTrack CRM';
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function firstNameOf(name: string): string {
  const trimmed = (name || '').trim();
  if (!trimmed) return 'there';
  return trimmed.split(/\s+/)[0];
}

/**
 * Pure builder for the branded complaint-chat invitation email.
 * Returns the subject plus matching plain-text and HTML bodies.
 * The HTML is table-based with inline styles so it renders consistently
 * across Gmail, Outlook, Apple Mail, and webmail clients.
 */
export function buildComplaintInviteEmail(opts: ComplaintInviteEmailOptions): {
  subject: string;
  text: string;
  html: string;
} {
  const brand = brandName();
  const first = firstNameOf(opts.clientName);
  const staff = (opts.staffName || '').trim() || 'Our team';
  const company = (opts.company || '').trim();
  const subject = `${brand}: your private complaint & support chat is ready`;
  const buttonLabel = 'Open Complaint & Support Chat';

  const text = [
    `Hi ${first},`,
    '',
    `${staff} from the ${brand} team has set up a private complaint & support chat for you${
      company ? ` for ${company}` : ''
    }.`,
    '',
    'Use the secure link below to submit a new complaint, follow up on an',
    'existing one, or discuss anything with our team — your conversations stay',
    'in one place and our replies land right back in this chat.',
    '',
    buttonLabel,
    opts.chatUrl,
    '',
    "For your security, this link is unique to your conversation. Please don't share it.",
    '',
    '—',
    `The ${brand} Team`,
    `You received this message because ${staff} shared your private support chat link.`,
  ].join('\n');

  const e = escapeHtml;
  const html = `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:0;background-color:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f1f5f9;padding:32px 12px;">
      <tr><td align="center">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background-color:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #e2e8f0;">
          <tr>
            <td style="background:linear-gradient(135deg,#4f46e5,#6d28d9);padding:24px 32px;">
              <p style="margin:0;font-size:13px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#c7d2fe;">${e(brand)}</p>
              <p style="margin:6px 0 0;font-size:20px;font-weight:700;color:#ffffff;">Complaint &amp; Support Chat</p>
            </td>
          </tr>
          <tr>
            <td style="padding:32px;">
              <h1 style="margin:0 0 16px;font-size:22px;line-height:1.3;color:#0f172a;">Hi ${e(first)}, your support chat is ready</h1>
              <p style="margin:0 0 14px;font-size:15px;line-height:1.6;color:#334155;">
                <strong>${e(staff)}</strong> from the ${e(brand)} team has set up a private
                complaint &amp; support chat for you${company ? ` for <strong>${e(company)}</strong>` : ''}.
              </p>
              <p style="margin:0 0 24px;font-size:15px;line-height:1.6;color:#334155;">
                Use the button below to submit a new complaint, follow up on an existing
                one, or discuss anything with our team — your conversations stay in one
                place and our replies land right back in this chat.
              </p>
              <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 20px;">
                <tr>
                  <td style="background-color:#4f46e5;border-radius:10px;">
                    <a href="${e(opts.chatUrl)}"
                       style="display:inline-block;padding:15px 30px;font-size:16px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:10px;">
                      ${e(buttonLabel)}
                    </a>
                  </td>
                </tr>
              </table>
              <p style="margin:0 0 6px;font-size:13px;line-height:1.6;color:#64748b;">
                Button not working? Copy and paste this secure link into your browser:
              </p>
              <p style="margin:0 0 24px;font-size:13px;line-height:1.6;color:#4f46e5;word-break:break-all;">
                <a href="${e(opts.chatUrl)}" style="color:#4f46e5;">${e(opts.chatUrl)}</a>
              </p>
              <p style="margin:0;padding:12px 14px;background-color:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;font-size:12.5px;line-height:1.6;color:#64748b;">
                🔒 For your security, this link is unique to your conversation. Please don&rsquo;t share it.
              </p>
            </td>
          </tr>
          <tr>
            <td style="padding:20px 32px 28px;border-top:1px solid #e2e8f0;">
              <p style="margin:0;font-size:13px;color:#94a3b8;">
                — The ${e(brand)} Team<br/>
                <span style="font-size:12px;">You received this message because ${e(staff)} shared your private support chat link.</span>
              </p>
            </td>
          </tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`;

  return { subject, text, html };
}

/**
 * Sends the branded complaint-chat invitation to the client's CRM email
 * address. Records the email in `email_logs` FIRST (the Email Workflows
 * Outbox always shows it), then attempts real SMTP delivery when credentials
 * are configured. Never throws — the caller always receives a status it can
 * show to the employee.
 */
export async function sendComplaintInviteEmail(
  opts: ComplaintInviteEmailOptions
): Promise<ComplaintInviteEmailResult> {
  const built = buildComplaintInviteEmail(opts);
  const smtp = getSmtpConfig();
  const logRes = runQuery(
    `INSERT INTO email_logs (lead_id, workflow_id, recipient_email, recipient_name, subject, body, status, sent_at)
     VALUES (?, NULL, ?, ?, ?, ?, ?, datetime('now'))`,
    [
      opts.leadId,
      opts.clientEmail,
      (opts.clientName || '').trim() || 'Client',
      built.subject,
      built.text,
      smtp ? 'queued' : 'outbox only',
    ]
  );
  const logId = Number(logRes.lastInsertRowid);

  if (!smtp) {
    return { logId, status: 'outbox only', subject: built.subject };
  }

  try {
    await getTransporter(smtp).sendMail({
      from: `"${brandName()}" <${smtp.user}>`,
      to: opts.clientEmail,
      // Lets the client hit "Reply" to answer their handler directly.
      replyTo:
        opts.staffEmail && opts.staffEmail.includes('@') ? opts.staffEmail : undefined,
      subject: built.subject,
      text: built.text,
      html: built.html,
    });
    runQuery(`UPDATE email_logs SET status = 'sent' WHERE id = ?`, [logId]);
    return { logId, status: 'sent', subject: built.subject };
  } catch (err) {
    console.error('Complaint chat invite email failed to send:', err);
    try {
      runQuery(`UPDATE email_logs SET status = 'failed' WHERE id = ?`, [logId]);
    } catch {
      // Outbox bookkeeping must never throw into the request path.
    }
    return { logId, status: 'failed', subject: built.subject };
  }
}
