-- Centralized notification system.
--
-- Adds two columns the notification bell needs:
--   task_id      — lets a notification about a task link straight to it. lead_id
--                  and meeting_id already exist and cover those two cases.
--   dedupe_key   — a stable identifier for "this exact event", so a retried
--                  request, a second reminder sweep or a reconnect cannot
--                  produce a second copy of the same notification.
--
-- Both are nullable and both indexes are either partial or plain, so this
-- migration is safe to run against a table that already holds rows: every
-- existing row has dedupe_key NULL, and a partial unique index ignores NULLs.
ALTER TABLE public.notifications ADD COLUMN IF NOT EXISTS task_id uuid;
ALTER TABLE public.notifications ADD COLUMN IF NOT EXISTS dedupe_key text;

CREATE UNIQUE INDEX IF NOT EXISTS idx_notif_dedupe
  ON public.notifications(user_id, dedupe_key)
  WHERE dedupe_key IS NOT NULL;

-- The bell reads WHERE user_id = ? ORDER BY created_at DESC and counts unread,
-- so both directions of that query want an index.
CREATE INDEX IF NOT EXISTS idx_notif_unread
  ON public.notifications(user_id, is_read, created_at DESC);
