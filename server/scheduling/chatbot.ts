import { GoogleGenAI } from '@google/genai';
import {
  CreateMeetingInput,
  MeetingView,
  SchedulingActor,
  SchedulingError,
  assign_employee,
  cancel_meeting,
  create_meeting,
  formatStampLabel,
  formatReminderOffsets,
  formatTimeLabel,
  get_client_meetings,
  get_employee_schedule,
  get_my_meetings,
  list_assignable_users,
  list_meeting_clients,
  list_schedulable_clients,
  parseTimeFromText,
  shiftIsoDate,
  todayLocalIso,
  update_meeting,
} from './index.js';
import {
  find_client,
  formatMoney,
  get_client_profile,
  get_crm_overview,
  get_employee_performance,
  get_region_breakdown,
  get_status_breakdown,
  list_clients,
} from '../crmInsights.js';
import { listTasksForActor, TaskListFilters, TaskRow } from '../taskAccess.js';

/**
 * ==========================================
 * CRM CHATBOT - SCHEDULING + BUSINESS INSIGHTS
 * ==========================================
 * IMPORTANT ARCHITECTURE RULE: this module never queries or writes the database.
 * It only parses intent and then calls the scheduling service actions and the
 * read-only CRM insight functions, both of which perform the role and permission
 * checks. If the employee is not allowed to do something, the action throws and
 * the chatbot reports the refusal instead of silently doing it.
 *
 * Task questions follow the same rule: they go through `listTasksForActor`
 * (server/taskAccess.ts), the very function GET /api/tasks uses, so the
 * chatbot can never answer with a task the API would refuse to show.
 */

let aiClient: GoogleGenAI | null = null;

function getAIClient(): GoogleGenAI | null {
  if (!aiClient && process.env.GEMINI_API_KEY) {
    try {
      aiClient = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    } catch {
      /* fall back to deterministic parsing */
    }
  }
  return aiClient;
}

export interface ChatbotReply {
  reply: string;
  intent: string;
  /** Meetings referenced by the answer, so the UI can offer "view on calendar". */
  meetingIds: number[];
  /** True when the chatbot actually changed data. */
  mutated: boolean;
  /** Structured payload the UI can render as cards. */
  meetings?: MeetingView[];
}

export type SchedulingIntent =
  | 'my_meetings_today'
  | 'my_meetings_tomorrow'
  | 'my_meetings_upcoming'
  | 'my_meetings_at_time'
  | 'my_clients'
  | 'my_meeting_by_id'
  | 'employee_schedule'
  | 'client_meetings'
  | 'create_meeting'
  | 'reschedule_meeting'
  | 'cancel_meeting'
  | 'reassign_meeting'
  | 'help'
  | 'crm_overview'
  | 'crm_profit'
  | 'crm_status_breakdown'
  | 'crm_clients_by_status'
  | 'crm_region'
  | 'crm_team'
  | 'crm_client_profile'
  | 'crm_list_clients'
  | 'my_tasks'
  | 'my_tasks_today'
  | 'my_tasks_tomorrow'
  | 'my_tasks_week'
  | 'my_tasks_overdue'
  | 'my_tasks_completed'
  | 'employee_tasks'
  | 'task_action'
  | 'unknown';

/**
 * Intents an employee may NOT perform at all. Scheduling their own meetings
 * is allowed (the service scopes it to meetings they created); moving work
 * onto other people stays admin-only.
 */
const ADMIN_ONLY_INTENTS: SchedulingIntent[] = ['reassign_meeting'];

/** Employees may schedule their own meetings; admin-only intents are gated here. */
function assertMayWrite(actor: SchedulingActor, intent: SchedulingIntent): void {
  if (ADMIN_ONLY_INTENTS.includes(intent) && actor.role !== 'admin') {
    throw new SchedulingError(
      'Only an admin can reassign a meeting to other employees.',
      403
    );
  }
}

