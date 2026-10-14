// Automation engine — DISABLED.
//
// This module used to insert a task into `tasks` every time a lead was created
// or moved through a stage (Contacted / Demo Scheduled / Negotiation / Closed
// Won). It fired from four places people don't think of as "adding a task":
// the public intake form, the Google Sheets auto-sync (which runs on every
// server start), bulk lead updates, and ordinary status edits. That is where
// the un-asked-for "Initial Outreach: Contact …" tasks came from.
//
// Tasks are now created ONLY when a person creates one — the Tasks screen, a
// lead's detail panel, bulk update's "add task" option, and the stand-up speed
// logger. Nothing writes to `tasks` behind their back, so the task list only
// ever shows work someone actually asked for.
//
// The call sites below are unchanged on purpose: `runAutomationsForEvent` is
// still awaited wherever a stage changes, so re-enabling is a matter of
// restoring this file from git history and flipping a rule back on at
// Automations → Rules. Until then it does nothing and reports nothing.

export interface AutomationPayload {
  leadId: number;
  name: string;
  email?: string;
  company?: string | null;
  region?: string;
  assignedTo?: number | null;
  estimatedValue?: number;
  status?: string;
  source?: string;
  authorId?: number;
}

export async function runAutomationsForEvent(
  _triggerEvent: string,
  _payload: AutomationPayload
): Promise<{ executedRules: string[]; tasksCreated: number }> {
  return { executedRules: [], tasksCreated: 0 };
}
