# AGENTS.md

## Supabase backend (replaces InsForge)

This project stores its structured data in [Supabase](https://supabase.com) Postgres (transaction pooler on port 6543). The former InsForge backend has been fully replaced: migrations, seed, and the complete CRM dataset now live in Supabase.

- **Connection:** `SUPABASE_DATABASE_URL` in `.env` (see `.env.example`). Never hardcode or commit credentials.
- **Commands:**
  - `npm run db:migrate` — applies `migrations/*.sql` in filename order (tracked in `schema_migrations`).
  - `npm run db:import` — imports every table of the local `crm.sqlite` into Supabase (uuid crosswalks preserve all foreign keys). `--keep` skips the wipe.
  - `npm run db:seed` — optional sample-data seed (`--keep` to append). Replaces business data — prefer `db:import` for real data.
- **Schema (public):** `users` (staff directory, 1:1 to `auth.users` via `auth_user_id`, keeps `password_hash`), `clients` (formerly SQLite `leads`), `companies`, `contacts`, `tasks`, `activity_log`, `notifications`, `meetings` + `meeting_participants` + `meeting_reminders`, `lead_co_assignments`, `assignment_rules`, `email_workflows`/`email_logs`, `proposals`, `lead_suppressions`, Google Sheets sync (`sheets_sync_config`/`sheets_sync_logs`/`sheets_buffer`), `automation_rules`/`automation_logs`, intake form config (`client_form_fields`, `website_checklist`, `website_type_assignments`, `lead_requirements`), plus the `client_assignments` view.
- **Key patterns:**
  - Primary keys are `uuid` (except `website_checklist.id`, which stays `integer` because it is referenced as data); timestamps are `timestamptz`.
  - Client ownership: `clients.assigned_to -> users(id)` (staff directory, not raw auth uuids); other ownership columns reference `auth.users(id)`.
  - Identity lives in `auth.users` (GoTrue). Import/seed scripts bootstrap those rows; real sign-ups fill them via Supabase Auth.
  - RLS is enabled on every public table: staff (`authenticated`) full CRUD, `anon` only `INSERT` on `clients` (public intake form).
  - Database inserts in scripts are multi-row and parameterized; scripts run in one transaction and are re-runnable.
  - The Express app (`server.ts`) still serves from local `crm.sqlite` (sql.js); `npm run db:import` pushes that data to Supabase.

## Notifications

`public.notifications` is the source of truth, not the local sqlite: on a serverless host the local database dies with the instance, so every notification is **written through to Supabase and read back** (same pattern as `tasksSync.ts` / `meetingsSync.ts`).

- **Write path:** `notifyUsers()` in `server/notifications.ts` is the only way to create a notification — do not `INSERT` into the table directly. It inserts locally, mirrors to Supabase, and logs back the remote uuid.
- **Never fail the caller:** a notification failure must not break the operation that produced it. `performMirror` degrades instead of erroring — FK violation → retry with NULL links; `idx_notif_dedupe` violation → retry with NULL `dedupe_key`. Losing a link is survivable; losing the notification is not.
- **Dedupe:** partial unique index on `(user_id, dedupe_key)`. Person-triggered transitions use a minute-bucketed `recentKey()` (so reassigning a lead away and back still notifies); sweep-generated reminders use stable keys (so they cannot fire twice).
- **Reminders:** backend-scheduled only — never browser timers. `runReminderSweep()` sends meeting reminders 15 minutes before (`meeting_reminders`) and task deadline reminders (`TASK_DEADLINE_REMINDER_DAYS`, default `[1, 0]`). Exposed as `POST /api/internal/reminder-sweep`, guarded by `CRON_SECRET`; also swept opportunistically (throttled to 60s) on `GET /api/notifications`, so any open session delivers a due reminder within ~60s.
- **Host scheduling:** Vercel Hobby only allows a daily cron, so `vercel.json` runs `0 2 * * *` as a backstop. Minute-level needs Vercel Pro or a real cron/GitHub Action calling the endpoint — the endpoint itself is host-agnostic.

## Quick sign-in (opt-in)

The login page can show a "Sign in as" picker of live staff accounts. It replaced a hardcoded `DEMO_ACCOUNTS` list (removed in `bdee917`) that went stale on every hire and shipped every password to the browser.

- **Off by default.** Both routes answer `404` unless `QUICK_LOGIN_PIN` is set (min 4 characters) in the environment, and nothing about the staff list is reachable without a token in that state.
- `GET /api/auth/staff-directory` → `[{ name, email, role }]` only — no ids, no hashes, no PIN.
- `POST /api/auth/quick-login` `{ email, pin }` → a normal session. Constant-time PIN comparison, rate limited to 5 failures per 15 minutes per IP (successes clear the count), and logged loudly.
- **This is a password-less door by design.** Set the PIN for demos and internal testing; unset it before any deployment that faces customers.

## InsForge skills (legacy)

The InsForge skills (`insforge`, `insforge-cli`, `insforge-debug`, `insforge-integrations`) may still be installed, but this project no longer targets InsForge — use them only if you explicitly need to interact with the legacy InsForge project (`https://tt6gtki8.ap-southeast.insforge.app`). For all new work, use Supabase (direct SQL via `scripts/migrate.mjs` / `scripts/import-sqlite-to-supabase.mjs`, or the Supabase dashboard/CLI).

