/**
 * Date/time helpers for the scheduling subsystem.
 *
 * Meeting times are stored as plain local wall-clock strings (YYYY-MM-DD +
 * HH:MM) so the calendar always renders exactly what the admin typed, with no
 * timezone drift. Reminder deadlines are derived from those same strings and
 * compared against SQLite's `datetime('now')`, which is UTC.
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export function isValidDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const probe = new Date(y, m - 1, d);
  return probe.getFullYear() === y && probe.getMonth() === m - 1 && probe.getDate() === d;
}

export function isValidTime(value: unknown): value is string {
  return typeof value === 'string' && TIME_RE.test(value);
}

/** Builds the 'YYYY-MM-DD HH:MM:SS' UTC stamp that SQLite datetime() produces. */
export function toUtcStamp(date: Date): string {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

/** The current UTC stamp, matching the storage/comparison format. */
export function nowUtcStamp(): string {
  return toUtcStamp(new Date());
}

/**
 * Converts a local wall-clock meeting date/time into the UTC stamp used for the
 * reminder deadline. Building the Date from its parts makes this the inverse of
 * what the browser submitted, so a 18:00 meeting yields a 17:00 local reminder.
 */
export function computeReminderAt(
  meetingDate: string,
  startTime: string,
  offsetMinutes: number
): string {
  const [y, m, d] = meetingDate.split('-').map(Number);
  const [hh, mm] = startTime.split(':').map(Number);
  const local = new Date(y, m - 1, d, hh, mm, 0, 0);
  return toUtcStamp(new Date(local.getTime() - offsetMinutes * 60_000));
}

/** Local YYYY-MM-DD for "today" — used by the daily calendar views. */
export function todayLocalIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function shiftIsoDate(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const shifted = new Date(y, m - 1, d + days);
  const sy = shifted.getFullYear();
  const sm = String(shifted.getMonth() + 1).padStart(2, '0');
  const sd = String(shifted.getDate()).padStart(2, '0');
  return `${sy}-${sm}-${sd}`;
}

/** The current UTC time rendered as a local HH:MM, for defaulting time inputs. */
export function currentLocalTimeHHMM(): string {
  const now = new Date();
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
}

/** Renders HH:MM as a friendly 12-hour label, e.g. "6:00 PM". */
export function formatTimeLabel(time: string | null | undefined): string {
  if (!isValidTime(time)) return time || '';
  const [hh, mm] = time.split(':').map(Number);
  const suffix = hh >= 12 ? 'PM' : 'AM';
  const hour12 = hh % 12 === 0 ? 12 : hh % 12;
  return `${hour12}:${String(mm).padStart(2, '0')} ${suffix}`;
}

/** e.g. "Fri, Oct 2" from a YYYY-MM-DD string. */
export function formatDayLabel(isoDate: string): string {
  if (!isValidDate(isoDate)) return isoDate;
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
}

/**
 * Renders the local wall-clock time of a stored UTC stamp.
 *
 * Reminders are persisted in UTC (so they can be compared against
 * `datetime('now')`), but the admin and employee must see their own local time:
 * a 6:00 PM meeting must read as a 5:00 PM reminder, not 1:00 PM.
 */
export function formatUtcStampAsLocalTime(utcStamp: string): string {
  const parsed = new Date(`${utcStamp.replace(' ', 'T')}Z`);
  if (Number.isNaN(parsed.getTime())) return utcStamp;
  return formatTimeLabel(
    `${String(parsed.getHours()).padStart(2, '0')}:${String(parsed.getMinutes()).padStart(2, '0')}`
  );
}

/**
 * The reminder moment as a user-facing label, e.g. "Fri, Oct 2 at 5:00 PM" for a
 * 6:00 PM meeting on Oct 2.
 */
export function formatReminderLabel(meetingDate: string, reminderUtcStamp: string): string {
  return `${formatDayLabel(meetingDate)} at ${formatUtcStampAsLocalTime(reminderUtcStamp)}`;
}

/** e.g. "Fri, Oct 2 at 6:00 PM". */
export function formatStampLabel(isoDate: string, time: string | null | undefined): string {
  const dayLabel = formatDayLabel(isoDate);
  return time ? `${dayLabel} at ${formatTimeLabel(time)}` : dayLabel;
}

/**
 * Clamps the reminder offset to a sane range, defaulting to 15 minutes.
 *
 * 15 is the default because it is the offset people actually act on: enough
 * notice to open the meeting, not so much that it is dismissed as noise. It is
 * only a fallback — any offset a user has chosen is preserved exactly.
 */
export function normalizeReminderOffset(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 15;
  return Math.min(Math.round(n), 7 * 24 * 60);
}

export function normalizeReminderOffsets(value: unknown, fallback?: unknown): number[] {
  const values = Array.isArray(value) ? value : [fallback ?? 15];
  return [...new Set(values.map(normalizeReminderOffset))].sort((a, b) => b - a);
}

export function formatReminderOffsets(offsets: number[]): string {
  return offsets.map((minutes) => {
    if (minutes === 0) return 'at meeting time';
    if (minutes % 1440 === 0) {
      const days = minutes / 1440;
      return `${days} day${days === 1 ? '' : 's'} before`;
    }
    if (minutes % 60 === 0) {
      const hours = minutes / 60;
      return `${hours} hour${hours === 1 ? '' : 's'} before`;
    }
    return `${minutes} minutes before`;
  }).join(', ');
}

/** Parses "6 PM" / "18:00" / "6:30 pm" into a 24h HH:MM string, or null. */
export function parseTimeFromText(text: string): string | null {
  const raw = text.trim().toLowerCase();
  const match = raw.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/);
  if (!match) return null;

  let hour = Number(match[1]);
  const minute = match[2] ? Number(match[2]) : 0;
  const meridiem = match[3];

  if (meridiem === 'pm' && hour < 12) hour += 12;
  if (meridiem === 'am' && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return null;

  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}
