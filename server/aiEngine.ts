import { GoogleGenAI } from '@google/genai';

let aiClient: GoogleGenAI | null = null;

function getAIClient(): GoogleGenAI | null {
  if (!aiClient && process.env.GEMINI_API_KEY) {
    try {
      aiClient = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    } catch (err) {
      console.error('Failed to initialize GoogleGenAI client:', err);
    }
  }
  return aiClient;
}

export interface EmailDraftParams {
  leadName: string;
  leadCompany: string;
  leadEmail: string;
  stage: string;
  repName: string;
  tone?: 'professional' | 'warm' | 'executive' | 'urgent';
  instructions?: string;
  activityHistory?: string[];
}

export async function generateAIDraftEmail(params: EmailDraftParams): Promise<{ subject: string; body: string }> {
  const client = getAIClient();
  const tone = params.tone || 'professional';
  const historyText = params.activityHistory && params.activityHistory.length > 0
    ? `\nPrior interactions:\n${params.activityHistory.join('\n')}`
    : '';

  const prompt = `You are an AI sales assistant inside an AI-native CRM.
Draft a high-conversion, personalized business email for:
Recipient: ${params.leadName} (${params.leadEmail})
Company: ${params.leadCompany || 'the prospect company'}
Deal Stage: ${params.stage}
Sender (Sales Rep): ${params.repName}
Desired Tone: ${tone}
Special User Instructions: ${params.instructions || 'Follow up appropriately based on stage and history.'}
${historyText}

Output strictly in JSON format with two keys:
{
  "subject": "Clear, compelling email subject line",
  "body": "The complete email body text formatted cleanly with paragraphs and a professional sign-off by ${params.repName}."
}`;

  if (client) {
    try {
      const response = await client.models.generateContent({
        model: 'gemini-3.8-flash',
        contents: prompt,
        config: {
          responseMimeType: 'application/json',
          temperature: 0.6,
        },
      });

      const text = response.text || '';
      const parsed = JSON.parse(text);
      if (parsed.subject && parsed.body) {
        return { subject: parsed.subject, body: parsed.body };
      }
    } catch (err) {
      console.error('Gemini draft email failed, falling back to smart template:', err);
    }
  }

  // High quality fallback
  const subject = params.stage === 'Demo Scheduled'
    ? `Looking forward to our product walkthrough, ${params.leadName}`
    : params.stage === 'Negotiation'
    ? `Next steps on the agreement for ${params.leadCompany || 'your team'}`
    : `Following up on our discussion — ${params.leadCompany || 'Next steps'}`;

  const body = `Hi ${params.leadName},

I wanted to touch base regarding our recent discussions on how our solutions can support ${params.leadCompany || 'your team'}. 

Based on where we are in the evaluation (${params.stage}), I would love to ensure we've answered any open technical and operational questions.

Could we connect briefly this week for 15 minutes? Looking forward to your thoughts.

Best regards,
${params.repName}
Account Executive`;

  return { subject, body };
}

export interface MeetingSummaryResult {
  summary: string;
  sentiment: 'positive' | 'neutral' | 'negative';
  sentimentReason: string;
  keyPoints: string[];
  actionItems: Array<{
    title: string;
    dueDate: string;
    priority: 'low' | 'medium' | 'high';
  }>;
}