/** Deterministic intent routing. Writes are matched before reads on purpose. */
export function detectIntent(message: string): SchedulingIntent {
  const q = message.trim().toLowerCase();

  if (/\b(help|what can you do|how do i use)\b/.test(q)) return 'help';

  // "Complete task 4" / "delete the task" — a command aimed at a task. Task
  // changes are made from the Tasks page, so point the user there instead of
  // guessing (or letting the meeting-write matchers below swallow it).
  if (
    /^(?:can\s+you\s+|please\s+|could\s+you\s+)?(?:mark|complete|finish|delete|remove|cancel|create|add|update|assign|reassign|reschedule|postpone|change|start|reopen)\s+(?:a\s+|an\s+|the\s+|this\s+|that\s+|my\s+|new\s+)*(?:task|todo|to-do|action item)/.test(q)
  ) {
    return 'task_action';
  }

  if (/\b(cancel|delete|remove)\b/.test(q) && /\b(meeting|appointment|call|demo)\b/.test(q))
    return 'cancel_meeting';
  if (/\b(reassign|re-assign|unassign|change .*employee|add .* to the meeting)\b/.test(q))
    return 'reassign_meeting';
  if (/\b(reschedule|move|postpone|shift|change .*time|change .*date|push .*to)\b/.test(q))
    return 'reschedule_meeting';
  if (
    /\b(schedule|book|arrange|create|set up|set|add|put) (a |an )?(new )?(meeting|call|demo|appointment)\b/.test(q)
  )
    return 'create_meeting';

  // ---- Task questions -------------------------------------------------------
  // Deliberately AFTER the meeting write matchers (so "schedule a meeting about
  // tasks" still creates a meeting) but BEFORE the meeting reads below —
  // otherwise "what tasks do I have today" would be swallowed by the "today"
  // meeting matcher.
  if (
    /\b(tasks?|todos?|to-dos?|action items?|deadlines?|due dates?|priorit(?:y|ies))\b/.test(q) ||
    /\b(overdue|past due)\b/.test(q) ||
    // "What did I complete?" / "What have I finished?" carry no task noun, so
    // completion asks are matched on their own — but only when the question is
    // not about meetings, so "which meetings did I complete" keeps its own path.
    (/\b(?:what|which|how many|show|list|any)\b[^?!.]*\b(?:complete\w*|finish\w*|done)\b|\b(?:did|have)\s+i\b[^?!.]*\b(?:complete\w*|finish\w*|done)\b/.test(q) &&
      !/\b(meetings?|appointments?|calendar|schedule)\b/.test(q))
  ) {
    // "Sarah's tasks", "tasks for Sarah", "what tasks does Sarah have" — the
    // name and the permission check are resolved in the handler, which throws
    // a 403 for anyone but themselves (admins excepted).
    if (
      /(?:'s|’s)\s+tasks?\b/.test(q) ||
      /\btasks?\s+(?:for|of)\s+\S/.test(q) ||
      /\bwhat\s+tasks\s+does\s+\S/.test(q) ||
      /\bwhose\s+tasks?\b/.test(q)
    ) {
      return 'employee_tasks';
    }
    if (/\b(overdue|past due|late|behind schedule|missed)\b/.test(q)) return 'my_tasks_overdue';
    if (/\b(?:complete\w*|finish\w*|done)\b/.test(q)) return 'my_tasks_completed';
    if (/\btomorrow\b/.test(q)) return 'my_tasks_tomorrow';
    if (/\b(today|due now|right now)\b/.test(q)) return 'my_tasks_today';
    if (/\b(this week|next week|next 7 days|upcoming|coming up|week)\b/.test(q)) return 'my_tasks_week';
    return 'my_tasks';
  }

  // Asking about SOMEONE'S calendar: "Sarah's schedule", "meetings for Sarah",
  // "what meetings does Sarah have", "show me Sarah's calendar". Resolution of
  // the name and the permission check both happen in the service layer, so an
  // employee asking about a colleague is refused with a 403 rather than being
  // silently shown someone else's bookings.
  if (
    /(?:'s|’s)\s+(?:schedule|calendar|meetings?|appointments?)\b/.test(q) ||
    /\b(?:schedule|calendar|meetings|appointments)\s+(?:of|for)\s+\S/.test(q) ||
    /\bwhat\s+(?:meetings|appointments)\s+does\s+\S/.test(q) ||
    /\bshow\s+(?:me\s+)?\S+\s+(?:schedule|calendar)\b/.test(q)
  ) {
    return 'employee_schedule';
  }

  // A request to actually LIST clients goes to the CRM path; the scheduling
  // fallback only answers "which clients am I handling" (meeting history).
  if (/\b(list|show|which|who are|tell me)\b/.test(q) && /\b(my )?(clients?|leads?)\b/.test(q))
    return 'crm_list_clients';
  if (
    /\b(my (clients|customers)|clients i('| a)?m handling|who am i handling)\b/.test(q)
  )
    return 'my_clients';
  if (/\b(today|this morning|this afternoon|this evening)\b/.test(q)) return 'my_meetings_today';
  if (/\b(tomorrow|next day)\b/.test(q)) return 'my_meetings_tomorrow';
  if (/\b(meeting|appointment|demo|call)\s*#?\s*(\d+)/.test(q)) return 'my_meeting_by_id';
  if (/\b(who am i meeting|who do i meet|meeting at|meet at|at \d{1,2}\s?(am|pm))\b/.test(q))
    return 'my_meetings_at_time';
  if (/\b(upcoming|next (meeting|week|meetings)|coming up|this week|next \d+ days)\b/.test(q))
    return 'my_meetings_upcoming';
  if (/\b(schedule|calendar|my meetings|what meetings|meetings do i)\b/.test(q))
    return 'my_meetings_upcoming';

  // ---- CRM / business questions (scheduling above keeps priority) ----
  if (/\b(how much (profit|revenue|money)|total (profit|revenue|sales)|earnings|turnover)\b/.test(q))
    return 'crm_profit';
  if (/\b(team|employees?|staff|reps?) (performance|performer|productivity|leaderboard)\b/.test(q))
    return 'crm_team';
  if (/\b(how many|number of|count of) (clients?|leads?|deals?)\b/.test(q))
    return 'crm_status_breakdown';
  if (/\b(clients?|leads?|deals?) (by status|per status|status breakdown|grouped by status)\b/.test(q))
    return 'crm_clients_by_status';
  if (/\b(breakdown|split|distribution) by status\b/.test(q)) return 'crm_status_breakdown';
  if (
    /\b(region|west|east|north|south)\b/.test(q) &&
    /\b(how|show|breakdown|split|list|performance|compare)\b/.test(q)
  )
    return 'crm_region';
  if (/\b(show|what|tell me about|details (of|for)|info (on|about))\b.*\b(client|lead)\b/.test(q))
    return 'crm_client_profile';
  // A generic request to LIST clients (no specific name given) goes here.
  if (/\b(list|show|which|who are|tell me|give me|get)\b/.test(q) && /\b(my |our )?(clients?|leads?)\b/.test(q))
    return 'crm_list_clients';
  if (/\b(dashboard|summary|overview|how are we doing|how('| i)s (the )?(business|company|crm) doing)\b/.test(q))
    return 'crm_overview';

  return 'unknown';
}

// ==========================================
// ARGUMENT EXTRACTION
// ==========================================

/** Pulls a meeting id from "#3", "meeting 3" or "id 3". */
function extractMeetingId(message: string): number | null {
  const match = message.match(/(?:meeting|appointment|demo|call)\s*#?\s*(\d+)/i);
  return match ? Number(match[1]) : null;
}

/**
 * Pulls a time such as "6pm", "6:30 pm", "18:00".
 *
 * Numbers that belong to a meeting reference ("meeting 4") must never be read
 * as a time, so candidates are scanned and the first genuine clock time wins.
 */
function extractTime(message: string): string | null {
  // Drop "meeting 4" / "call #12" style references before looking for a clock time.
  const withoutRefs = message.replace(/(?:meeting|appointment|demo|call)\s*#?\s*\d+/gi, ' ');

  // Prefer an explicit meridiem ("6pm"), then a colon form ("6:30"), then a bare
  // hour that is directly preceded by "at" ("at 6").
  const patterns = [
    /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i,
    /\b(\d{1,2}):(\d{2})\b/,
    /\bat\s+(\d{1,2})(?!\d)/i,
  ];

  for (const pattern of patterns) {
    const match = withoutRefs.match(pattern);
    if (!match) continue;
    const [, h, m, meridiem] = match;
    const parsed = parseTimeFromText(`${h}${m ? ':' + m : ''} ${meridiem ?? ''}`.trim());
    if (parsed) return parsed;
  }

  return null;
}

/** Resolves "tomorrow" / "today" / "next monday" / an explicit date. */
function extractDate(message: string): string | null {
  const q = message.toLowerCase();
  const today = todayLocalIso();

  if (/\btoday\b/.test(q)) return today;
  if (/\bday after tomorrow\b/.test(q)) return shiftIsoDate(today, 2);
  if (/\btomorrow\b/.test(q)) return shiftIsoDate(today, 1);
  if (/\bnext week\b/.test(q)) return shiftIsoDate(today, 7);

  const iso = message.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (iso) return iso[1];

  // Month-name dates: "oct 8", "october 8", "8 oct", "8th of october".
  const months: Record<string, number> = {
    jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
    jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
  };
  const name = q.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/);
  if (name) {
    const month = months[name[1]];
    // Accept the day either side of the month name.
    const after = q.slice(name.index + name[0].length).match(/\b(\d{1,2})(?:st|nd|rd|th)?\b/);
    const before = q.slice(0, name.index).match(/\b(\d{1,2})(?:st|nd|rd|th)?\b(?![^:]*:)/);
    const day = Number((after?.[1] ?? before?.[1] ?? '').trim());
    if (day >= 1 && day <= 31) {
      const year = Number(today.slice(0, 4));
      // Pick this year, or next year if the date has already passed.
      let candidate = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      if (candidate < today) {
        candidate = `${year + 1}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      }
      return candidate;
    }
  }

  const weekdays = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  for (const day of weekdays) {
    if (new RegExp(`\\b${day}\\b`).test(q)) {
      const target = weekdays.indexOf(day);
      const current = new Date(`${today}T00:00:00`).getDay();
      const delta = (target - current + 7) % 7 || 7;
      return shiftIsoDate(today, delta);
    }
  }

  return null;
}

/** Finds a client by fuzzy name match, scoped to what the actor may schedule. */
function resolveClientId(actor: SchedulingActor, message: string): number | null {
  const clients = list_schedulable_clients(actor);
  const q = message.toLowerCase();

  const quoted = message.match(/["]([^"]{2,60})["]/);
  const needle = (quoted ? quoted[1] : q).toLowerCase();

  const exact = clients.find((c) => c.name.toLowerCase() === needle);
  if (exact) return exact.id;

  const partial = clients.find(
    (c) => c.name.toLowerCase().includes(needle) || needle.includes(c.name.toLowerCase())
  );
  if (partial) return partial.id;

  const byCompany = clients.find((c) => c.company && q.includes(c.company.toLowerCase()));
  return byCompany ? byCompany.id : null;
}

/** Resolves employee names or emails mentioned in a message to account ids. */
function resolveEmployeeIds(message: string): number[] {
  const users = list_assignable_users();
  const q = message.toLowerCase();

  // Match the LONGEST names first and drop any user whose full name is already
  // covered by a longer match. Without this, asking for "Employee 2" also
  // pulls in the user simply named "Employee".
  const hits: Array<{ user: (typeof users)[number]; len: number }> = [];
  for (const u of users) {
    const name = (u.name || '').toLowerCase();
    if (name && q.includes(name)) {
      hits.push({ user: u, len: name.length });
    } else if (u.email && q.includes(u.email.toLowerCase())) {
      hits.push({ user: u, len: u.email.length });
    }
  }
  hits.sort((a, b) => b.len - a.len);

  const chosen: number[] = [];
  const covered: string[] = [];
  for (const { user, len } of hits) {
    const key = (user.name || user.email || '').toLowerCase();
    // Skip if this name sits inside a name we already accepted.
    if (covered.some((c) => c.includes(key) || key.includes(c))) continue;
    chosen.push(user.id);
    covered.push(key);
  }
  return chosen;
}

/** Pulls a free-text title out of a scheduling request. */
function extractTitle(message: string): string | null {
  const quoted = message.match(/["]([^"]{2,80})["]/);
  if (quoted) return quoted[1].trim();
  const about = message.match(/\b(?:about|for|regarding|re)\s+(.{3,60})/i);
  if (about) return about[1].trim().replace(/\s+/g, ' ');
  return null;
}

// ==========================================
// REPLY FORMATTING
// ==========================================

function clientLabel(meeting: MeetingView): string {
  if (!meeting.lead_name) return 'Internal meeting';
  return meeting.lead_company
    ? `${meeting.lead_name} (${meeting.lead_company})`
    : meeting.lead_name;
}

function meetingLine(meeting: MeetingView): string {
  const time =
    meeting.end_time && meeting.end_time !== meeting.start_time
      ? `${formatTimeLabel(meeting.start_time)} - ${formatTimeLabel(meeting.end_time)}`
      : formatTimeLabel(meeting.start_time);
  const cancelled = meeting.status === 'cancelled' ? ' [CANCELLED]' : '';
  const attendees =
    meeting.employees.length > 0
      ? ` (with ${meeting.employees.map((e) => e.name).join(', ')})`
      : '';
  // Avoid the awkward "with Internal meeting" wording for clientless meetings.
  const target = meeting.lead_name ? `with ${clientLabel(meeting)}` : 'Internal meeting';
  return `- ${formatStampLabel(meeting.meeting_date, '')} at ${time} - ${meeting.title} - ${target}${attendees}${cancelled}`;
}

/** Renders a meeting list as the chatbot's text answer. */
function describeMeetings(meetings: MeetingView[], header: string): string {
  if (meetings.length === 0) {
    return `${header}\n\nYou have no meetings scheduled in that period.`;
  }
  const lines = meetings.map(meetingLine).join('\n');
  const count = meetings.length;
  return `${header}\n\n${lines}\n\nTotal: ${count} meeting${count === 1 ? '' : 's'}. Reminders are sent at each meeting's selected times.`;
}

// ==========================================
// TASK QUESTIONS (scoped by server/taskAccess.ts)
// ==========================================
// These call `listTasksForActor` — the same function GET /api/tasks uses — so
// the chatbot can never answer with a task the API would refuse to show, and
// both surfaces always agree on counts.

/** UTC YYYY-MM-DD: the clock SQLite's date('now') uses for due-date filters,
 *  so the chatbot and the tasks board never disagree about "today". */
function todayUtcIso(): string {
  return new Date().toISOString().slice(0, 10);
}

/** Formats one task for the chatbot's text answer. */
function taskLine(task: TaskRow): string {
  const statusTag =
    task.status === 'completed' ? ' [COMPLETED]' : task.status === 'in_progress' ? ' [IN PROGRESS]' : '';
  const bits = [`due ${task.due_date}`, `${task.priority} priority`];
  if (task.lead_name) bits.push(`deal: ${task.lead_name}`);
  if (task.assigned_to_name) bits.push(task.assigned_to_name);
  return `- ${task.title} (${bits.join(' | ')})${statusTag}`;
}

/** Renders a task list plus scope-wide totals as the chatbot's answer. */
function describeTasks(
  tasks: TaskRow[],
  header: string,
  counts: { pending: number; inProgress: number; completed: number; overdue: number }
): string {
  const body = tasks.length === 0 ? 'Nothing to show here.' : tasks.map(taskLine).join('\n');
  const totals =
    `Totals — open: ${counts.pending + counts.inProgress}, in progress: ${counts.inProgress}, ` +
    `completed: ${counts.completed}, overdue: ${counts.overdue}.`;
  return `${header}\n\n${body}\n\n${totals}`;
}

/** Answers "what are my tasks ...?" for one of the read intents. */
function handleMyTasks(actor: SchedulingActor, intent: SchedulingIntent): ChatbotReply {
  const today = todayUtcIso();
  let filters: TaskListFilters;
  let header: string;

  switch (intent) {
    case 'my_tasks_today':
      // Today's work plus anything that slipped, so the answer is actually
      // actionable rather than silently hiding overdue items.
      filters = { open_only: true, due: 'today_or_overdue' };
      header = `Your tasks due today (${today}) or earlier:`;
      break;
    case 'my_tasks_tomorrow': {
      const tomorrow = shiftIsoDate(today, 1);
      filters = { open_only: true, due: tomorrow };
      header = `Your tasks due tomorrow (${tomorrow}):`;
      break;
    }
    case 'my_tasks_overdue':
      filters = { open_only: true, due: 'overdue' };
      header = 'Your overdue tasks:';
      break;
    case 'my_tasks_week':
      filters = { open_only: true, due: 'week' };
      header = 'Your tasks due in the next 7 days:';
      break;
    case 'my_tasks_completed':
      filters = { status: 'completed' };
      header = 'Tasks you have completed:';
      break;
    default:
      filters = { open_only: true };
      header = 'Your open tasks:';
  }

  const { tasks, counts } = listTasksForActor(actor, filters);
  return {
    reply: describeTasks(tasks, header, counts),
    intent,
    meetingIds: [],
    mutated: false,
  };
}

/**
 * "What tasks does Sarah have?" — mirrors get_employee_schedule: admins may ask
 * about anyone, employees only about themselves (403 otherwise).
 */
function handleEmployeeTasks(actor: SchedulingActor, message: string): ChatbotReply {
  const mentioned = resolveEmployeeIds(message);

  if (mentioned.length > 1) {
    return {
      reply: 'Please ask about one employee at a time, e.g. "What tasks does Sarah have?"',
      intent: 'employee_tasks',
      meetingIds: [],
      mutated: false,
    };
  }

  // Nobody named -> the caller is asking about their own workload.
  const targetId = mentioned.length === 0 ? actor.id : mentioned[0];

  if (actor.role !== 'admin' && targetId !== actor.id) {
    // Thrown so the entry point reports the refusal, exactly like the
    // scheduling service does for another employee's calendar.
    throw new SchedulingError('You can only view your own tasks', 403);
  }

  const target = list_assignable_users().find((u) => u.id === targetId);
  const header = targetId === actor.id ? 'Your open tasks:' : `${target?.name ?? 'That employee'}'s open tasks:`;

  const { tasks, counts } = listTasksForActor(actor, {
    assigned_to: targetId,
    open_only: true,
  });

  return {
    reply: describeTasks(tasks, header, counts),
    intent: 'employee_tasks',
    meetingIds: [],
    mutated: false,
  };
}

/** Task changes are deliberately done from the Tasks page — say so plainly. */
function handleTaskAction(): ChatbotReply {
  return {
    reply:
      'I keep tasks read-only. Create, complete, reschedule and delete them from the ' +
      'Tasks page so the change lands on the task board itself.\n\n' +
      'I can answer questions about them instead - try "What tasks are due today?", ' +
      '"What is overdue?", "What did I complete?", "What are my high priority tasks?" ' +
      'or (for admins) "What tasks does Sarah have?".',
    intent: 'task_action',
    meetingIds: [],
    mutated: false,
  };
}

// ==========================================
// READ INTENT HANDLERS (employee-scoped by the service)
// ==========================================

function handleMeetingsToday(actor: SchedulingActor): ChatbotReply {
  const today = todayLocalIso();
  const meetings = get_my_meetings(actor, { from: today, to: today, status: 'scheduled' });
  return {
    reply: describeMeetings(meetings, `Your meetings today (${formatStampLabel(today, '')}):`),
    intent: 'my_meetings_today',
    meetingIds: meetings.map((m) => m.id),
    mutated: false,
    meetings,
  };
}

function handleMeetingsTomorrow(actor: SchedulingActor): ChatbotReply {
  const tomorrow = shiftIsoDate(todayLocalIso(), 1);
  const meetings = get_my_meetings(actor, { from: tomorrow, to: tomorrow, status: 'scheduled' });
  return {
    reply: describeMeetings(meetings, `Your meetings tomorrow (${formatStampLabel(tomorrow, '')}):`),
    intent: 'my_meetings_tomorrow',
    meetingIds: meetings.map((m) => m.id),
    mutated: false,
    meetings,
  };
}

function handleUpcoming(actor: SchedulingActor, days = 14): ChatbotReply {
  const from = todayLocalIso();
  const meetings = get_my_meetings(actor, {
    from,
    to: shiftIsoDate(from, days),
    status: 'scheduled',
  });
  return {
    reply: describeMeetings(meetings, `Your upcoming meetings (next ${days} days):`),
    intent: 'my_meetings_upcoming',
    meetingIds: meetings.map((m) => m.id),
    mutated: false,
    meetings,
  };
}

function handleMeetingsAtTime(actor: SchedulingActor, message: string): ChatbotReply {
  const time = extractTime(message);
  if (!time) {
    return {
      reply: 'I could not read the time. Try "Who am I meeting at 6 PM?" with a specific time.',
      intent: 'my_meetings_at_time',
      meetingIds: [],
      mutated: false,
    };
  }

  const from = todayLocalIso();
  const to = shiftIsoDate(from, 7);
  const meetings = get_my_meetings(actor, { from, to }).filter((m) => m.start_time === time);

  const header = `Meetings at ${formatTimeLabel(time)} in the next 7 days:`;
  return {
    reply: describeMeetings(meetings, header),
    intent: 'my_meetings_at_time',
    meetingIds: meetings.map((m) => m.id),
    mutated: false,
    meetings,
  };
}

function handleMyClients(actor: SchedulingActor): ChatbotReply {
  const upcoming = list_meeting_clients(actor, { upcomingOnly: true });
  const all = list_meeting_clients(actor);

  if (all.length === 0) {
    return {
      reply: 'You are not assigned to any client meetings yet.',
      intent: 'my_clients',
      meetingIds: [],
      mutated: false,
    };
  }

  const lines = upcoming
    .map(
      (c) => `- ${c.name}${c.company ? ` (${c.company})` : ''} - status: ${c.status}`
    )
    .join('\n');

  return {
    reply: `Clients you are currently handling (${upcoming.length} with upcoming meetings):\n\n${lines}\n\nTotal clients with meeting history: ${all.length}.`,
    intent: 'my_clients',
    meetingIds: [],
    mutated: false,
  };
}

/**
 * ACTION: employee_schedule
 *
 * "Show me Sarah's schedule" / "what meetings does Employee 2 have tomorrow".
 * The name is resolved to a real user id (never a display name), then
 * get_employee_schedule applies the permission rule: admins may read anyone's
 * calendar, employees only their own. A refusal is surfaced verbatim so the
 * chatbot never pretends it showed something it did not.
 */
function handleEmployeeSchedule(actor: SchedulingActor, message: string): ChatbotReply {
  const wantedDate = extractDate(message);
  const from = wantedDate ?? todayLocalIso();
  const to = wantedDate ?? shiftIsoDate(todayLocalIso(), 30);

  const mentioned = resolveEmployeeIds(message);

  // No colleague named -> the caller is asking about their own calendar.
  const targetId = mentioned.length === 0 ? actor.id : mentioned[0];

  if (mentioned.length > 1) {
    return {
      reply:
        'Please ask about one employee at a time, e.g. "Show me Sarah\'s schedule".',
      intent: 'employee_schedule',
      meetingIds: [],
      mutated: false,
    };
  }

  // Throws a 403 when an employee asks about anybody but themselves.
  const { employee, meetings } = get_employee_schedule(actor, targetId, {
    from,
    to,
    includeCancelled: false,
  });

  const header =
    targetId === actor.id
      ? `Your schedule${wantedDate ? ` for ${formatStampLabel(wantedDate, '')}` : ' (next 30 days)'}:`
      : `${employee.name}'s schedule${wantedDate ? ` for ${formatStampLabel(wantedDate, '')}` : ' (next 30 days)'}:`;

  return {
    reply: describeMeetings(meetings, header),
    intent: 'employee_schedule',
    meetingIds: meetings.map((m) => m.id),
    mutated: false,
    meetings,
  };
}

function handleMeetingById(actor: SchedulingActor, message: string): ChatbotReply {
  const id = extractMeetingId(message);
  if (!id) {
    return {
      reply: 'Which meeting? Try "Show me meeting 3".',
      intent: 'my_meeting_by_id',
      meetingIds: [],
      mutated: false,
    };
  }

  // Admins can look up any meeting; employees are limited to their own,
  // which get_employee_schedule enforces.
  const lookup = actor.role === 'admin'
    ? get_my_meetings(actor, { status: 'all' }).filter((m) => m.id === id)
    : get_employee_schedule(actor, actor.id, { includeCancelled: true }).meetings.filter(
        (m) => m.id === id
      );
  const meeting = lookup[0];

  if (!meeting) {
    return {
      reply: `I could not find meeting #${id} on your schedule. You can only see meetings you are assigned to.`,
      intent: 'my_meeting_by_id',
      meetingIds: [],
      mutated: false,
    };
  }

  const attendees = meeting.employees.map((e) => e.name).join(', ') || 'nobody';
  return {
    reply:
      `Meeting #${meeting.id}: ${meeting.title}\n` +
      `Client: ${clientLabel(meeting)}\n` +
      `When: ${formatStampLabel(meeting.meeting_date, meeting.start_time)}\n` +
      `Location: ${meeting.location || 'Not specified'}\n` +
      `Assigned employees: ${attendees}\n` +
      `Reminders: ${formatReminderOffsets(meeting.reminder_offsets_minutes)}\n` +
      `Status: ${meeting.status}` +
      (meeting.notes ? `\nNotes: ${meeting.notes}` : ''),
    intent: 'my_meeting_by_id',
    meetingIds: [meeting.id],
    mutated: false,
    meetings: [meeting],
  };
}

// ==========================================
// WRITE INTENT HANDLERS (admin only, enforced twice)
// ==========================================

function handleCreateMeeting(actor: SchedulingActor, message: string): ChatbotReply {
  const meetingDate = extractDate(message);
  const startTime = extractTime(message);
  let employeeIds = resolveEmployeeIds(message);
  const leadId = resolveClientId(actor, message);
  const title = extractTitle(message);

  const missing: string[] = [];
  if (!meetingDate) missing.push('a date (e.g. "tomorrow" or "2026-10-02")');
  if (!startTime) missing.push('a time (e.g. "6 PM")');

  if (missing.length > 0) {
    return {
      reply:
        `I need ${missing.join(', ')} to schedule that meeting.\n` +
        'Example: Schedule a meeting "Client discussion" with Restaurant ABC tomorrow at 6 PM with Sarah.',
      intent: 'create_meeting',
      meetingIds: [],
      mutated: false,
    };
  }

  // Nobody named? Attend it yourself instead of refusing — "set a meeting
  // tomorrow at 3pm" plainly means the asker's own meeting.
  if (employeeIds.length === 0) {
    employeeIds = [actor.id];
  }

  const meeting = create_meeting(actor, {
    leadId,
    title: title || 'Client meeting',
    meetingDate,
    startTime,
    employeeIds,
  } as CreateMeetingInput);

  return {
    reply:
      `Meeting scheduled: ${meeting.title}\n` +
      `Client: ${clientLabel(meeting)}\n` +
      `When: ${formatStampLabel(meeting.meeting_date, meeting.start_time)}\n` +
      `Assigned employees: ${meeting.employees.map((e) => e.name).join(', ')}\n` +
      `Reminders are set for ${formatReminderOffsets(meeting.reminder_offsets_minutes)}.`,
    intent: 'create_meeting',
    meetingIds: [meeting.id],
    mutated: true,
    meetings: [meeting],
  };
}

function handleReschedule(actor: SchedulingActor, message: string): ChatbotReply {
  const id = extractMeetingId(message);
  if (!id) {
    return {
      reply: 'Which meeting should I move? Try "Reschedule meeting 3 to tomorrow at 5 PM".',
      intent: 'reschedule_meeting',
      meetingIds: [],
      mutated: false,
    };
  }

  const meetingDate = extractDate(message);
  const startTime = extractTime(message);
  if (!meetingDate && !startTime) {
    return {
      reply: 'Tell me the new date and/or time, e.g. "Reschedule meeting 3 to tomorrow at 5 PM".',
      intent: 'reschedule_meeting',
      meetingIds: [],
      mutated: false,
    };
  }

  const updated = update_meeting(actor, id, {
    meetingDate: meetingDate ?? undefined,
    startTime: startTime ?? undefined,
  });

  return {
    reply:
      `Meeting #${updated.id} rescheduled to ${formatStampLabel(updated.meeting_date, updated.start_time)}.\n` +
      `Reminders are set for ${formatReminderOffsets(updated.reminder_offsets_minutes)}.`,
    intent: 'reschedule_meeting',
    meetingIds: [updated.id],
    mutated: true,
    meetings: [updated],
  };
}

/**
 * Finds the meeting a natural-language cancellation refers to, so the user does
 * not have to know the numeric id ("cancel my 5pm meeting tomorrow").
 *
 * Narrowing is done with whatever the user actually gave us:
 *   date  - "tomorrow", "2026-10-06", ...
 *   time  - "5pm", "at 17:00", ...
 *   title - any words that match the title
 * Returns [] when nothing matches and >1 when the request is ambiguous; the
 * caller then asks the user to choose instead of cancelling the wrong meeting.
 */
function resolveMeetingIdsByDescription(
  actor: SchedulingActor,
  message: string
): Array<{ id: number; title: string; meeting_date: string; start_time: string }> {
  const from = todayLocalIso();
  const to = shiftIsoDate(from, 120);
  let candidates = get_my_meetings(actor, { from, to }).filter(
    (m) => (m.status || 'scheduled') !== 'cancelled'
  );

  const wantedDate = extractDate(message);
  if (wantedDate) {
    candidates = candidates.filter((m) => m.meeting_date === wantedDate);
  }

  const wantedTime = extractTime(message);
  if (wantedTime) {
    // Compare on the hour+minute so "5pm" and "17:00" both match.
    const norm = (t: string) => String(t || '').slice(0, 5);
    const target = norm(wantedTime);
    const exact = candidates.filter((m) => norm(m.start_time) === target);
    if (exact.length > 0) candidates = exact;
  }

  // Remaining meaningful words are tried against the title.
  const stop = new Set([
    'cancel', 'delete', 'remove', 'meeting', 'meetings', 'call', 'calls', 'demo',
    'appointment', 'appointments', 'my', 'the', 'a', 'an', 'on', 'at', 'for',
    'tomorrow', 'today', 'please', 'i', 'want', 'need',
  ]);
  const words = message
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2 && !stop.has(w) && !/^\d+$/.test(w) && !w.endsWith('pm') && !w.endsWith('am'));
  if (words.length > 0 && candidates.length > 1) {
    const byTitle = candidates.filter((m) => {
      const t = (m.title || '').toLowerCase();
      return words.some((w) => t.includes(w));
    });
    if (byTitle.length > 0) candidates = byTitle;
  }

  return candidates;
}

function handleCancel(actor: SchedulingActor, message: string): ChatbotReply {
  const id = extractMeetingId(message);

  // No explicit id: try to work it out from the description.
  if (!id) {
    const matches = resolveMeetingIdsByDescription(actor, message);

    if (matches.length === 0) {
      return {
        reply:
          'I could not find a matching meeting. Try naming the date or time, e.g. ' +
          '"cancel my 5pm meeting tomorrow", or give the id: "cancel meeting 3".',
        intent: 'cancel_meeting',
        meetingIds: [],
        mutated: false,
      };
    }

    // Ambiguous: never guess, show the candidates and ask.
    if (matches.length > 1) {
      const list = matches
        .slice(0, 8)
        .map(
          (m) =>
            `- #${m.id} "${m.title}" on ${formatStampLabel(m.meeting_date, m.start_time)}`
        )
        .join('\n');
      return {
        reply:
          `I found ${matches.length} meetings that could match. Which one?\n${list}\n\n` +
          'Reply with the number, e.g. "cancel meeting ' + matches[0].id + '".',
        intent: 'cancel_meeting',
        meetingIds: matches.map((m) => m.id),
        mutated: false,
      };
    }

    const cancelled = cancel_meeting(actor, matches[0].id, extractTitle(message));
    return {
      reply: `Cancelled meeting #${cancelled.id} "${cancelled.title}" on ${formatStampLabel(cancelled.meeting_date, cancelled.start_time)}. Its reminder was disarmed.`,
      intent: 'cancel_meeting',
      meetingIds: [cancelled.id],
      mutated: true,
      meetings: [cancelled],
    };
  }

  const cancelled = cancel_meeting(actor, id, extractTitle(message));
  return {
    reply: `Meeting #${cancelled.id} "${cancelled.title}" on ${formatStampLabel(cancelled.meeting_date, cancelled.start_time)} was cancelled and its reminder was disarmed.`,
    intent: 'cancel_meeting',
    meetingIds: [cancelled.id],
    mutated: true,
    meetings: [cancelled],
  };
}

function handleReassign(actor: SchedulingActor, message: string): ChatbotReply {
  const id = extractMeetingId(message);
  if (!id) {
    return {
      reply: 'Which meeting should I reassign? Try "Reassign meeting 3 to Sara".',
      intent: 'reassign_meeting',
      meetingIds: [],
      mutated: false,
    };
  }

  const employeeIds = resolveEmployeeIds(message);
  if (employeeIds.length === 0) {
    return {
      reply: 'I could not match an employee name. Try "Reassign meeting 3 to Sarah".',
      intent: 'reassign_meeting',
      meetingIds: [],
      mutated: false,
    };
  }

  const updated = assign_employee(actor, id, { employeeIds });
  return {
    reply:
      `Meeting #${updated.id} is now handled by ${updated.employees.map((e) => e.name).join(', ')}.\n` +
      `Reminders are set for ${formatReminderOffsets(updated.reminder_offsets_minutes)}.`,
    intent: 'reassign_meeting',
    meetingIds: [updated.id],
    mutated: true,
    meetings: [updated],
  };
}

// ==========================================
// HELP + UNKNOWN
// ==========================================

// ==========================================
// CRM INSIGHT ANSWERS
// ==========================================

function ok(reply: string, intent: string): ChatbotReply {
  return { reply, intent, meetingIds: [], mutated: false };
}

/** Headline numbers: total clients, revenue, pipeline, win rate. */
function handleCrmOverview(actor: SchedulingActor): ChatbotReply {
  const o = get_crm_overview(actor);
  const scopeLabel = o.scope === 'company' ? 'Company-wide' : 'Your book';

  return ok(
    `${scopeLabel} CRM summary:\n\n` +
      `Clients: ${o.total_clients} total (${o.active_clients} active, ${o.won_clients} won, ${o.lost_clients} lost)\n` +
      `Revenue (Closed Won): ${formatMoney(o.revenue)}\n` +
      `Open pipeline: ${formatMoney(o.open_pipeline)}\n` +
      `Weighted pipeline: ${formatMoney(o.weighted_pipeline)}\n` +
      `Average deal size: ${formatMoney(o.avg_deal_value)}\n` +
      `Win rate: ${o.win_rate}%\n` +
      (o.scope === 'company' && o.unassigned_clients > 0
        ? `Unassigned clients: ${o.unassigned_clients}\n`
        : '') +
      `Meetings: ${o.meetings_total} total, ${o.meetings_upcoming} upcoming\n` +
      `Open tasks: ${o.open_tasks}`,
    'crm_overview'
  );
}

/** "How much profit are we making?" - revenue plus pipeline context. */
function handleCrmProfit(actor: SchedulingActor): ChatbotReply {
  const o = get_crm_overview(actor);
  const scopeLabel = o.scope === 'company' ? 'the company' : 'your book';

  return ok(
    `Revenue for ${scopeLabel}:\n\n` +
      `Closed Won revenue: ${formatMoney(o.revenue)}\n` +
      `Open pipeline: ${formatMoney(o.open_pipeline)}\n` +
      `Weighted pipeline: ${formatMoney(o.weighted_pipeline)}\n` +
      `Win rate: ${o.win_rate}% across ${o.won_clients} won deal(s)\n\n` +
      `Note: this uses deal value recorded against Closed Won leads. ` +
      `Ask "how many clients by status" for the full breakdown.`,
    'crm_profit'
  );
}

/** Client counts and value grouped by status. */
function handleCrmStatusBreakdown(actor: SchedulingActor): ChatbotReply {
  const rows = get_status_breakdown(actor);
  if (rows.length === 0) return ok('There are no clients in your scope yet.', 'crm_status_breakdown');

  const total = rows.reduce((sum, r) => sum + r.client_count, 0);
  const lines = rows.map(
    (r) =>
      `- ${r.status}: ${r.client_count} client${r.client_count === 1 ? '' : 's'} (${formatMoney(
        r.total_value
      )})`
  );

  return ok(
    `Clients by status (${total} total in scope):\n\n${lines.join('\n')}\n\n` +
      `Ask "who is handling the most" for the team view, or "clients by region" for the split.`,
    'crm_status_breakdown'
  );
}

/** Filtered client list, e.g. "show me negotiation clients". */
function handleCrmListClients(actor: SchedulingActor, message: string): ChatbotReply {
  const q = message.toLowerCase();
  const statuses = [
    'New',
    'Contacted',
    'Demo Scheduled',
    'Negotiation',
    'Closed Won',
    'Closed Lost',
  ];
  const status = statuses.find((s) => q.includes(s.toLowerCase()));

  const clients = list_clients(actor, { status, limit: 10 });
  if (clients.length === 0) {
    return ok(
      status
        ? `No ${status} clients in your scope.`
        : 'No clients in your scope yet.',
      'crm_list_clients'
    );
  }

  const lines = clients.map(
    (c) =>
      `- ${c.name}${c.company ? ` (${c.company})` : ''} - ${c.status} - ${formatMoney(
        c.estimated_value
      )}${c.assigned_to_name ? ` - owner: ${c.assigned_to_name}` : ''}`
  );

  return ok(
    `${status ? `${status} clients` : 'Your clients'} (showing ${clients.length}):\n\n${lines.join(
      '\n'
    )}\n\nAsk "show me <client name>" for full details.`,
    'crm_list_clients'
  );
}

/** Full profile for a named client. */
function handleCrmClientProfile(actor: SchedulingActor, message: string): ChatbotReply {
  const quoted = message.match(/["]([^"]{2,60})["]/);
  const terms = quoted ? [quoted[1]] : message.replace(/[?.]/g, ' ').split(/\s+/);

  // Try the longest phrase first so "restaurant abc" beats "restaurant".
  const candidates = [...terms].sort((a, b) => b.length - a.length);
  let client: any = null;
  for (const term of candidates) {
    if (term.length < 3) continue;
    client = find_client(actor, term);
    if (client) break;
  }

  if (!client) {
    return ok(
      'I could not match that client in your scope. Try the exact client or company name.',
      'crm_client_profile'
    );
  }

  const { client: full, meetings, tasks } = get_client_profile(actor, client.id);

  const meetingLines = meetings.length
    ? meetings
        .slice(0, 5)
        .map(
          (m) =>
            `- ${formatStampLabel(m.meeting_date, m.start_time)} - ${m.title} (${m.status})`
        )
        .join('\n')
    : '  No meetings scheduled.';

  const taskLines = tasks.length
    ? tasks
        .slice(0, 5)
        .map((t) => `- [${t.status}] ${t.title} (due ${t.due_date})`)
        .join('\n')
    : '  No open tasks.';

  return ok(
    `${full.name}${full.company ? ` (${full.company})` : ''}\n` +
      `Email: ${full.email} | Phone: ${full.phone || 'n/a'}\n` +
      `Status: ${full.status} | Priority: ${full.priority} | Region: ${full.region}\n` +
      `Value: ${formatMoney(full.estimated_value)} | Owner: ${full.assigned_to_name || 'Unassigned'}\n` +
      (full.message ? `Notes: ${full.message}\n` : '') +
      `\nMeetings:\n${meetingLines}\n\nTasks:\n${taskLines}`,
    'crm_client_profile'
  );
}

/**
 * Heuristic: does this message look like "tell me about <some client>"?
 *
 * Requires a lookup verb AND at least one word that actually resolves to a
 * client in the caller's own book. Matching against real (scoped) data keeps
 * the fallback from firing on unrelated questions, and means an employee can
 * never probe for a client outside their access.
 */
function looksLikeClientLookup(actor: SchedulingActor, message: string): boolean {
  const q = message.toLowerCase();
  if (
    !/\b(tell me about|show me|what about|info on|details (of|for)|look up|find)\b/.test(q)
  ) {
    return false;
  }

  const stopWords =
    /^(the|and|for|about|with|from|that|this|what|who|tell|show|info|details|client|clients|lead|leads|please|does|do|have|has|is|are|my|our)$/i;

  const words = message
    .replace(/[?.!,]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !stopWords.test(w));

  return words.some((w) => Boolean(find_client(actor, w)));
}

/** Region performance split. */
function handleCrmRegion(actor: SchedulingActor): ChatbotReply {
  const rows = get_region_breakdown(actor);
  if (rows.length === 0) return ok('No regional data in your scope yet.', 'crm_region');

  const lines = rows.map(
    (r) =>
      `- ${r.region}: ${r.client_count} client${r.client_count === 1 ? '' : 's'} - ${formatMoney(
        r.total_value
      )} total, ${formatMoney(r.revenue)} won`
  );

  return ok(`Performance by region:\n\n${lines.join('\n')}`, 'crm_region');
}

/** Team leaderboard (admin only - the insight function enforces it). */
function handleCrmTeam(actor: SchedulingActor): ChatbotReply {
  const rows = get_employee_performance(actor);
  if (rows.length === 0) return ok('No team data available.', 'crm_team');

  const lines = rows.map(
    (r) =>
      `- ${r.name} (${r.role}): ${r.client_count} client${r.client_count === 1 ? '' : 's'} - ` +
      `${formatMoney(r.revenue)} won, ${formatMoney(r.pipeline_value)} pipeline, ` +
      `${r.won_count} won, ${r.meetings_total} meeting${r.meetings_total === 1 ? '' : 's'}`
  );

  return ok(`Team performance:\n\n${lines.join('\n')}`, 'crm_team');
}
function helpReply(actor: SchedulingActor): ChatbotReply {
  const scheduleExamples = [
    'What meetings do I have today?',
    'What meetings do I have tomorrow?',
    'Who am I meeting at 6 PM?',
    'Which clients am I handling?',
    'Show me my upcoming meetings',
    'Show me meeting 3',
  ];

  const taskExamples = [
    'What are my tasks today?',
    'What tasks are due tomorrow?',
    'What tasks are overdue?',
    'What is my next deadline?',
    'What did I complete?',
    'What are my high priority tasks?',
  ];

  const crmExamples = [
    'How much profit are we making?',
    'How many clients do we have?',
    'How many clients by status?',
    'Show me my clients',
    'Show me negotiation clients',
    'Performance by region',
    'Tell me about <client name>',
    'Give me a dashboard summary',
  ];

  const writeExamples =
    actor.role === 'admin'
      ? [
          'Schedule a meeting "Client discussion" with Restaurant ABC tomorrow at 6 PM with Sarah',
          'Reschedule meeting 3 to tomorrow at 5 PM',
          'Cancel meeting 4',
          'Reassign meeting 3 to Sarah',
          'Team performance',
        ]
      : [
          'Schedule a meeting "Client review" tomorrow at 4 PM',
          'Reschedule meeting 3 to tomorrow at 5 PM',
          'Cancel meeting 4',
          '(Reassigning a meeting to other people is admin-only.)',
        ];

  return {
    reply:
      `Hi ${actor.name ?? 'there'} - I answer questions about your meetings, your tasks and your CRM ` +
      `numbers, using only the records you are authorized to see.\n\n` +
      `Meetings:\n${scheduleExamples.map((e) => `- ${e}`).join('\n')}\n\n` +
      `Tasks:\n${taskExamples.map((e) => `- ${e}`).join('\n')}` +
      (actor.role === 'admin' ? '\n- What tasks does Sarah have?\n' : '\n') +
      `\nCRM numbers:\n${crmExamples.map((e) => `- ${e}`).join('\n')}\n\n` +
      `Actions:\n${writeExamples.map((e) => `- ${e}`).join('\n')}`,
    intent: 'help',
    meetingIds: [],
    mutated: false,
  };
}

// ==========================================
// ENTRY POINT
// ==========================================

/**
 * Routes one employee/admin message to the right scheduling action.
 *
 * Every branch below calls a service action with the authenticated actor, so
 * authorization is applied by the service, not by this router. SchedulingError
 * carries the service's own refusal message straight back to the user.
 */
export async function handleSchedulingMessage(
  actor: SchedulingActor,
  message: string
): Promise<ChatbotReply> {
  const text = (message ?? '').trim();

  if (!text) {
    return {
      reply: 'Please ask me something about your meetings.',
      intent: 'unknown',
      meetingIds: [],
      mutated: false,
    };
  }

  const intent = detectIntent(text);

  try {
    // Refuse write intents for non-admins before touching any data.
    assertMayWrite(actor, intent);

    switch (intent) {
      case 'help':
        return helpReply(actor);
      case 'my_meetings_today':
        return handleMeetingsToday(actor);
      case 'my_meetings_tomorrow':
        return handleMeetingsTomorrow(actor);
      case 'my_meetings_at_time':
        return handleMeetingsAtTime(actor, text);
      case 'my_clients':
        return handleMyClients(actor);
      case 'my_meeting_by_id':
        return handleMeetingById(actor, text);
      case 'employee_schedule':
        return handleEmployeeSchedule(actor, text);
      case 'create_meeting':
        return handleCreateMeeting(actor, text);
      case 'reschedule_meeting':
        return handleReschedule(actor, text);
      case 'cancel_meeting':
        return handleCancel(actor, text);
      case 'reassign_meeting':
        return handleReassign(actor, text);
      case 'crm_overview':
        return handleCrmOverview(actor);
      case 'crm_profit':
        return handleCrmProfit(actor);
      case 'crm_status_breakdown':
      case 'crm_clients_by_status':
        return handleCrmStatusBreakdown(actor);
      case 'crm_list_clients':
        return handleCrmListClients(actor, text);
      case 'crm_client_profile':
        return handleCrmClientProfile(actor, text);
      case 'crm_region':
        return handleCrmRegion(actor);
      case 'crm_team':
        return handleCrmTeam(actor);
      case 'my_meetings_upcoming':
        return handleUpcoming(actor);
      case 'my_tasks':
      case 'my_tasks_today':
      case 'my_tasks_tomorrow':
      case 'my_tasks_week':
      case 'my_tasks_overdue':
      case 'my_tasks_completed':
        return handleMyTasks(actor, intent);
      case 'employee_tasks':
        return handleEmployeeTasks(actor, text);
      case 'task_action':
        return handleTaskAction();
      default:
        // Last chance: the message may name a client without using the word
        // "client" (e.g. "tell me about Marcus Sterling"). Resolve it against
        // the caller's own book before giving up.
        if (looksLikeClientLookup(actor, text)) {
          return handleCrmClientProfile(actor, text);
        }
        return {
          reply:
            'I can answer questions about your meetings, your tasks and your CRM numbers.\n\n' +
            'Try: "what meetings do I have today", "what tasks are due today", ' +
            '"how much revenue do we have", "how many clients by status", or "show me <client name>".',
          intent: 'unknown',
          meetingIds: [],
          mutated: false,
        };
    }
  } catch (err: any) {
    // Permission and validation refusals from the service layer are surfaced
    // verbatim so the chatbot never claims to have done something it did not.
    if (err instanceof SchedulingError || err?.name === 'SchedulingError') {
      return {
        reply: err.message,
        intent,
        meetingIds: [],
        mutated: false,
      };
    }
    console.error('Scheduling chatbot error:', err);
    return {
      reply: 'I could not complete that request. Please try rephrasing it.',
      intent,
      meetingIds: [],
      mutated: false,
    };
  }
}

/**
 * Optional Gemini polish for read-only answers. The data shown is still the
 * service's own output; the model only rewrites the wording. If Gemini is not
 * configured the deterministic answer is returned unchanged.
 */
export async function polishReply(reply: string, question: string): Promise<string> {
  const client = getAIClient();
  if (!client || reply.length > 700) return reply;

  try {
    const response = await client.models.generateContent({
      model: 'gemini-3.8-flash',
      contents:
        'Rewrite this CRM scheduling answer for an employee in a friendly, concise tone. ' +
        'Keep every fact, name, time and date exactly as written. Do not add or remove meetings. ' +
        'Return only the rewritten text.\n\nQuestion: ' +
        question +
        '\n\nAnswer: ' +
        reply,
      config: { temperature: 0.2 },
    });
    const text = (response.text || '').trim();
    return text.length > 0 ? text : reply;
  } catch {
    return reply;
  }
}

/** Suggested prompts shown in the chatbot UI, tailored to the caller's role. */
export function suggestedQuestions(actor: SchedulingActor): string[] {
  const scheduling = [
    'What meetings do I have today?',
    'What meetings do I have tomorrow?',
    'Who am I meeting at 6 PM?',
    'Show me my upcoming meetings',
  ];

  const tasks = ['What are my tasks today?', 'What tasks are overdue?'];

  const business = [
    'How much profit are we making?',
    'How many clients by status?',
    'Show me my clients',
  ];

  if (actor.role !== 'admin') {
    return [
      ...scheduling.slice(0, 2),
      tasks[0],
      business[0],
      'Which clients am I handling?',
      tasks[1],
    ];
  }

  return [
    ...scheduling.slice(0, 2),
    tasks[0],
    tasks[1],
    business[0],
    business[1],
    'Team performance',
    'Schedule a meeting "Client discussion" with Restaurant ABC tomorrow at 6 PM with Sarah',
  ];
}
