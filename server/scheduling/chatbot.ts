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
  get_conversion_stats,
  get_crm_overview,
  get_employee_performance,
  get_employee_workload,
  get_pipeline_forecast,
  get_region_breakdown,
  get_status_breakdown,
  list_automation_rules,
  list_clients,
  list_deals_closing_soon,
  list_proposals,
  list_staff,
  list_top_deals,
} from '../crmInsights.js';
import {
  add_lead_note,
  assign_lead,
  create_assignment_rule,
  create_task,
  delete_assignment_rule,
  delete_task,
  list_assignment_rules,
  set_assignment_rule_active,
  set_automation_rule_active,
  update_lead,
  update_task,
} from '../crmActions.js';
import {
  getComplaintHistory,
  listComplaints,
  resolveComplaint,
  sendStaffMessage,
} from '../complaints.js';
import type { UserPayload } from '../auth.js';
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

/**
 * Which surface a chatbot write touched, so the UI can refresh exactly the
 * right list. Mirrors `CrmDataChangedDetail['scope']` in src/utils/liveSync.ts.
 */
export type CrmChangeScope = 'meetings' | 'tasks' | 'leads' | 'staff' | 'all';

export interface ChatbotReply {
  reply: string;
  intent: string;
  /** Meetings referenced by the answer, so the UI can offer "view on calendar". */
  meetingIds: number[];
  /** True when the chatbot actually changed data. */
  mutated: boolean;
  /** Structured payload the UI can render as cards. */
  meetings?: MeetingView[];
  /** Set on a mutation: what to refresh so every view shows the new data. */
  changed?: CrmChangeScope;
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
  // ---- Expanded CRM assistant: writes ----
  | 'task_create'
  | 'task_update'
  | 'task_delete'
  | 'lead_update'
  | 'lead_note'
  | 'lead_assign'
  | 'complaint_resolve'
  | 'complaint_reply'
  | 'rule_create'
  | 'rule_toggle'
  | 'rule_delete'
  | 'automation_toggle'
  // ---- Expanded CRM assistant: reads ----
  | 'complaints_active'
  | 'complaints_totals'
  | 'complaint_history'
  | 'employees_list'
  | 'employee_workload'
  | 'rules_list'
  | 'automations_list'
  | 'crm_top_deals'
  | 'crm_closing_soon'
  | 'crm_proposals'
  | 'crm_forecast'
  | 'crm_conversion'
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

  // ==========================================================================
  // EXPANDED CRM ASSISTANT - WRITES FIRST.
  //
  // The chatbot now changes records, not just reads them. Writes are matched
  // before every read (and before the meeting-write matchers below) so an
  // instruction like "assign the lead to Sarah" or "complete task 4" never
  // falls through to a read-only answer.
  //
  // A write is only recognised when the message genuinely reads as an
  // instruction (`startsCommand`), which keeps questions such as "how many
  // tasks did I complete" on their read path.
  // ==========================================================================
  const startsCommand =
    /^(?:please\s+|hey\s+|hi\s+|can\s+you\s+|could\s+you\s+|would\s+you\s+|will\s+you\s+|i\s+want\s+to\s+|i\s+need\s+to\s+|i'?d\s+like\s+to\s+|let'?s\s+)?(?:mark|complete|finish|close|reopen|re-open|delete|remove|cancel|create|add|make|log|assign|reassign|change|update|set|move|reschedule|postpone|rename|edit|start|prioritize|prioritise|bump|give|hand|disable|enable|turn|switch|activate|deactivate|reply|respond|resolve|send|post|write)\b/.test(
      q
    );
  const taskNoun = /\b(tasks?|todos?|to-dos?|action items?)\b/.test(q);
  // Deliberately narrow: "call" and "demo" appear inside task titles and client
  // names ("Call Restaurant ABC"), so only an explicit meeting word blocks a
  // write aimed at a task or a client.
  const meetingNoun = /\b(meetings?|appointments?|calendar)\b/.test(q);
  const leadNoun = /\b(clients?|customers?|leads?|deals?|opportunit(?:y|ies)|accounts?)\b/.test(q);
  const noteCue = /\b(notes?|comments?)\b/.test(q);
  const statusCue =
    /\b(status|stage|priority|value|worth|amount|probability|region|close date|closing date|expected close|pipeline)\b/.test(
      q
    );

  // --- Complaint writes ---
  if (/\bcomplaints?\b/.test(q) && startsCommand) {
    if (/\b(reply|respond|write back|message|saying|say|note|comment)\b/.test(q))
      return 'complaint_reply';
    if (/\b(reopen|resolve|close|re-open)\b/.test(q)) return 'complaint_resolve';
  }

  // --- Routing rules (assignment_rules, admin) ---
  if (/\b(routing|assignment)\b/.test(q) && /\brules?\b/.test(q) && startsCommand) {
    if (/\b(delete|remove)\b/.test(q)) return 'rule_delete';
    if (/\b(enable|disable|turn on|turn off|activate|deactivate|switch (on|off)|pause|resume)\b/.test(q))
      return 'rule_toggle';
    if (/\b(add|create|new|set up|make)\b/.test(q)) return 'rule_create';
  }

  // --- Automations (toggle only) ---
  if (/\bautomations?\b/.test(q)) {
    if (
      startsCommand &&
      /\b(enable|disable|turn on|turn off|activate|deactivate|switch (on|off)|pause|resume)\b/.test(q)
    )
      return 'automation_toggle';
    if (!startsCommand) return 'automations_list';
  }

  // --- Task writes ---
  if (taskNoun && startsCommand && !meetingNoun) {
    if (/\b(delete|remove|cancel)\b/.test(q)) return 'task_delete';
    if (/\b(create|add|new|make|log)\b/.test(q)) return 'task_create';
    return 'task_update';
  }

  // --- Lead / client writes ---
  if ((leadNoun || noteCue) && startsCommand && !meetingNoun) {
    if (noteCue) return 'lead_note';
    if (/\b(assign|reassign|hand over|give)\b/.test(q)) return 'lead_assign';
    if (statusCue || /\b(mark|move|set|change|update)\b/.test(q)) return 'lead_update';
  }