export async function summarizeMeetingAndExtractTasks(
  rawNotesOrTranscript: string,
  leadInfo: { name: string; company?: string | null; stage?: string }
): Promise<MeetingSummaryResult> {
  const client = getAIClient();
  const prompt = `You are an AI CRM meeting intelligence engine.
Analyze the following meeting notes/call transcript for client "${leadInfo.name}" at company "${leadInfo.company || 'Unknown'}".

Text to analyze:
"""
${rawNotesOrTranscript}
"""

Instructions:
1. Provide a concise executive summary (2-3 sentences).
2. Detect customer sentiment: exactly one of "positive", "neutral", "negative".
3. Provide a brief reason for the sentiment.
4. Extract 2-4 key takeaways.
5. Extract all concrete action items/tasks for the sales rep. For each task:
   - Provide a clear, actionable title
   - Suggest a realistic due date in YYYY-MM-DD format (assume today is ${new Date().toISOString().split('T')[0]})
   - Priority: "high", "medium", or "low"

Output strictly as JSON matching this structure:
{
  "summary": "...",
  "sentiment": "positive",
  "sentimentReason": "...",
  "keyPoints": ["...", "..."],
  "actionItems": [
    {
      "title": "...",
      "dueDate": "2026-09-18",
      "priority": "high"
    }
  ]
}`;

  if (client) {
    try {
      const response = await client.models.generateContent({
        model: 'gemini-3.8-flash',
        contents: prompt,
        config: {
          responseMimeType: 'application/json',
          temperature: 0.2,
        },
      });

      const parsed = JSON.parse(response.text || '{}');
      if (parsed.summary && parsed.sentiment) {
        return {
          summary: parsed.summary,
          sentiment: ['positive', 'neutral', 'negative'].includes(parsed.sentiment) ? parsed.sentiment : 'neutral',
          sentimentReason: parsed.sentimentReason || 'Standard interaction',
          keyPoints: Array.isArray(parsed.keyPoints) ? parsed.keyPoints : [],
          actionItems: Array.isArray(parsed.actionItems) ? parsed.actionItems : [],
        };
      }
    } catch (err) {
      console.error('Gemini meeting summarization failed, falling back:', err);
    }
  }

  // Fallback heuristic extraction
  const lower = rawNotesOrTranscript.toLowerCase();
  let sentiment: 'positive' | 'neutral' | 'negative' = 'neutral';
  if (lower.includes('excited') || lower.includes('ready to sign') || lower.includes('great') || lower.includes('love')) {
    sentiment = 'positive';
  } else if (lower.includes('concern') || lower.includes('delay') || lower.includes('expensive') || lower.includes('issue')) {
    sentiment = 'negative';
  }

  const tomorrow = new Date(Date.now() + 86400000).toISOString().split('T')[0];
  const inThreeDays = new Date(Date.now() + 3 * 86400000).toISOString().split('T')[0];

  return {
    summary: `Productive discussion with ${leadInfo.name}. Reviewed requirements and aligned on next milestones.`,
    sentiment,
    sentimentReason: `Customer engagement level is steady with clear next evaluation steps.`,
    keyPoints: [
      `Client is evaluating capabilities for ${leadInfo.company || 'their organization'}.`,
      `Agreed to share follow-up documentation and coordinate technical review.`,
    ],
    actionItems: [
      {
        title: `Send follow-up recap email to ${leadInfo.name}`,
        dueDate: tomorrow,
        priority: 'high',
      },
      {
        title: `Schedule technical evaluation review`,
        dueDate: inThreeDays,
        priority: 'medium',
      },
    ],
  };
}

export interface DealTimelineSummary {
  executiveBriefing: string;
  currentMomentum: 'strong' | 'steady' | 'at-risk';
  keyNeeds: string[];
  keyRisks: string[];
  recommendedNextStep: string;
}

