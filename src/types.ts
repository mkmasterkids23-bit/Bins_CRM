export type UserRole = 'admin' | 'employee' | 'client';

export interface User {
  id: number;
  name: string;
  email: string;
  role: UserRole;
  created_at?: string;
  active_lead_count?: number;
}

export type LeadStatus =
  | 'New'
  | 'Contacted'
  | 'Demo Scheduled'
  | 'Negotiation'
  | 'Closed Won'
  | 'Closed Lost';

export type LeadRegion = 'West' | 'East' | 'North' | 'South' | 'Other';

export interface Lead {
  id: number;
  name: string;
  email: string;
  phone: string;
  company: string | null;
  message: string | null;
  region: LeadRegion;
  source: string;
  status: LeadStatus;
  priority?: 'High' | 'Medium' | 'Low';
  estimated_value?: number;
  probability?: number;
  expected_close_date?: string | null;
  company_id?: number | null;
  contact_id?: number | null;
  company_name_full?: string | null;
  company_domain?: string | null;
  contact_name_full?: string | null;
  contact_role?: string | null;
  contact_phone?: string | null;
  ai_score?: number;
  risk_level?: 'Low' | 'Medium' | 'High';
  risk_reasons?: string | string[];
  timeline_summary?: string | null;
  handoff_packet?: string | any | null;
  notes_count?: number;
  emails_count?: number;
  tasks_count?: number;
  pending_tasks_count?: number;
  company_industry?: string | null;
  assigned_to: number | null;
  assigned_to_name?: string | null;
  assigned_to_email?: string | null;
  /** Admin-picked flag: this lead is being actively worked on (Final Leads). */
  is_final?: number | boolean | null;
  /** Comma-joined snapshot of the website types the client selected (list rows). */
  website_requirements?: string | null;
  created_at: string;
  updated_at: string;
}

/** One website type the client selected on the public intake form. */
export interface LeadRequirement {
  checklist_id: number;
  label: string;
}

/**
 * Everyone responsible for a lead: the primary owner plus any co-owners the
 * website-type routing added when the client picked several website types.
 */
export interface LeadAssignmentMember {
  id: number;
  name: string;
  role: string;
  /** 1 for the primary owner, 0 for a website-type co-owner. */
  is_primary: number;
}

export interface Company {
  id: number;
  name: string;
  domain?: string | null;
  industry?: string | null;
  size?: string | null;
  contacts_count?: number;
  deals_count?: number;
  total_pipeline_value?: number;
  created_at: string;
}

export interface Contact {
  id: number;
  company_id?: number | null;
  company_name?: string | null;
  company_domain?: string | null;
  name: string;
  email: string;
  phone?: string | null;
  role_title?: string | null;
  tags?: string | null;
  notes?: string | null;
  deals_count?: number;
  created_at: string;
}

export interface Task {
  id: number;
  lead_id?: number | null;
  contact_id?: number | null;
  lead_name?: string | null;
  lead_company?: string | null;
  title: string;
  due_date: string;
  /** `in_progress` was added alongside the existing pending/completed pair. */
  status: 'pending' | 'in_progress' | 'completed';
  priority: 'low' | 'medium' | 'high';
  assigned_to?: number | null;
  assigned_to_name?: string | null;
  created_at: string;
  completed_at?: string | null;
}

export interface DealTimelineSummary {
  executiveBriefing: string;
  currentMomentum: 'strong' | 'steady' | 'at-risk';
  keyNeeds: string[];
  keyRisks: string[];
  recommendedNextStep: string;
}

export interface WonHandoffPacket {
  clientName: string;
  companyName: string;
  contractValue: number;
  closedDate: string;
  salesRep: string;
  problemStatement: string;
  promisedDeliverables: string[];
  timelineMilestones: string[];
  keyStakeholders: Array<{ name: string; role: string; contact: string }>;
  technicalRequirements: string[];
  first30DaysChecklist: string[];
}

export interface DealRiskAssessment {
  ai_score: number;
  risk_level: 'Low' | 'Medium' | 'High';
  risk_reasons: string[];
  mitigation_steps: string[];
  velocity: 'fast' | 'normal' | 'stalled';
}

export interface ActivityNote {
  id: number;
  lead_id: number;
  author_id: number;
  author_name: string;
  author_role?: string;
  type?: 'call' | 'email' | 'meeting' | 'note';
  sentiment?: 'positive' | 'neutral' | 'negative';
  summary?: string | null;
  note: string;
  created_at: string;
}