  // A task command with a verb the write parsers do not recognise: point the
  // user at the supported phrasing instead of silently doing nothing.
  if (
    /^(?:can\s+you\s+|please\s+|could\s+you\s+)?(?:mark|complete|finish|delete|remove|cancel|create|add|update|assign|reassign|reschedule|postpone|change|start|reopen)\s+(?:a\s+|an\s+|the\s+|this\s+|that\s+|my\s+|new\s+)*(?:task|todo|to-do|action item)/.test(
      q
    )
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
  //
  // Two reads are intercepted here, BEFORE the broad "list/show ... clients"
  // matcher below, because a specific phrasing would otherwise be swallowed by
  // it: "tell me about client X" is a profile, not the client list, and
  // "which clients is Sarah handling" is a colleague's workload.
  if (
    /\b(?:tell me about|details? (?:of|for|on)|info (?:on|about)|profile (?:of|for)|what do you know about)\b/.test(
      q
    ) &&
    /\b(clients?|leads?|customers?|deals?|accounts?|compan(?:y|ies))\b/.test(q) &&
    !/\b(my|our|all|every)\b/.test(q)
  )
    return 'crm_client_profile';

  if (
    /\bwhat (?:is|are) \S+ (?:working on|handling|busy with|assigned to|responsible for)\b/.test(q) ||
    /\b(?:which|what) (?:clients|customers|deals|leads|tasks) (?:is|are|does) \S+ (?:handl\w*|work\w*|manag\w*|own|assigned)\b/.test(
      q
    ) ||
    /(?:'s|’s)\s+(?:workload|clients?|customers?|pipeline|deals?|accounts?)\b/.test(q) ||
    /\bwhat is on \S+(?:'s|’s) plate\b/.test(q)
  )
    return 'employee_workload';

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

  // ---- Expanded reads: employees, complaints, rules, deals, analytics ------
  // Placed after the team-performance check (so "team performance" keeps its
  // leaderboard) and before the generic list/status matchers below (so "my
  // biggest deals" is a deal ranking, not a status count).
  if (/\bcomplaints?\b/.test(q)) {
    if (/\b(how many|count|number of|total|summary|overview|any)\b/.test(q))
      return 'complaints_totals';
    if (
      /\b(history|timeline|thread|messages|conversation|details|about|for|of)\b/.test(q)
    )
      return 'complaint_history';
    return 'complaints_active';
  }

  if (
    /\b(list|show)\b[^?!.]*\b(employees|staff|team|colleagues|directory)\b/.test(q) ||
    /\b(show|list)\s+(me\s+)?(the\s+)?(team|staff|employees)\b/.test(q) ||
    /\bwho('s| is) (on the |in the )?(team|staff)\b/.test(q) ||
    /\bwho works (here|with us|for us)\b/.test(q)
  )
    return 'employees_list';

  if (
    /(?:'s|’s)\s+(workload|clients?|customers?|pipeline|deals?|accounts?)\b/.test(q) ||
    /\bworkload\b/.test(q) ||
    /\bwhat (?:is|are) \S+ (?:working on|handling|busy with|assigned to|responsible for)\b/.test(q) ||
    /\b(?:which|what) (?:clients|customers|deals|leads) (?:is|are|does) \S+ (?:handl\w*|work\w*|manag\w*|own|assigned)\b/.test(
      q
    ) ||
    /\bwhat is on \S+(?:'s|’s) plate\b/.test(q)
  )
    return 'employee_workload';

  if (/\b(routing|assignment)\b/.test(q) && /\brules?\b/.test(q)) return 'rules_list';

  if (
    /\b(biggest|largest|top|best|highest[- ]value)\b/.test(q) &&
    /\b(deals?|clients?|customers?|opportunit(?:y|ies)|accounts?)\b/.test(q)
  )
    return 'crm_top_deals';

  if (
    /\b(closing soon|close soon|closes soon|closing this|expected close|closing date)\b/.test(q) ||
    (/\b(closing|closes|close)\b/.test(q) &&
      /\b(soon|this (month|week|quarter)|next (month|week)|30 days|upcoming)\b/.test(q))
  )
    return 'crm_closing_soon';

  if (/\b(proposals?|quotations?)\b/.test(q)) return 'crm_proposals';

  if (/\bforecast\b/.test(q) || /\bpipeline\b/.test(q)) return 'crm_forecast';

  if (
    /\b(conversion|win rate|won vs\.? lost|won and lost|close rate|success rate)\b/.test(q) ||
    /\bhow many\b[^?!.]*\b(won|lost)\b/.test(q)
  )
    return 'crm_conversion';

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

/** Fallback when a task command is not specific enough to act on. */
function handleTaskAction(): ChatbotReply {
  return {
    reply:
      'I can change tasks directly - I just need a bit more detail. For example:\n' +
      '- Add a task "Call Restaurant ABC" tomorrow\n' +
      '- Complete task 4\n' +
      '- Reopen task 4\n' +
      '- Move task 4 to next Monday\n' +
      '- Delete task 4\n\n' +
      'You can also ask "What tasks are due today?" or "What is overdue?".',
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
// ==========================================
// EXPANDED CRM ASSISTANT - ARGUMENTS & HANDLERS
// ==========================================
// Writes go through server/crmActions.ts and reads through server/crmInsights.ts
// + server/complaints.ts. As everywhere in this module, the handlers only parse
// arguments and render the reply; the services enforce every permission check.

const LEAD_STATUSES = ['New', 'Contacted', 'Demo Scheduled', 'Negotiation', 'Closed Won', 'Closed Lost'];
const REGION_VALUES = ['West', 'East', 'North', 'South'];

/**
 * The chatbot only ever runs for an authenticated staff user, so the full
 * payload (email included - the complaint service matches on it) is present.
 */
function asUserPayload(actor: SchedulingActor): UserPayload {
  return { id: actor.id, role: actor.role, name: actor.name ?? '', email: actor.email ?? '' };
}

/** "Closed Won" / "negotiation" / "demo scheduled" -> the stored status value. */
function extractLeadStatus(message: string): string | null {
  const q = message.toLowerCase();
  if (!/\b(status|stage|as|mark|move|won|lost|negotiat|contacted|demo|pipeline|to)\b/.test(q)) {
    return null;
  }
  if (/\bwon\b/.test(q) && !/\blost\b/.test(q)) return 'Closed Won';
  if (/\blost\b/.test(q)) return 'Closed Lost';
  if (/\bnegotiat/.test(q)) return 'Negotiation';
  if (/\bdemo\b/.test(q) && /\bschedul/.test(q)) return 'Demo Scheduled';
  if (/\bcontacted\b/.test(q)) return 'Contacted';
  if (/\bnew\b/.test(q)) return 'New';
  return null;
}

/** "high", "medium (priority)" or "low" -> the stored priority value. */
function extractPriority(message: string): 'High' | 'Medium' | 'Low' | null {
  const m = message.toLowerCase().match(/\b(high|medium|low)\b/);
  if (!m) return null;
  return (m[1][0].toUpperCase() + m[1].slice(1)) as 'High' | 'Medium' | 'Low';
}

/** "value to 50000", "$50k" -> a number (only when a spend cue is present). */
function extractMoney(message: string): number | null {
  const m = message.match(/\$\s*(\d{1,3}(?:,\d{3})+|\d+)\s*(k)?\b/i);
  if (m) return Number(m[1].replace(/,/g, '')) * (m[2] ? 1000 : 1);
  const value = message.match(/\b(?:value|worth|amount)\b\s*(?:to|of|is|at|:|=)?\s*\$?\s*(\d{1,3}(?:,\d{3})+|\d+)\s*(k)?\b/i);
  if (value) return Number(value[1].replace(/,/g, '')) * (value[2] ? 1000 : 1);
  return null;
}

/** "75%" or "probability to 60" -> 0..100. */
function extractPercent(message: string): number | null {
  const m = message.match(/\b(\d{1,3})\s*(?:%|percent)\b/i);
  if (m) return Math.min(100, Number(m[1]));
  const p = message.match(/\bprobability\b\s*(?:to|of|is|at|:|=)?\s*(\d{1,3})\b/i);
  return p ? Math.min(100, Number(p[1])) : null;
}

/** A region named in the message ("region to West", "east"). */
function extractRegion(message: string): string | null {
  const q = message.toLowerCase();
  const hit = REGION_VALUES.find((r) => new RegExp(`\\b${r.toLowerCase()}\\b`).test(q));
  return hit ?? null;
}

/** "note: called the client", 'saying "they will decide Friday"' -> the body. */
function extractBody(message: string): string | null {
  const quoted = message.match(/["“”]([^"“”]{2,1000})["“”]/);
  if (quoted) return quoted[1].trim();
  const m = message.match(/\b(?:saying|that says|note|comment|message|reply)\b\s*[:\-]?\s*(.{2,1000})$/i);
  if (m) return m[1].trim();
  return null;
}

/** A free-text task title from "add a task to call ABC tomorrow". */
function extractTaskTitle(message: string): string | null {
  const quoted = message.match(/["“”]([^"“”]{2,160})["“”]/);
  if (quoted) return quoted[1].trim();
  const after = message.match(/\b(?:tasks?|todos?|to-dos?|action items?)\b\s*(?:to|:|-)?\s*(.+)$/i);
  if (after) {
    let title = after[1].trim();
    title = title
      .replace(/\b(?:due\s+(?:on\s+)?\S+|by\s+\S+|tomorrow|today|next week|next month|on\s+\d{4}-\d{2}-\d{2})\b.*$/i, '')
      .trim();
    title = title.replace(/[.,;]+$/, '').trim();
    if (title.length >= 2) return title;
  }
  return null;
}

/**
 * Finds the client the message is about: an explicit "client 12" reference, a
 * quoted name, or the longest word that resolves through `find_client` (the
 * same scoped lookup the profile handler uses).
 */
function findLeadId(actor: SchedulingActor, message: string): number | null {
  const explicit = message.match(
    /\b(?:clients?|leads?|deals?|opportunit(?:y|ies)|accounts?)\s*#?\s*(\d+)\b/i
  );
  if (explicit) return Number(explicit[1]);

  const stop = new Set([
    'the', 'and', 'for', 'about', 'with', 'from', 'that', 'this', 'what', 'who', 'please', 'client',
    'clients', 'lead', 'leads', 'deal', 'deals', 'opportunity', 'opportunities', 'account', 'accounts',
    'customer', 'customers', 'status', 'stage', 'priority', 'value', 'worth', 'amount', 'region',
    'probability', 'percent', 'close', 'closing', 'expected', 'date', 'pipeline', 'note', 'comment',
    'add', 'set', 'change', 'update', 'mark', 'move', 'assign', 'reassign', 'give', 'hand', 'over',
    'the', 'new', 'closed', 'won', 'lost', 'contacted', 'demo', 'scheduled', 'negotiation', 'high',
    'medium', 'low', 'as', 'to', 'of', 'is', 'are', 'my', 'our', 'their', 'its', 'one',
  ]);

  const quoted = message.match(/["“”]([^"“”]{2,80})["“”]/);
  const terms = (quoted ? [quoted[1]] : message.replace(/[?.!,]/g, ' ').split(/\s+/))
    .filter((t) => t.length >= 3 && !stop.has(t.toLowerCase()))
    .sort((a, b) => b.length - a.length);

  for (const term of terms) {
    const client = find_client(actor, term);
    if (client) return client.id;
  }
  return null;
}

/** The task a write refers to ("task 4"), or a helpful refusal. */
function resolveTaskTarget(
  actor: SchedulingActor,
  message: string
): { id: number } | { error: string } {
  const explicit = message.match(/\btasks?\s*#?\s*(\d+)\b/i);
  if (explicit) return { id: Number(explicit[1]) };

  const stop = new Set([
    'task', 'tasks', 'todo', 'todos', 'the', 'and', 'for', 'with', 'this', 'that', 'please', 'mark',
    'complete', 'completed', 'finish', 'finished', 'close', 'closing', 'reopen', 'delete', 'remove',
    'cancel', 'create', 'add', 'new', 'make', 'log', 'assign', 'reassign', 'change', 'update', 'set',
    'move', 'reschedule', 'postpone', 'rename', 'edit', 'start', 'priority', 'prioritize', 'high',
    'medium', 'low', 'due', 'tomorrow', 'today', 'week', 'done',
  ]);
  const words = message
    .toLowerCase()
    .replace(/[?.!,]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !stop.has(w));

  if (words.length) {
    const { tasks } = listTasksForActor(actor, { open_only: true });
    const matches = tasks.filter((t) => words.some((w) => t.title.toLowerCase().includes(w)));
    if (matches.length === 1) return { id: matches[0].id };
    if (matches.length > 1) {
      return {
        error:
          `I found ${matches.length} matching tasks: ` +
          matches.slice(0, 6).map((t) => `#${t.id} "${t.title}"`).join(', ') +
          '. Please give me the task number.',
      };
    }
  }
  return {
    error:
      'Which task? Give me its number or part of its title, e.g. "Complete task 4" ' +
      'or "Mark the follow-up call task complete".',
  };
}

/** Picks the complaint a message is about from a scoped list. */
function matchComplaint(rows: any[], message: string): { hit?: any; options?: any[] } {
  const q = message.toLowerCase();
  const byName = rows.filter((r) => r.client_name && q.includes(String(r.client_name).toLowerCase()));
  if (byName.length === 1) return { hit: byName[0] };
  if (byName.length > 1) return { options: byName.slice(0, 6) };

  const byCompany = rows.filter((r) => r.company && q.includes(String(r.company).toLowerCase()));
  if (byCompany.length === 1) return { hit: byCompany[0] };
  if (byCompany.length > 1) return { options: byCompany.slice(0, 6) };
  return {};
}

// ---- Task writes ----------------------------------------------------------

async function handleTaskCreate(actor: SchedulingActor, message: string): Promise<ChatbotReply> {
  const title = extractTaskTitle(message);
  if (!title) {
    return {
      reply:
        'What should the task say? Try: Add a task "Call Restaurant ABC" tomorrow, ' +
        'or "Create a task to send the proposal for Northwind next Monday".',
      intent: 'task_create',
      meetingIds: [],
      mutated: false,
    };
  }

  const leadId = findLeadId(actor, message);
  const assignees = resolveEmployeeIds(message);
  const assignedTo = assignees.length === 1 ? assignees[0] : null;
  const due = extractDate(message);
  const priority = extractPriority(message);

  const { task, assignedToAnother } = await create_task(actor, {
    title,
    due_date: due,
    priority,
    assigned_to: assignedTo,
    lead_id: leadId,
  });

  const lines = [
    `Task created: "${task.title}"`,
    `- Due: ${task.due_date}`,
    `- Priority: ${task.priority}`,
    `- Owner: ${task.assigned_to_name ?? actor.name ?? 'you'}`,
  ];
  if (task.lead_name) lines.push(`- Deal: ${task.lead_name}`);
  lines.push(assignedToAnother ? '\nI notified the assignee.' : "\nIt's on your board now.");

  return {
    reply: lines.join('\n'),
    intent: 'task_create',
    meetingIds: [],
    mutated: true,
    changed: 'tasks',
  };
}

async function handleTaskUpdate(actor: SchedulingActor, message: string): Promise<ChatbotReply> {
  const target = resolveTaskTarget(actor, message);
  if ('error' in target) {
    return { reply: target.error, intent: 'task_update', meetingIds: [], mutated: false };
  }

  const q = message.toLowerCase();
  const patch: {
    title?: string;
    status?: string;
    priority?: string;
    due_date?: string;
    assigned_to?: number;
  } = {};

  if (/\b(reopen|re-open|not done|undone|pending|back to pending)\b/.test(q)) patch.status = 'pending';
  else if (/\b(in progress|in-progress|started|start|working on|begin)\b/.test(q)) patch.status = 'in_progress';
  else if (/\b(complete|completed|finish|finished|done|close)\b/.test(q)) patch.status = 'completed';
  else {
    const s = q.match(/\bstatus\s*(?:to|as|:|=)?\s*(pending|in[ _-]?progress|completed)\b/);
    if (s) patch.status = s[1].replace(/[ _-]/g, '') === 'inprogress' ? 'in_progress' : s[1];
  }

  const priority = extractPriority(message);
  if (priority) patch.priority = priority;

  const due = extractDate(message);
  if (due) patch.due_date = due;

  const assignees = resolveEmployeeIds(message);
  if (assignees.length === 1) patch.assigned_to = assignees[0];

  if (Object.keys(patch).length === 0) {
    return {
      reply:
        'What should change on that task? I can complete it, reopen it, set its priority, ' +
        'move its due date or (as an admin) reassign it. E.g. "Complete task 4" or ' +
        '"Move task 4 to tomorrow".',
      intent: 'task_update',
      meetingIds: [],
      mutated: false,
    };
  }

  const { task, changes } = await update_task(actor, target.id, patch);

  const summary = changes.length
    ? changes.map((c) => `- ${c}`).join('\n')
    : '- saved';
  return {
    reply:
      `Updated task #${task.id} "${task.title}".\n${summary}\n- Due: ${task.due_date} ` +
      `| Priority: ${task.priority} | Status: ${task.status}` +
      (task.assigned_to_name ? ` | Owner: ${task.assigned_to_name}` : ''),
    intent: 'task_update',
    meetingIds: [],
    mutated: true,
    changed: 'tasks',
  };
}

async function handleTaskDelete(actor: SchedulingActor, message: string): Promise<ChatbotReply> {
  const target = resolveTaskTarget(actor, message);
  if ('error' in target) {
    return { reply: target.error, intent: 'task_delete', meetingIds: [], mutated: false };
  }
  const { task } = await delete_task(actor, target.id);
  return {
    reply: `Deleted task #${target.id} "${task.title}".`,
    intent: 'task_delete',
    meetingIds: [],
    mutated: true,
    changed: 'tasks',
  };
}

// ---- Lead / client writes -------------------------------------------------

async function handleLeadUpdate(actor: SchedulingActor, message: string): Promise<ChatbotReply> {
  const leadId = findLeadId(actor, message);
  if (!leadId) {
    return {
      reply:
        'Which client should I update? Try: Set client "Restaurant ABC" status to Negotiation, ' +
        'or "Change deal 12 value to 50000".',
      intent: 'lead_update',
      meetingIds: [],
      mutated: false,
    };
  }

  const patch: {
    status?: string;
    priority?: string;
    estimated_value?: number;
    probability?: number;
    expected_close_date?: string;
    region?: string;
  } = {};

  const status = extractLeadStatus(message);
  if (status) patch.status = status;

  const priority = extractPriority(message);
  if (priority) patch.priority = priority;

  const money = extractMoney(message);
  if (money !== null) patch.estimated_value = money;

  const percent = extractPercent(message);
  if (percent !== null) patch.probability = percent;

  const region = extractRegion(message);
  if (region) patch.region = region;

  const date = extractDate(message);
  if (date && /\b(close|closing|expected)\b/.test(message.toLowerCase())) {
    patch.expected_close_date = date;
  }

  const { lead, changes } = await update_lead(actor, leadId, patch);
  return {
    reply:
      `Updated ${lead.name}${lead.company ? ` (${lead.company})` : ''}:\n` +
      changes.map((c) => `- ${c}`).join('\n') +
      `\n\nStatus: ${lead.status} | Priority: ${lead.priority} | Value: ${formatMoney(
        lead.estimated_value
      )}` +
      (lead.assigned_to_name ? ` | Owner: ${lead.assigned_to_name}` : ''),
    intent: 'lead_update',
    meetingIds: [],
    mutated: true,
    changed: 'leads',
  };
}

async function handleLeadNote(actor: SchedulingActor, message: string): Promise<ChatbotReply> {
  const leadId = findLeadId(actor, message);
  if (!leadId) {
    return {
      reply:
        'Which client is the note for? Try: Add a note to "Restaurant ABC" saying we agreed ' +
        'a follow-up call next week.',
      intent: 'lead_note',
      meetingIds: [],
      mutated: false,
    };
  }
  const body = extractBody(message);
  if (!body || body.length < 2) {
    return {
      reply: 'What should the note say? Try: Add a note to "Restaurant ABC": they want a demo.',
      intent: 'lead_note',
      meetingIds: [],
      mutated: false,
    };
  }

  const { lead } = await add_lead_note(actor, leadId, body);
  return {
    reply: `Note added to ${lead.name}${lead.company ? ` (${lead.company})` : ''}: "${body}"`,
    intent: 'lead_note',
    meetingIds: [],
    mutated: true,
    changed: 'leads',
  };
}

async function handleLeadAssign(actor: SchedulingActor, message: string): Promise<ChatbotReply> {
  const leadId = findLeadId(actor, message);
  if (!leadId) {
    return {
      reply: 'Which client should I reassign? Try: Assign client "Restaurant ABC" to Sarah.',
      intent: 'lead_assign',
      meetingIds: [],
      mutated: false,
    };
  }

  const assignees = resolveEmployeeIds(message);
  if (assignees.length === 0) {
    return {
      reply:
        'Who should own it? Try: Assign client "Restaurant ABC" to Sarah. ' +
        '(Say "unassign" to remove the current owner.)',
      intent: 'lead_assign',
      meetingIds: [],
      mutated: false,
    };
  }
  if (assignees.length > 1) {
    return {
      reply: 'Please name exactly one owner, e.g. "Assign client ABC to Sarah".',
      intent: 'lead_assign',
      meetingIds: [],
      mutated: false,
    };
  }

  const { lead, assigneeName, unchanged } = await assign_lead(actor, leadId, assignees[0]);
  if (unchanged) {
    return {
      reply: `${lead.name} is already owned by ${lead.assigned_to_name ?? 'that person'}.`,
      intent: 'lead_assign',
      meetingIds: [],
      mutated: false,
    };
  }
  return {
    reply: `${lead.name}${lead.company ? ` (${lead.company})` : ''} is now owned by ${
      assigneeName ?? 'the new owner'
    }. I notified them and the admins.`,
    intent: 'lead_assign',
    meetingIds: [],
    mutated: true,
    changed: 'leads',
  };
}

// ---- Complaint writes -----------------------------------------------------

async function findComplaintOrReply(
  user: UserPayload,
  message: string,
  intent: SchedulingIntent,
  status: 'Active' | 'Resolved'
): Promise<ChatbotReply | { complaint: any }> {
  const rows = await listComplaints(user, status);
  const { hit, options } = matchComplaint(rows as any[], message);
  if (hit) return { complaint: hit };
  if (options && options.length > 1) {
    return {
      reply:
        `That could be more than one complaint: ` +
        options.map((o: any) => `${o.client_name}`).join(', ') +
        '. Please name the client exactly.',
      intent,
      meetingIds: [],
      mutated: false,
    };
  }
  return {
    reply:
      `I could not find a ${status.toLowerCase()} complaint matching that client in your scope. ` +
      'Try "show active complaints" first.',
    intent,
    meetingIds: [],
    mutated: false,
  };
}

async function handleComplaintResolve(actor: SchedulingActor, message: string): Promise<ChatbotReply> {
  const user = asUserPayload(actor);
  const found = await findComplaintOrReply(user, message, 'complaint_resolve', 'Active');
  if ('reply' in found) return found;

  const ok = await resolveComplaint(user, found.complaint.id);
  if (!ok) {
    return {
      reply: `I could not resolve the complaint for ${found.complaint.client_name}. It may already be closed or outside your access.`,
      intent: 'complaint_resolve',
      meetingIds: [],
      mutated: false,
    };
  }
  return {
    reply: `Resolved the complaint for ${found.complaint.client_name}${
      found.complaint.company ? ` (${found.complaint.company})` : ''
    }. It has moved to the Resolved tab.`,
    intent: 'complaint_resolve',
    meetingIds: [],
    mutated: true,
    changed: 'all',
  };
}

async function handleComplaintReply(actor: SchedulingActor, message: string): Promise<ChatbotReply> {
  const user = asUserPayload(actor);
  const found = await findComplaintOrReply(user, message, 'complaint_reply', 'Active');
  if ('reply' in found) return found;

  const body = extractBody(message);
  if (!body || body.length < 2) {
    return {
      reply:
        'What should I tell the client? Try: Reply to the complaint for "Restaurant ABC" ' +
        'saying we are sending a technician tomorrow.',
      intent: 'complaint_reply',
      meetingIds: [],
      mutated: false,
    };
  }

  const sent = await sendStaffMessage(user, found.complaint.id, body);
  if (!sent) {
    return {
      reply: 'I could not send that message. Please try again from the Complaints page.',
      intent: 'complaint_reply',
      meetingIds: [],
      mutated: false,
    };
  }
  return {
    reply: `Reply sent to ${found.complaint.client_name}${
      found.complaint.company ? ` (${found.complaint.company})` : ''
    }: "${body}"`,
    intent: 'complaint_reply',
    meetingIds: [],
    mutated: true,
    changed: 'all',
  };
}

// ---- Routing rules + automations ------------------------------------------

function parseRuleField(message: string): { field_name: string; field_value: string } | null {
  const q = message.toLowerCase();
  const field = /\bcompany\b/.test(q) ? 'company' : /\bsource\b/.test(q) ? 'source' : 'region';

  const quoted = message.match(/["“”]([^"“”]{1,60})["“”]/);
  if (quoted) return { field_name: field, field_value: quoted[1].trim() };

  if (field === 'region') {
    const region = REGION_VALUES.find((r) => new RegExp(`\\b${r.toLowerCase()}\\b`).test(q));
    return region ? { field_name: 'region', field_value: region } : null;
  }

  const m = message.match(new RegExp(`\\b${field}\\s+(.{2,60}?)\\s+(?:to|for|assign)`, 'i'));
  return m ? { field_name: field, field_value: m[1].trim() } : null;
}

async function handleRuleCreate(actor: SchedulingActor, message: string): Promise<ChatbotReply> {
  const parsed = parseRuleField(message);
  const assignees = resolveEmployeeIds(message);

  if (!parsed || assignees.length !== 1) {
    return {
      reply:
        'A routing rule needs a field, a value and exactly one assignee. Try: ' +
        'Add a routing rule: region West to Sarah, or "Create a routing rule for source ' +
        'Website assign to Faisal".',
      intent: 'rule_create',
      meetingIds: [],
      mutated: false,
    };
  }

  const { rule } = await create_assignment_rule(actor, {
    field_name: parsed.field_name,
    field_value: parsed.field_value,
    assign_to_user_id: assignees[0],
  });

  return {
    reply:
      `Routing rule created: ${rule.field_name} = "${rule.field_value}" -> ` +
      `${rule.assign_to_name ?? 'assignee'} (priority ${rule.priority}, ` +
      `${rule.is_active ? 'active' : 'inactive'}).`,
    intent: 'rule_create',
    meetingIds: [],
    mutated: true,
    changed: 'staff',
  };
}

async function handleRuleToggle(actor: SchedulingActor, message: string): Promise<ChatbotReply> {
  const idMatch = message.match(/\brules?\s*#?\s*(\d+)\b/i) || message.match(/#\s*(\d+)\b/);
  if (!idMatch) {
    return {
      reply: 'Which routing rule? Say "disable routing rule 3". Ask "show routing rules" for the list.',
      intent: 'rule_toggle',
      meetingIds: [],
      mutated: false,
    };
  }
  const q = message.toLowerCase();
  const off = /\b(disable|deactivate|turn off|switch off|pause|stop)\b/.test(q);
  const { rule } = await set_assignment_rule_active(actor, Number(idMatch[1]), !off);
  return {
    reply: `Routing rule #${rule.id} (${rule.field_name} = "${rule.field_value}") is now ${
      rule.is_active ? 'active' : 'inactive'
    }.`,
    intent: 'rule_toggle',
    meetingIds: [],
    mutated: true,
    changed: 'staff',
  };
}

async function handleRuleDelete(actor: SchedulingActor, message: string): Promise<ChatbotReply> {
  const idMatch = message.match(/\brules?\s*#?\s*(\d+)\b/i) || message.match(/#\s*(\d+)\b/);
  if (!idMatch) {
    return {
      reply: 'Which routing rule? Say "delete routing rule 3". Ask "show routing rules" for the list.',
      intent: 'rule_delete',
      meetingIds: [],
      mutated: false,
    };
  }
  const { rule } = await delete_assignment_rule(actor, Number(idMatch[1]));
  return {
    reply: `Deleted routing rule #${rule.id} (${rule.field_name} = "${rule.field_value}").`,
    intent: 'rule_delete',
    meetingIds: [],
    mutated: true,
    changed: 'staff',
  };
}

function handleAutomationToggle(actor: SchedulingActor, message: string): ChatbotReply {
  const idMatch = message.match(/\bautomations?\s*#?\s*(\d+)\b/i) || message.match(/#\s*(\d+)\b/);
  if (!idMatch) {
    return {
      reply:
        'Which automation? Say "disable automation 2". Ask "show automations" for the list.',
      intent: 'automation_toggle',
      meetingIds: [],
      mutated: false,
    };
  }
  const q = message.toLowerCase();
  const off = /\b(disable|deactivate|turn off|switch off|pause|stop)\b/.test(q);
  const { rule } = set_automation_rule_active(actor, Number(idMatch[1]), !off);
  return {
    reply: `Automation #${rule.id}${rule.name ? ` "${rule.name}"` : ''} is now ${
      rule.is_active ? 'active' : 'inactive'
    }.`,
    intent: 'automation_toggle',
    meetingIds: [],
    mutated: true,
    changed: 'all',
  };
}

// ---- Expanded reads -------------------------------------------------------

function handleEmployeesList(actor: SchedulingActor): ChatbotReply {
  const staff = list_staff(actor);
  const admins = staff.filter((s) => s.role === 'admin');
  const employees = staff.filter((s) => s.role !== 'admin');

  const render = (rows: typeof staff) =>
    rows.map((s) => `- ${s.name}${s.email ? ` <${s.email}>` : ''}`).join('\n') || '  (none)';

  return ok(
    `Team directory (${staff.length} people):\n\n` +
      `Admins:\n${render(admins)}\n\nEmployees:\n${render(employees)}\n\n` +
      `Ask "what is Sarah working on?" for someone's workload.`,
    'employees_list'
  );
}

function handleEmployeeWorkload(actor: SchedulingActor, message: string): ChatbotReply {
  const mentioned = resolveEmployeeIds(message);
  if (mentioned.length > 1) {
    return ok('Please ask about one person at a time.', 'employee_workload');
  }

  const targetId = mentioned.length === 0 ? actor.id : mentioned[0];
  const { employee, clients, tasks, counts } = get_employee_workload(actor, targetId);

  const clientLines = clients.length
    ? clients
        .slice(0, 12)
        .map((c: any) => `- ${c.name}${c.company ? ` (${c.company})` : ''} - ${c.status} - ${formatMoney(c.estimated_value)}`)
        .join('\n')
    : '  No clients assigned.';

  const taskLines = tasks.length
    ? tasks.slice(0, 12).map(taskLine).join('\n')
    : '  No open tasks.';

  return ok(
    `${employee.name} (${employee.role}) - workload:\n\n` +
      `Clients (${clients.length} shown, highest value first):\n${clientLines}\n\n` +
      `Open tasks:\n${taskLines}\n\n` +
      `Task totals - open: ${counts.pending + counts.inProgress}, in progress: ${counts.inProgress}, ` +
      `overdue: ${counts.overdue}, completed: ${counts.completed}.`,
    'employee_workload'
  );
}

async function handleComplaintsActive(actor: SchedulingActor): Promise<ChatbotReply> {
  const rows = (await listComplaints(asUserPayload(actor), 'Active')) as any[];
  if (rows.length === 0) return ok('There are no active complaints in your scope.', 'complaints_active');

  const lines = rows
    .slice(0, 15)
    .map(
      (c) =>
        `- ${c.client_name}${c.company ? ` (${c.company})` : ''}${c.unread_count ? ` - ${c.unread_count} unread` : ''}` +
        `${c.assigned_to_name ? ` - handler: ${c.assigned_to_name}` : ''}`
    );

  return ok(
    `Active complaints (${rows.length}):\n\n${lines.join('\n')}\n\n` +
      `Say "resolve the complaint for <client>" or "reply to the complaint for <client>: <message>".`,
    'complaints_active'
  );
}

async function handleComplaintsTotals(actor: SchedulingActor): Promise<ChatbotReply> {
  const user = asUserPayload(actor);
  const active = (await listComplaints(user, 'Active')) as any[];
  const resolved = (await listComplaints(user, 'Resolved')) as any[];

  const unread = active.reduce((sum, c) => sum + (Number(c.unread_count) || 0), 0);
  const busiest = [...active]
    .filter((c) => c.assigned_to_name)
    .reduce<Record<string, number>>((acc, c) => {
      acc[c.assigned_to_name] = (acc[c.assigned_to_name] || 0) + 1;
      return acc;
    }, {});

  const busiestLines = Object.entries(busiest)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name, count]) => `- ${name}: ${count}`)
    .join('\n');

  return ok(
    `Complaints in your scope:\n\n` +
      `Active: ${active.length}\nResolved: ${resolved.length}\nUnread client messages: ${unread}\n\n` +
      (busiestLines ? `Active by handler:\n${busiestLines}\n\n` : '') +
      `Say "show active complaints" for the list.`,
    'complaints_totals'
  );
}

async function handleComplaintHistory(actor: SchedulingActor, message: string): Promise<ChatbotReply> {
  const user = asUserPayload(actor);
  const active = (await listComplaints(user, 'Active')) as any[];
  const resolved = (await listComplaints(user, 'Resolved')) as any[];
  const { hit, options } = matchComplaint([...active, ...resolved], message);

  if (!hit) {
    return ok(
      options && options.length
        ? `That could be more than one complaint: ${options.map((o: any) => o.client_name).join(', ')}. Please name the client exactly.`
        : 'I could not find a complaint for that client in your scope. Try "show active complaints".',
      'complaint_history'
    );
  }

  const history = (await getComplaintHistory(user, hit.id)) as any[] | null;
  if (!history) {
    return ok('I could not load that complaint thread.', 'complaint_history');
  }

  const lines = history
    .slice(-12)
    .map((h) => {
      if (h.kind === 'event') {
        const who = h.actor_name ? ` by ${h.actor_name}` : '';
        return `- [${h.event_type}]${who}${h.note ? `: ${h.note}` : ''}`;
      }
      const who = h.sender_type === 'client' ? h.client_name ?? 'Client' : h.sender_name ?? 'Staff';
      return `- ${who}: ${h.body ?? ''}`;
    })
    .join('\n');

  return ok(
    `Complaint history for ${hit.client_name}${hit.company ? ` (${hit.company})` : ''} ` +
      `[${hit.status}]:\n\n${lines || '  No messages yet.'}`,
    'complaint_history'
  );
}

async function handleRulesList(actor: SchedulingActor): Promise<ChatbotReply> {
  const rules = await list_assignment_rules(actor);
  if (rules.length === 0) return ok('No routing rules configured yet.', 'rules_list');

  const lines = rules.map(
    (r: any) =>
      `- #${r.id} ${r.field_name} = "${r.field_value}" -> ${r.assign_to_name ?? 'assignee'} ` +
      `(priority ${r.priority}, ${r.is_active ? 'active' : 'inactive'})`
  );

  return ok(
    `Routing rules (${rules.length}), highest priority first:\n\n${lines.join('\n')}\n\n` +
      `Say "disable routing rule <id>" or "add a routing rule: region West to Sarah".`,
    'rules_list'
  );
}

function handleAutomationsList(actor: SchedulingActor): ChatbotReply {
  const rules = list_automation_rules(actor);
  if (rules.length === 0) return ok('No automations configured yet.', 'automations_list');

  const lines = rules.map(
    (r: any) =>
      `- #${r.id} ${r.name ?? r.trigger_event ?? 'automation'} ` +
      `(${r.is_active ? 'active' : 'inactive'})`
  );

  return ok(
    `Automations (${rules.length}):\n\n${lines.join('\n')}\n\n` +
      `Say "disable automation <id>" to pause one.`,
    'automations_list'
  );
}

function handleTopDeals(actor: SchedulingActor, message: string): ChatbotReply {
  const limitMatch = message.match(/\b(\d{1,2})\b/);
  const limit = limitMatch ? Math.min(50, Math.max(1, Number(limitMatch[1]))) : 10;
  const deals = list_top_deals(actor, limit);
  if (deals.length === 0) return ok('There are no open deals in your scope.', 'crm_top_deals');

  const lines = deals.map(
    (d) =>
      `- ${d.name}${d.company ? ` (${d.company})` : ''} - ${formatMoney(d.estimated_value)} ` +
      `- ${d.probability}% - ${d.status}` +
      (d.expected_close_date ? ` - closes ${d.expected_close_date}` : '') +
      (d.assigned_to_name ? ` - ${d.assigned_to_name}` : '')
  );

  return ok(
    `Biggest open deals (top ${deals.length}):\n\n${lines.join('\n')}`,
    'crm_top_deals'
  );
}

function handleDealsClosingSoon(actor: SchedulingActor, message: string): ChatbotReply {
  const daysMatch = message.match(/\b(\d{1,3})\s*days?\b/);
  const monthMatch = /\bthis month\b/.test(message.toLowerCase());
  const days = daysMatch ? Number(daysMatch[1]) : monthMatch ? 31 : 30;

  const deals = list_deals_closing_soon(actor, days);
  if (deals.length === 0) {
    return ok(`No open deals are expected to close in the next ${days} days.`, 'crm_closing_soon');
  }

  const lines = deals.map(
    (d) =>
      `- ${d.expected_close_date} - ${d.name}${d.company ? ` (${d.company})` : ''} - ` +
      `${formatMoney(d.estimated_value)} - ${d.probability}%` +
      (d.assigned_to_name ? ` - ${d.assigned_to_name}` : '')
  );

  const total = deals.reduce((sum, d) => sum + Number(d.estimated_value || 0), 0);
  return ok(
    `Deals closing in the next ${days} days (${deals.length}, ${formatMoney(total)}):\n\n${lines.join('\n')}`,
    'crm_closing_soon'
  );
}

function handleProposals(actor: SchedulingActor): ChatbotReply {
  const proposals = list_proposals(actor, { limit: 15 });
  if (proposals.length === 0) return ok('There are no proposals in your scope.', 'crm_proposals');

  const lines = proposals.map(
    (p) =>
      `- ${p.title ?? `Proposal #${p.id}`} - ${p.status}` +
      (p.total_amount !== null && p.total_amount !== undefined
        ? ` - ${formatMoney(p.total_amount)}`
        : '') +
      (p.lead_name ? ` - ${p.lead_name}` : p.company_name ? ` - ${p.company_name}` : '')
  );

  return ok(`Proposals (${proposals.length}):\n\n${lines.join('\n')}`, 'crm_proposals');
}

function handleForecast(actor: SchedulingActor): ChatbotReply {
  const rows = get_pipeline_forecast(actor);
  if (rows.length === 0) return ok('There is no open pipeline in your scope.', 'crm_forecast');

  const total = rows.reduce((sum, r) => sum + Number(r.total_value || 0), 0);
  const weighted = rows.reduce((sum, r) => sum + Number(r.weighted_value || 0), 0);
  const lines = rows.map(
    (r) =>
      `- ${r.status}: ${r.deal_count} deal${r.deal_count === 1 ? '' : 's'} - ` +
      `${formatMoney(r.total_value)} (weighted ${formatMoney(r.weighted_value)})`
  );

  return ok(
    `Pipeline by stage:\n\n${lines.join('\n')}\n\n` +
      `Total open: ${formatMoney(total)} | Weighted forecast: ${formatMoney(weighted)}`,
    'crm_forecast'
  );
}

function handleConversion(actor: SchedulingActor): ChatbotReply {
  const s = get_conversion_stats(actor);
  return ok(
    `Win / loss conversion:\n\n` +
      `Won: ${s.won_count} (${formatMoney(s.won_value)})\n` +
      `Lost: ${s.lost_count} (${formatMoney(s.lost_value)})\n` +
      `Open: ${s.open_count}\n` +
      `Win rate: ${s.win_rate}% of decided deals`,
    'crm_conversion'
  );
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
    'How many clients by status?',
    'Show me my biggest deals',
    'Which deals are closing this month?',
    'Show me the pipeline forecast',
    'What is our win rate?',
    'Tell me about <client name>',
    'Give me the team directory',
  ];

  const complaintsExamples = [
    'Show me active complaints',
    'How many complaints do we have?',
    'Show the complaint history for <client>',
  ];

  const writeExamples = [
    'Add a task "Call Restaurant ABC" tomorrow',
    'Complete task 4',
    'Add a note to <client>: they want a demo',
    'Set client <name> status to Negotiation',
    ...(actor.role === 'admin'
      ? [
          'Assign client <name> to Sarah',
          'Show routing rules',
          'Add a routing rule: region West to Sarah',
          'Disable automation 2',
          'Schedule a meeting "Client discussion" with Restaurant ABC tomorrow at 6 PM with Sarah',
          'Reassign meeting 3 to Sarah',
        ]
      : ['Schedule a meeting "Client review" tomorrow at 4 PM']),
  ];

  return {
    reply:
      `Hi ${actor.name ?? 'there'} - I answer questions about your clients, employees, schedule, ` +
      `tasks, deals, complaints and analytics, using only the records you are authorized to see. ` +
      `I can also make changes for you (add tasks and notes, update clients, resolve complaints).\n\n` +
      `Meetings:\n${scheduleExamples.map((e) => `- ${e}`).join('\n')}\n\n` +
      `Tasks:\n${taskExamples.map((e) => `- ${e}`).join('\n')}` +
      (actor.role === 'admin' ? '\n- What tasks does Sarah have?\n' : '\n') +
      `\nCRM numbers:\n${crmExamples.map((e) => `- ${e}`).join('\n')}\n\n` +
      `Complaints:\n${complaintsExamples.map((e) => `- ${e}`).join('\n')}\n\n` +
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
      // ---- Expanded CRM assistant -------------------------------------------
      case 'task_create':
        return await handleTaskCreate(actor, text);
      case 'task_update':
        return await handleTaskUpdate(actor, text);
      case 'task_delete':
        return await handleTaskDelete(actor, text);
      case 'lead_update':
        return await handleLeadUpdate(actor, text);
      case 'lead_note':
        return await handleLeadNote(actor, text);
      case 'lead_assign':
        return await handleLeadAssign(actor, text);
      case 'complaint_resolve':
        return await handleComplaintResolve(actor, text);
      case 'complaint_reply':
        return await handleComplaintReply(actor, text);
      case 'complaints_active':
        return await handleComplaintsActive(actor);
      case 'complaints_totals':
        return await handleComplaintsTotals(actor);
      case 'complaint_history':
        return await handleComplaintHistory(actor, text);
      case 'rule_create':
        return await handleRuleCreate(actor, text);
      case 'rule_toggle':
        return await handleRuleToggle(actor, text);
      case 'rule_delete':
        return await handleRuleDelete(actor, text);
      case 'rules_list':
        return await handleRulesList(actor);
      case 'automation_toggle':
        return handleAutomationToggle(actor, text);
      case 'automations_list':
        return handleAutomationsList(actor);
      case 'employees_list':
        return handleEmployeesList(actor);
      case 'employee_workload':
        return handleEmployeeWorkload(actor, text);
      case 'crm_top_deals':
        return handleTopDeals(actor, text);
      case 'crm_closing_soon':
        return handleDealsClosingSoon(actor, text);
      case 'crm_proposals':
        return handleProposals(actor);
      case 'crm_forecast':
        return handleForecast(actor);
      case 'crm_conversion':
        return handleConversion(actor);
      default:
        // Last chance: the message may name a client without using the word
        // "client" (e.g. "tell me about Marcus Sterling"). Resolve it against
        // the caller's own book before giving up.
        if (looksLikeClientLookup(actor, text)) {
          return handleCrmClientProfile(actor, text);
        }
        return {
          reply:
            'I can answer questions about your meetings, clients, employees, tasks, deals, ' +
            'complaints and analytics - and I can make changes for you.\n\n' +
            'Try: "what meetings do I have today", "what tasks are due today", ' +
            '"show me my biggest deals", "which deals are closing this month", ' +
            '"show me active complaints", "add a task to call Restaurant ABC tomorrow", ' +
            'or "set client <name> status to Negotiation".',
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
    'Show me my biggest deals',
  ];

  if (actor.role !== 'admin') {
    return [
      ...scheduling.slice(0, 2),
      'Add a task "Call client" tomorrow',
      business[0],
      'Which clients am I handling?',
      tasks[1],
      'Show me active complaints',
    ];
  }

  return [
    ...scheduling.slice(0, 2),
    tasks[0],
    tasks[1],
    business[0],
    'Which deals are closing this month?',
    'Show me active complaints',
    'Show routing rules',
    'Schedule a meeting "Client discussion" with Restaurant ABC tomorrow at 6 PM with Sarah',
  ];
}