export async function summarizeDealTimeline(
  lead: any,
  activities: any[],
  tasks: any[]
): Promise<DealTimelineSummary> {
  const client = getAIClient();
  const timelineHistory = activities.map((a) => `[${a.created_at}] (${a.type || 'note'}) by ${a.author_name}: ${a.note}`).join('\n');
  const taskHistory = tasks.map((t) => `Task: ${t.title} (Status: ${t.status}, Due: ${t.due_date})`).join('\n');

  const prompt = `You are an AI-Native CRM executive intelligence assistant.
Analyze this deal record to produce a lightning-fast executive briefing for a sales rep or manager opening this deal.

Deal Info:
- Name: ${lead.name}
- Company: ${lead.company}
- Value: $${lead.estimated_value || 15000}
- Stage: ${lead.status}
- Priority: ${lead.priority}
- Region: ${lead.region}

Full Timeline & Notes:
${timelineHistory || 'No logged activity yet.'}

Open / Recent Tasks:
${taskHistory || 'No tasks created yet.'}

Return JSON with:
{
  "executiveBriefing": "2 concise sentences summarizing where the deal stands and client intent.",
  "currentMomentum": "strong" | "steady" | "at-risk",
  "keyNeeds": ["Point 1", "Point 2"],
  "keyRisks": ["Risk or open objection 1", "Risk 2"],
  "recommendedNextStep": "One clear high-leverage immediate action."
}`;

  if (client) {
    try {
      const response = await client.models.generateContent({
        model: 'gemini-3.8-flash',
        contents: prompt,
        config: {
          responseMimeType: 'application/json',
          temperature: 0.2,
        },
      });

      const parsed = JSON.parse(response.text || '{}');
      if (parsed.executiveBriefing) {
        return parsed;
      }
    } catch (err) {
      console.error('Gemini deal timeline summary failed, using fallback:', err);
    }
  }

  return {
    executiveBriefing: `${lead.name} from ${lead.company || 'prospective client'} is currently at the "${lead.status}" stage with an estimated contract value of $${(lead.estimated_value || 15000).toLocaleString()}.`,
    currentMomentum: lead.status === 'Negotiation' ? 'strong' : lead.status === 'Demo Scheduled' ? 'steady' : 'steady',
    keyNeeds: [
      `Seeking streamlined enterprise software rollout for ${lead.company || 'their team'}.`,
      `Clear transparency on custom SLAs and onboarding commitments.`,
    ],
    keyRisks: [
      `Ensure rapid turnaround on technical and commercial questions.`,
      `Stakeholder alignment needed across executive decision-makers.`,
    ],
    recommendedNextStep: `Execute personalized outreach to confirm next milestone and lock in proposal details.`,
  };
}

export interface DealRiskAssessment {
  ai_score: number; // 0-100
  risk_level: 'Low' | 'Medium' | 'High';
  risk_reasons: string[];
  mitigation_steps: string[];
  velocity: 'fast' | 'normal' | 'stalled';
}