export interface Notification {
  id: number;
  user_id: number;
  /** Null for a task or meeting that is not tied to a client. */
  lead_id: number | null;
  meeting_id?: number | null;
  task_id?: number | null;
  /** What the notification is about; drives the icon and where a click goes. */
  type?: 'lead' | 'client' | 'task' | 'meeting' | 'complaint' | 'assignment';
  message: string;
  is_read: number;
  created_at: string;
  lead_name?: string | null;
  lead_company?: string | null;
  meeting_title?: string | null;
  task_title?: string | null;
}

export interface AssignmentRule {
  id: number;
  field_name: string;
  field_value: string;
  assign_to_user_id: number;
  assign_to_name?: string;
  assign_to_email?: string;
  priority: number;
  is_active: number | boolean;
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

export interface EmailLog {
  id: number;
  lead_id: number;
  workflow_id?: number | null;
  workflow_name?: string | null;
  lead_name?: string;
  lead_company?: string | null;
  recipient_email: string;
  recipient_name: string;
  subject: string;
  body: string;
  status: string;
  sent_at: string;
}

/** One row of the admin's website-type → employee routing matrix. */
export interface WebsiteTypeAssignment {
  id: number;
  label: string;
  enabled: number;
  sort_order: number;
  /** Employees the admin assigned to build this kind of website. */
  employee_ids: number[];
}

/** GET/PUT /api/admin/website-type-assignments payload. */
export interface WebsiteTypeRouting {
  types: WebsiteTypeAssignment[];
  employees: Array<{ id: number; name: string; email: string; role?: string }>;
  /** Admin user ids — must always stay routed so they can receive projects. */
  admins?: number[];
}

export interface DashboardActivity {
  id: number;
  lead_id: number;
  lead_name: string;
  lead_company?: string | null;
  author_name: string;
  author_role?: string;
  note: string;
  created_at: string;
}

export interface RegionMetric {
  region: LeadRegion | string;
  lead_count: number;
  total_value: number;
  active_rep_name?: string;
}

export interface AdminDashboardStats {
  role: 'admin';
  totalLeads: number;
  unassignedLeads: number;
  totalPipelineValue: number;
  wonRevenue: number;
  winRate: number;
  avgDealSize: number;
  statusCounts: Record<LeadStatus, number>;
  employeeBreakdown: Array<{
    id: number;
    name: string;
    email: string;
    lead_count: number;
    pipeline_value?: number;
    pending_tasks?: number;
    completed_tasks?: number;
    total_tasks?: number;
    demo_count?: number;
    submission_count?: number;
    active_complaints?: number;
    total_complaints?: number;
    resolved_complaints?: number;
    reopened_complaints?: number;
  }>;
  regionBreakdown: RegionMetric[];
  recentActivity: DashboardActivity[];
  totalEmailsSent: number;
  // --- Redesign additions (all computed live server-side) ---
  totalEmployees?: number;
  adminCount?: number;
  employeeCount?: number;
  newClients?: { last7: number; last30: number };
  clientTrend?: Array<{ month: string; label: string; count: number }>;
  complaints?: ComplaintTotals;
  tasksOverview?: { total: number; completed: number; pending: number };
}

/** Complaint status counts, always aggregated from the complaint tables. */
export interface ComplaintTotals {
  total: number;
  active: number;
  resolved: number;
  reopened: number;
  reopenedComplaints: number;
}

export type ComplaintEventType = 'opened' | 'reassigned' | 'closed' | 'reopened';

/** One row of a complaint's merged conversation + status-change timeline. */
export interface ComplaintHistoryEntry {
  id: string;
  kind: 'message' | 'event';
  created_at: string;
  /** Cross-conversation timelines (employee profile history) only. */
  complaint_id?: string;
  client_name?: string | null;
  sender_type?: 'staff' | 'client';
  sender_name?: string | null;
  body?: string;
  event_type?: ComplaintEventType;
  actor_type?: 'staff' | 'client' | 'system';
  actor_name?: string | null;
  note?: string | null;
  from_status?: string | null;
  to_status?: string | null;
  from_assignee_name?: string | null;
  to_assignee_name?: string | null;
}

/** Complaint summary row for the admin's employee profile / history tabs. */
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

/** GET /api/users/:id/stats — employee performance cards. */
export interface EmployeeProfileStats {
  employee: { id: number; name: string; email: string; role: UserRole; created_at: string };
  cards: {
    totalClients: number;
    demos: number;
    submissions: number;
    wonClients: number;
    activePipeline: number;
    wonRevenue: number;
    tasks: number;
    tasksCompleted: number;
    tasksPending: number;
    complaintsHandled: number;
    complaintsOpen: number;
    complaintsClosed: number;
    complaintsReopened: number;
    reopenEvents: number;
  };
  statusCounts: Record<LeadStatus, number>;
  complaints: ComplaintTotals;
  recentClients: Array<{
    id: number;
    name: string;
    company: string | null;
    status: LeadStatus;
    priority?: string;
    estimated_value?: number;
    created_at: string;
  }>;
  recentTasks: Array<{
    id: number;
    title: string;
    due_date: string;
    status: 'pending' | 'completed';
    priority: string;
    lead_id: number | null;
    lead_name?: string | null;
    lead_company?: string | null;
  }>;
}

/** GET /api/users/:id/history — all complaints + merged timeline per employee. */
export interface EmployeeComplaintBook {
  complaints: ComplaintSummary[];
  history: ComplaintHistoryEntry[];
}

/** GET /api/users/:id/lead-history — full client list + lead chat activity. */
export interface EmployeeLeadBook {
  leads: Array<{
    id: number;
    name: string;
    email: string;
    phone: string;
    company: string | null;
    status: string;
    priority?: string | null;
    estimated_value?: number | null;
    created_at: string;
    updated_at: string;
    notes_count?: number;
  }>;
  activity: Array<{
    id: number;
    lead_id: number;
    lead_name: string;
    lead_company: string | null;
    author_name: string;
    author_role: string;
    note: string;
    created_at: string;
  }>;
  totalClients: number;
  totalMessages: number;
}

/** Filterable analytics payload from GET /api/reports/analytics. */
export interface ReportAnalytics {
  totalLeads: number;
  activeDeals: number;
  wonDeals: number;
  lostDeals: number;
  totalPipelineValue: number;
  wonPipelineValue: number;
  conversionRate: number;
  stageBreakdown: Array<{ stage: string; count: number; value: number }>;
  sourceBreakdown: Array<{ source: string; count: number; value: number }>;
  tasks: { total: number; completed: number; pending: number };
  repPerformance: Array<{
    id: number;
    name: string;
    total_leads: number;
    won_leads: number;
    total_value: number;
  }>;
  filters?: {
    from?: string;
    to?: string;
    employeeId?: number;
    clientId?: number;
    status?: string;
    priority?: string;
    applied: boolean;
  };
  newClients?: number;
  priorityBreakdown?: Array<{ priority: string; count: number; value: number }>;
  clientTrend?: Array<{ month: string; label: string; count: number }>;
  complaints?: ComplaintTotals;
}

export interface EmployeeDashboardStats {
  role: 'employee';
  totalAssigned: number;
  myPipelineValue: number;
  myWonRevenue: number;
  highPriorityCount: number;
  statusCounts: Record<LeadStatus, number>;
  recentlyAssigned: Lead[];
  recentActivity: DashboardActivity[];
}

export interface ProposalLineItem {
  id: string;
  description: string;
  category?: string;
  quantity: number;
  unit_price: number;
  total: number;
}

export interface Proposal {
  id: number;
  lead_id?: number | null;
  company_id?: number | null;
  lead_name?: string | null;
  lead_company?: string | null;
  lead_email?: string | null;
  lead_phone?: string | null;
  title: string;
  status: 'Draft' | 'Sent' | 'Approved' | 'Declined';
  total_amount: number;
  currency: string;
  valid_until?: string | null;
  scope_of_work?: string | null;
  line_items: ProposalLineItem[] | string;
  terms?: string | null;
  client_contact_name?: string | null;
  client_contact_email?: string | null;
  company_signer_name?: string | null;
  created_by?: number | null;
  created_by_name?: string | null;
  created_at: string;
  updated_at: string;
}

export interface StandupBriefing {
  today_date: string;
  sla_breached_leads: Array<{
    id: number;
    name: string;
    company: string;
    region: string;
    hours_since_inbound: number;
    assigned_to_name: string | null;
    status: string;
    estimated_value: number;
  }>;
  stalled_deals: Array<{
    id: number;
    name: string;
    company: string;
    status: string;
    estimated_value: number;
    days_inactivity: number;
    assigned_to_name: string | null;
    probability: number;
  }>;
  due_tasks: Array<{
    id: number;
    lead_id: number | null;
    title: string;
    due_date: string;
    priority: string;
    lead_name?: string;
    lead_company?: string;
    assigned_to_name?: string;
    status: string;
  }>;
  high_value_pipeline: Array<{
    id: number;
    name: string;
    company: string;
    status: string;
    estimated_value: number;
    probability: number;
    expected_close_date: string;
    assigned_to_name: string | null;
  }>;
  team_velocity: {
    closed_this_month: number;
    month_target: number;
    target_pct: number;
    avg_response_hours: number;
    tasks_completed_today: number;
    open_follow_ups: number;
    active_proposals_count: number;
    active_proposals_val: number;
  };
}

export interface SpeedLogPayload {
  lead_id: number;
  outcome: 'connected' | 'voicemail' | 'demo_done' | 'negotiation_note' | 'gatekeeper' | 'followup_scheduled';
  notes: string;
  new_status?: LeadStatus;
  create_task?: {
    title: string;
    due_date: string;
    priority: 'low' | 'medium' | 'high';
  };
}

export interface AgentLeadRow {
  id: number;
  sheet_row_id?: string | null;
  date?: string | null;
  name: string;
  contact_source?: string | null;
  main_features?: string | null;
  mark_lead?: string | null;
  email?: string;
  phone?: string | null;
  company?: string | null;
  role_title?: string | null;
  industry?: string | null;
  region?: LeadRegion | string;
  estimated_value?: number;
  message?: string | null;
  synced: number; // 0 for pending in sheet, 1 for synced to CRM
  created_at?: string;
}

export interface GoogleSheetsSyncConfig {
  id: number;
  sheet_url: string;
  sheet_name: string;
  worksheet_name: string;
  auto_sync: number;
  show_agent_leads_menu: number;
  last_synced_at?: string | null;
  total_synced: number;
}

export interface GoogleSheetsIntegrationResponse {
  config: GoogleSheetsSyncConfig;
  logs: Array<{
    id: number;
    rows_found: number;
    new_leads: number;
    status: string;
    message: string;
    created_at: string;
  }>;
  buffer: AgentLeadRow[];
  pendingSyncCount: number;
}

// ==========================================
// SCHEDULING & MEETING MANAGEMENT
// ==========================================

export type MeetingStatus = 'scheduled' | 'completed' | 'cancelled';

/** A user account that can be assigned to a meeting. */
export interface MeetingAssignee {
  id: number;
  name: string;
  email: string;
  role: string;
}

/** A meeting as returned by the scheduling API. */
export interface Meeting {
  id: number;
  lead_id: number | null;
  lead_name: string | null;
  lead_company: string | null;
  lead_email: string | null;
  lead_status: string | null;
  title: string;
  purpose: string | null;
  notes: string | null;
  location: string | null;
  /** YYYY-MM-DD */
  meeting_date: string;
  /** HH:MM in 24h form */
  start_time: string;
  end_time: string | null;
  status: MeetingStatus;
  cancellation_reason: string | null;
  reminder_offset_minutes: number;
  reminder_offsets_minutes: number[];
  /** UTC stamp the reminder fires at (start minus the offset). */
  reminder_at: string;
  /** Human label, e.g. "Fri, Oct 2 at 5:00 PM". */
  reminder_time_label: string;
  created_by: number;
  created_by_name: string | null;
  created_at: string;
  updated_at: string;
  employee_ids: number[];
  employees: MeetingAssignee[];
  reminder_status: 'pending' | 'sent' | 'cancelled' | null;
  reminder_sent_at: string | null;
}

/** A client/lead that can be linked to a meeting. */
export interface SchedulableClient {
  id: number;
  name: string;
  company: string | null;
  email: string;
  status: string;
}

/** Picker payload from GET /api/scheduling/options. */
export interface SchedulingOptions {
  clients: SchedulableClient[];
  employees: MeetingAssignee[];
  today: string;
}

/** A reminder row from the reminder centre. */
export interface MeetingReminder {
  id: number;
  meeting_id: number;
  user_id: number;
  user_name: string;
  remind_at: string;
  status: 'pending' | 'sent' | 'cancelled';
  sent_at: string | null;
  meeting_title: string;
  meeting_date: string;
  start_time: string;
  lead_name: string | null;
  lead_company: string | null;
}

/** One turn in the CRM chatbot conversation. */
export interface ChatbotMessage {
  id: string;
  role: 'user' | 'bot';
  text: string;
  meetingIds?: number[];
  mutated?: boolean;
  /** Set on a mutation: which surface the UI should refresh. */
  changed?: 'meetings' | 'tasks' | 'leads' | 'staff' | 'all';
  createdAt: number;
}

export type ClientFormFieldType = 'text' | 'select' | 'textarea' | 'email' | 'tel' | 'number';

export interface ClientFormField {
  id: number;
  label: string;
  type: ClientFormFieldType;
  required: number | boolean;
  placeholder?: string | null;
  options?: string | null;
  enabled: number | boolean;
  sort_order: number;
  created_at?: string;
}

export interface WebsiteChecklistItem {
  id: number;
  label: string;
  enabled: number | boolean;
  sort_order: number;
  created_at?: string;
}

export interface ClientFormConfig {
  fields: ClientFormField[];
  checklist: WebsiteChecklistItem[];
}