export function calculateDealRiskHeuristics(lead: any, activities: any[], tasks: any[]): DealRiskAssessment {
  const now = Date.now();
  const lastActivityTime = activities.length > 0
    ? new Date(activities[0].created_at).getTime()
    : new Date(lead.updated_at || lead.created_at).getTime();

  const daysSinceContact = Math.floor((now - lastActivityTime) / (1000 * 60 * 60 * 24));
  const reasons: string[] = [];
  const mitigations: string[] = [];
  let score = 75;
  let riskLevel: 'Low' | 'Medium' | 'High' = 'Low';

  if (daysSinceContact >= 4) {
    reasons.push(`No logged contact in ${daysSinceContact} days`);
    mitigations.push(`Send a check-in message or book a 10-minute touchpoint`);
    score -= 20;
  }

  if (lead.status === 'Negotiation' && (lead.estimated_value || 0) > 40000) {
    if (daysSinceContact >= 2) {
      reasons.push(`High-value deal ($${(lead.estimated_value).toLocaleString()}) in Negotiation requires urgent velocity`);
      mitigations.push(`Engage executive sponsor to review terms`);
      score -= 15;
    }
  }

  if (lead.status === 'New' && daysSinceContact >= 1) {
    reasons.push(`New inbound lead waiting for initial outreach`);
    mitigations.push(`Assign rep immediately or trigger introductory email workflow`);
    score -= 10;
  }

  const pendingTasks = tasks.filter((t) => t.status === 'pending');
  const overdueTasks = pendingTasks.filter((t) => new Date(t.due_date).getTime() < now);
  if (overdueTasks.length > 0) {
    reasons.push(`${overdueTasks.length} overdue task(s) on this record`);
    mitigations.push(`Clear overdue deliverables to re-establish trust`);
    score -= 15;
  }

  if (score < 50 || daysSinceContact >= 5) {
    riskLevel = 'High';
  } else if (score < 70 || daysSinceContact >= 3) {
    riskLevel = 'Medium';
  } else {
    riskLevel = 'Low';
  }

  if (reasons.length === 0) {
    reasons.push('Regular engagement and timely activity logs');
    mitigations.push('Maintain cadence towards scheduled milestone');
  }

  return {
    ai_score: Math.max(10, Math.min(98, score)),
    risk_level: riskLevel,
    risk_reasons: reasons,
    mitigation_steps: mitigations,
    velocity: daysSinceContact > 4 ? 'stalled' : daysSinceContact > 2 ? 'normal' : 'fast',
  };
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

export async function generateWonHandoffDossier(
  lead: any,
  activities: any[],
  repName: string
): Promise<WonHandoffPacket> {
  const client = getAIClient();
  const notesText = activities.map((a) => `${a.author_name}: ${a.note}`).join('\n');

  const prompt = `You are an AI-Native CRM customer handoff specialist.
A deal was marked "Closed Won". In our CRM, continuity across handoffs is a core design principle:
"Won deals transition from sales to onboarding/support with full context carried over so the client NEVER has to repeat themselves."

Deal Context:
- Client: ${lead.name}
- Company: ${lead.company}
- Estimated Value: $${lead.estimated_value || 25000}
- Region: ${lead.region}
- Sales Rep: ${repName}
- Conversation notes:
${notesText || 'No prior notes.'}

Generate a comprehensive Handoff Packet for the Onboarding and Support teams.
Return JSON with this exact schema:
{
  "clientName": "${lead.name}",
  "companyName": "${lead.company || 'Client Organization'}",
  "contractValue": ${lead.estimated_value || 25000},
  "closedDate": "${new Date().toISOString().split('T')[0]}",
  "salesRep": "${repName}",
  "problemStatement": "Clear summary of the core business problem the client is paying us to solve.",
  "promisedDeliverables": ["Promise 1 (e.g. custom SLAs, user counts, integration deadlines)", "Promise 2"],
  "timelineMilestones": ["Week 1: Kickoff & Technical Architecture", "Week 2: Data Ingestion & User Training", "Week 4: Go-Live"],
  "keyStakeholders": [
    {"name": "${lead.name}", "role": "Executive Decision Maker", "contact": "${lead.email}"}
  ],
  "technicalRequirements": ["Requirement 1 (e.g. SSO / SAML integration)", "Requirement 2"],
  "first30DaysChecklist": [
    "Schedule 45-min Welcome & Discovery Handshake with CS Lead",
    "Verify data import and permission scoping",
    "Conduct admin team walkthrough session",
    "Establish bi-weekly health check cadences"
  ]
}`;

  if (client) {
    try {
      const response = await client.models.generateContent({
        model: 'gemini-3.8-flash',
        contents: prompt,
        config: {
          responseMimeType: 'application/json',
          temperature: 0.2,
        },
      });

      const parsed = JSON.parse(response.text || '{}');
      if (parsed.problemStatement) {
        return parsed;
      }
    } catch (err) {
      console.error('Gemini won handoff packet generation failed:', err);
    }
  }

  // High quality deterministic fallback
  return {
    clientName: lead.name,
    companyName: lead.company || 'Client Enterprise',
    contractValue: lead.estimated_value || 25000,
    closedDate: new Date().toISOString().split('T')[0],
    salesRep: repName,
    problemStatement: `${lead.company || lead.name} required an enterprise CRM and workflow system with automated routing, full context continuity, and rapid team adoption.`,
    promisedDeliverables: [
      `Custom regional lead routing and assignment rule setup`,
      `Dedicated onboarding support with guaranteed SLA response times`,
      `Integration with outbound communication workflows`,
    ],
    timelineMilestones: [
      `Day 3: Technical kick-off and initial configuration`,
      `Day 10: User team training and pipeline migration`,
      `Day 21: Full operational go-live with weekly success check-in`,
    ],
    keyStakeholders: [
      { name: lead.name, role: 'Primary Champion & Executive Sponsor', contact: lead.email },
    ],
    technicalRequirements: [
      `User account provisioning for regional team members`,
      `Role-based permissions setup (Admin vs Sales Rep vs Support)`,
      `Email workflow integration verification`,
    ],
    first30DaysChecklist: [
      `Conduct introductory handshake with assigned Customer Success Manager`,
      `Configure custom pipeline stages and assignment parameters`,
      `Deliver admin and sales rep enablement training`,
      `Review first 30 days adoption metrics and health score`,
    ],
  };
}

/**
 * Deterministic, database-backed answers for task questions.
 *
 * The caller passes ONLY the rows that user is allowed to see (built by
 * server/taskAccess.ts), so this can never answer with another employee's
 * work. Task questions are answered from the rows themselves rather than from
 * a model, so "what is due today" can never drift from the task board.
 *
 * Returns null when the question is not about tasks, handing control back to
 * the deals/leads path.
 */
function buildTaskAnswer(
  userQuery: string,
  tasks: any[]
): { answer: string; matchedLeadIds: number[] } | null {
  const q = userQuery.toLowerCase();

  // Is this question about tasks at all?
  //
  // The gate has to be wide enough to catch questions with no task noun in
  // them — "what did I finish?", "is the Acme follow-up done?", "what is due
  // on 2026-11-05?" — because letting those fall through to the deals path
  // answers them with pipeline numbers, which is worse than useless. It stays
  // narrow enough that a genuine question about a deal still reaches the lead
  // path: "which deals are due to close this week" is not a task question.
  const mentionsTaskNoun =
    /\b(tasks?|todos?|to-dos?|action items?|deadlines?|due dates?|priorit(?:y|ies)|follow-?\s?ups?)\b/.test(q);
  const mentionsTaskWindow =
    /\b(overdue|past due|due today|due tomorrow|due this week)\b/.test(q);
  const aboutDeals =
    /\b(deals?|opportunit(?:y|ies)|pipeline|accounts?|clients?|companies|revenue|sales)\b/.test(q);
  const mentionsDue = /\bdue\b/.test(q) && !(aboutDeals && !mentionsTaskNoun);
  const mentionsCompletion =
    /\b(complete|completed|completing|finish|finished|done|doing)\b/.test(q) &&
    (/\b(i|my|me|we|our)\b/.test(q) || mentionsTaskNoun);

  // Naming a task counts as a task question on its own: someone quoting a
  // title ("is the '…SOC2 follow up' done?") is asking about that row, even
  // when the sentence carries none of the keywords above. Broad listing
  // questions ("which of my tasks are high priority") skip this so they keep
  // their bucket behaviour.
  const STOPWORDS = new Set([
    'with', 'about', 'from', 'that', 'this', 'have', 'what', 'when', 'where', 'tell', 'give',
    'list', 'show', 'your', 'been', 'them', 'they', 'will', 'should', 'would', 'could', 'there',
    'then', 'than', 'into', 'over', 'task', 'tasks', 'todo', 'todos', 'done', 'finish', 'finished',
    'complete', 'completed', 'open', 'still', 'just', 'any', 'get', 'got', 'was', 'were', 'for',
  ]);
  const significantWords = (title: string) =>
    String(title).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOPWORDS.has(w));
  const isBroadList = /\b(all|every|each|list|which|what)\b[^.?!]*\b(tasks?|todos?|follow-?\s?ups?)\b/.test(q);
  const namedMatches = isBroadList
    ? []
    : tasks.filter((t) => {
        const words = significantWords(t.title);
        if (!words.length) return false;
        const hits = words.filter((w) => q.includes(w));
        return hits.length >= 2 || (hits.length >= 1 && words.some((w) => w.length >= 6 && q.includes(w)));
      });

  if (
    !mentionsTaskNoun &&
    !mentionsTaskWindow &&
    !mentionsDue &&
    !mentionsCompletion &&
    namedMatches.length === 0
  ) {
    return null;
  }

  // UTC calendar date — the same clock SQLite's date('now') uses for the
  // overdue filter, so the chatbot and the board always agree.
  const today = new Date().toISOString().slice(0, 10);
  const shift = (iso: string, days: number) => {
    const d = new Date(`${iso}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  };
  const weekEnd = shift(today, 7);

  const open = tasks.filter((t) => t.status !== 'completed');
  const isOverdue = (t: any) => t.status !== 'completed' && t.due_date < today;

  const byDue = (a: any, b: any) =>
    String(a.due_date).localeCompare(String(b.due_date)) ||
    String(b.priority).padStart(1, 'x').localeCompare(String(a.priority).padStart(1, 'x'));

  const describe = (t: any) => {
    const bits = [`due ${t.due_date}`];
    if (t.status === 'completed') {
      bits.push(t.completed_at ? `completed ${String(t.completed_at).slice(0, 10)}` : 'completed');
    } else if (t.status === 'in_progress') {
      bits.push('in progress');
    }
    bits.push(`${t.priority} priority`);
    if (t.lead_name) bits.push(`deal: ${t.lead_name}`);
    if (t.assigned_to_name) bits.push(t.assigned_to_name);
    return `- ${t.title} (${bits.join(' | ')})`;
  };

  const counts = {
    open: open.length,
    inProgress: tasks.filter((t) => t.status === 'in_progress').length,
    completed: tasks.filter((t) => t.status === 'completed').length,
    overdue: tasks.filter(isOverdue).length,
  };
  const footer =
    `Totals — open: ${counts.open}, in progress: ${counts.inProgress}, ` +
    `completed: ${counts.completed}, overdue: ${counts.overdue}.`;

  const respond = (header: string, list: any[]) => ({
    answer: [header, ...[...list].sort(byDue).map(describe), '', footer].filter((s) => s !== '').join('\n'),
    matchedLeadIds: [...new Set(list.map((t) => t.lead_id).filter((id: any) => id != null))],
  });

  // A question that names a specific task ("is the Acme SOC2 follow-up done?")
  // gets an answer about that task, not a dump of the whole board.
  if (namedMatches.length > 0 && namedMatches.length <= 5) {
    const named = namedMatches;
    const outstanding = named.filter((t) => t.status !== 'completed');
    const header = mentionsCompletion
      ? outstanding.length === 0
        ? `Yes — ${named.length === 1 ? 'that task is' : 'all of those are'} completed.`
        : `No — ${
            named.length === 1
              ? `that task is still ${String(named[0].status).replace('_', ' ')}`
              : `${outstanding.length} of the ${named.length} are still open`
          }.`
      : `Here is what I have on ${named.length === 1 ? 'that task' : 'those tasks'}:`;
    return respond(header, named);
  }

  let list: any[];
  let bucket: string;

  const specificDate = q.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (specificDate) {
    list = tasks.filter((t) => String(t.due_date) === specificDate[1]);
    bucket = `due on ${specificDate[1]}`;
  } else if (/\b(overdue|past due|late|behind schedule|missed)\b/.test(q)) {
    list = tasks.filter(isOverdue);
    bucket = 'overdue';
  } else if (/\btomorrow\b/.test(q)) {
    list = open.filter((t) => t.due_date === shift(today, 1));
    bucket = 'due tomorrow';
  } else if (/\b(today|due now|right now)\b/.test(q)) {
    list = open.filter((t) => t.due_date <= today);
    bucket = 'due today or earlier';
  } else if (/\b(this week|next 7 days|next week|upcoming|coming up)\b/.test(q)) {
    list = open.filter((t) => t.due_date <= weekEnd);
    bucket = 'due in the next 7 days';
  } else if (/\b(completed|finished|have i (done|finished|completed)|did i (do|finish|complete))\b/.test(q)) {
    list = tasks.filter((t) => t.status === 'completed');
    bucket = 'completed';
  } else if (/\b(in progress|working on|underway|started)\b/.test(q)) {
    list = tasks.filter((t) => t.status === 'in_progress');
    bucket = 'in progress';
  } else if (/\b(pending|not started|still to do|open)\b/.test(q)) {
    list = tasks.filter((t) => t.status === 'pending');
    bucket = 'pending';
  } else {
    list = open;
    bucket = 'open';
  }

  // Optional priority refinement: "which high priority tasks are due this week".
  const prioMatch = q.match(/\b(high|medium|low)\b.*\bpriorit|\bpriorit\w*\b.*\b(high|medium|low)\b/);
  const wantedPriority = prioMatch ? prioMatch[1] || prioMatch[2] : /\bhigh\b/.test(q) && /\bpriorit/.test(q) ? 'high' : null;
  if (wantedPriority) {
    list = list.filter((t) => String(t.priority).toLowerCase() === wantedPriority);
    bucket += ` with ${wantedPriority} priority`;
  }

  const header =
    list.length === 0
      ? `You have no tasks ${bucket}.`
      : `You have ${list.length} task${list.length === 1 ? '' : 's'} ${bucket}:`;

  return respond(header, list);
}

export async function naturalLanguageCRMQuery(
  userQuery: string,
  records: { leads: any[]; companies: any[]; tasks: any[] }
): Promise<{ answer: string; matchedLeadIds: number[] }> {
  // Task questions are answered straight from the caller's own task rows, so
  // they are always current and always permission-scoped.
  const taskAnswer = buildTaskAnswer(userQuery, records.tasks || []);
  if (taskAnswer) return taskAnswer;

  const client = getAIClient();
  const recordsSummary = records.leads.map((l) => ({
    id: l.id,
    name: l.name,
    company: l.company,
    value: l.estimated_value,
    stage: l.status,
    region: l.region,
    priority: l.priority,
    risk: l.risk_level,
    rep: l.assigned_to_name,
  }));

  // Same scoping as the task board: the model only ever sees tasks the caller
  // is allowed to read, and every status is included so mixed questions such
  // as "which deals have overdue follow-ups" can be answered correctly.
  const taskSummary = (records.tasks || []).map((t) => ({
    id: t.id,
    title: t.title,
    due: t.due_date,
    status: t.status,
    priority: t.priority,
    deal: t.lead_name || null,
    owner: t.assigned_to_name || null,
  }));

  const prompt = `You are an AI-Native CRM intelligence assistant.
Answer the user's natural language query using the provided CRM dataset.

User Query: "${userQuery}"

Available Deals/Leads Dataset:
${JSON.stringify(recordsSummary, null, 2)}

Available Tasks Dataset (already filtered to what this user may see):
${JSON.stringify(taskSummary, null, 2)}

Instructions:
1. Identify all lead/deal IDs that match the query criteria.
2. Provide a crisp, helpful 2-4 sentence executive response explaining the findings, totals, or recommendations.
3. When the query is about tasks, deadlines or priorities, answer from the Tasks Dataset.
4. Return strictly JSON:
{
  "matchedLeadIds": [1, 3],
  "answer": "Found 2 matching high-value opportunities totaling $120,000..."
}`;

  if (client) {
    try {
      const response = await client.models.generateContent({
        model: 'gemini-3.8-flash',
        contents: prompt,
        config: {
          responseMimeType: 'application/json',
          temperature: 0.2,
        },
      });

      const parsed = JSON.parse(response.text || '{}');
      if (Array.isArray(parsed.matchedLeadIds) && parsed.answer) {
        return parsed;
      }
    } catch (err) {
      console.error('Gemini natural language query failed:', err);
    }
  }

  // Heuristic query matching
  const q = userQuery.toLowerCase();
  let matched = records.leads;

  if (q.includes('high') || q.includes('urgent')) {
    matched = matched.filter((l) => l.priority === 'High');
  } else if (q.includes('won') || q.includes('closed')) {
    matched = matched.filter((l) => l.status === 'Closed Won');
  } else if (q.includes('negotiation')) {
    matched = matched.filter((l) => l.status === 'Negotiation');
  } else if (q.includes('demo')) {
    matched = matched.filter((l) => l.status === 'Demo Scheduled');
  } else if (q.includes('west')) {
    matched = matched.filter((l) => l.region === 'West');
  } else if (q.includes('east')) {
    matched = matched.filter((l) => l.region === 'East');
  }

  const ids = matched.map((m) => m.id);
  const totalVal = matched.reduce((sum, m) => sum + (m.estimated_value || 0), 0);

  return {
    matchedLeadIds: ids,
    answer: `Found ${matched.length} deal(s) matching your query with a combined pipeline value of $${totalVal.toLocaleString()}. Review the highlighted accounts in your pipeline view.`,
  };
}

export interface ProposalAIGenParams {
  leadName: string;
  companyName: string;
  estimatedValue: number;
  dealStage: string;
  notesOrMessage?: string;
  proposalType?: 'enterprise_saas' | 'services_sow' | 'retainer' | 'custom';
}

export async function generateAIProposalContent(params: ProposalAIGenParams): Promise<{
  title: string;
  scope_of_work: string;
  line_items: Array<{
    id: string;
    description: string;
    category: string;
    quantity: number;
    unit_price: number;
    total: number;
  }>;
  total_amount: number;
  terms: string;
}> {
  const client = getAIClient();
  const val = Number(params.estimatedValue) || 35000;
  const company = params.companyName || 'Valued Client';
  const type = params.proposalType || 'enterprise_saas';

  const prompt = `You are a Senior B2B Commercial Contracts Director.
Generate a structured commercial proposal & quotation for:
Client: ${params.leadName} at ${company}
Target Contract Value: $${val.toLocaleString()} USD
Deal Stage: ${params.dealStage}
Client Requirements / Context: ${params.notesOrMessage || 'Enterprise platform license and deployment services.'}
Proposal Type: ${type}

Instructions:
1. Generate an official, compelling Proposal Title.
2. Draft a clear, executive-grade Scope of Work (SOW) paragraph outlining deliverables, timelines, and measurable success criteria.
3. Generate 3 to 4 itemized line items whose sum equals exactly approximately $${val}.
   Each line item must have: id (string), description (string), category ("Software" | "Services" | "Support" | "Training"), quantity (number), unit_price (number), total (number = quantity * unit_price).
4. Provide clean commercial payment and SLA terms (Net 30, billing cadence, warranties).
5. Output strictly JSON matching this structure:
{
  "title": "${company} - Enterprise Solution & Service Agreement",
  "scope_of_work": "Executive narrative of deliverables...",
  "line_items": [
    { "id": "1", "description": "Platform Annual License", "category": "Software", "quantity": 1, "unit_price": 25000, "total": 25000 }
  ],
  "total_amount": ${val},
  "terms": "Net 30 days payment terms..."
}`;

  if (client) {
    try {
      const response = await client.models.generateContent({
        model: 'gemini-3.8-flash',
        contents: prompt,
        config: {
          responseMimeType: 'application/json',
          temperature: 0.3,
        },
      });

      const parsed = JSON.parse(response.text || '{}');
      if (parsed.title && Array.isArray(parsed.line_items) && parsed.scope_of_work) {
        const lineTotal = parsed.line_items.reduce((sum: number, item: any) => sum + (Number(item.total) || 0), 0);
        return {
          title: parsed.title,
          scope_of_work: parsed.scope_of_work,
          line_items: parsed.line_items,
          total_amount: lineTotal > 0 ? lineTotal : val,
          terms: parsed.terms || 'Payment Net 30 days. Standard Enterprise Master Services Agreement applies.',
        };
      }
    } catch (err) {
      console.error('Gemini proposal generation failed, falling back to rule engine:', err);
    }
  }

  // High quality deterministic fallback
  const softwarePortion = Math.round(val * 0.7);
  const onboardingPortion = Math.round(val * 0.2);
  const supportPortion = val - softwarePortion - onboardingPortion;

  return {
    title: `${company} - Enterprise Operational Automation & SLA Agreement`,
    scope_of_work: `Deployment of the unified CRM and automated lead routing infrastructure for ${company}. Includes configuration of territory assignment engines, email automation sequences, real-time analytics dashboards, and end-to-end data integration. Dedicated solution architect assigned for 45-day rollout with 99.95% system availability commitment.`,
    line_items: [
      {
        id: '1',
        description: `Enterprise Platform Annual Core License (${company} Corporate Tenant)`,
        category: 'Software',
        quantity: 1,
        unit_price: softwarePortion,
        total: softwarePortion,
      },
      {
        id: '2',
        description: 'Accelerated Architecture Deployment & Systems Data Migration',
        category: 'Services',
        quantity: 1,
        unit_price: onboardingPortion,
        total: onboardingPortion,
      },
      {
        id: '3',
        description: 'Dedicated Tier-1 SLA Support & Customer Success Engineer (12 Months)',
        category: 'Support',
        quantity: 1,
        unit_price: supportPortion,
        total: supportPortion,
      },
    ],
    total_amount: val,
    terms: 'Payment Net 30 days upon invoice receipt. Annual contract with renewal notification 60 days prior to expiration. Includes enterprise grade SOC2 Type II compliance and 99.95% uptime SLA warranty.',
  };
}

