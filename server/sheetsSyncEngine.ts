import { queryAll, queryOne, runQuery, saveDb, systemAuthorId } from './db.js';
import { evaluateLeadAssignment, pickNextAssigneeEmployee } from './ruleEngine.js';
import { runAutomationsForEvent } from './automationEngine.js';
import { adminUserIds, flushNotificationMirrors, notifyUsers } from './notifications.js';

export interface SheetRow {
  id?: number;
  sheet_row_id?: string;
  date?: string;
  name: string;
  contact_source?: string;
  main_features?: string;
  mark_lead?: string;
  email?: string;
  phone?: string;
  company?: string;
  role_title?: string;
  industry?: string;
  region?: string;
  estimated_value?: number;
  message?: string;
  synced?: number;
  created_at?: string;
}

function extractEmail(text?: string | null): string | null {
  if (!text) return null;
  const match = text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
  return match ? match[0] : null;
}

function extractPhone(text?: string | null): string | null {
  if (!text) return null;
  const match = text.match(/(\+\d{1,3}[-\s]?)?(\(?\d{3}\)?[-\s]?)?\d{3}[-\s]?\d{4}|\+\d{3}[-\s]?\d{2,4}[-\s]?\d{4,6}/);
  return match ? match[0] : null;
}

// Perform sync from Google Sheets buffer into CRM leads
export async function syncGoogleSheetsToCRM(rowIds?: number[]): Promise<{
  rowsFound: number;
  newLeadsCreated: number;
  leads: any[];
  syncLog: any;
}> {
  // 1. Fetch unsynced rows from sheets_buffer (or specific rowIds if provided)
  let unsyncedRows: SheetRow[] = [];
  if (rowIds && rowIds.length > 0) {
    const placeholders = rowIds.map(() => '?').join(',');
    unsyncedRows = queryAll<SheetRow>(
      `SELECT * FROM sheets_buffer WHERE id IN (${placeholders}) ORDER BY id ASC`,
      rowIds
    );
  } else {
    unsyncedRows = queryAll<SheetRow>(
      'SELECT * FROM sheets_buffer WHERE synced = 0 ORDER BY id ASC'
    );
  }

  const totalBufferRows = queryOne<{ count: number }>(
    'SELECT COUNT(*) as count FROM sheets_buffer'
  );

  const rules = queryAll<any>(
    'SELECT * FROM assignment_rules WHERE is_active = 1 ORDER BY priority ASC'
  );

  // Leads an admin deleted in the CRM must never be re-created from the sheet.
  const suppressedNames = new Set(
    queryAll<{ lead_name: string }>('SELECT lead_name FROM lead_suppressions').map((r) =>
      (r.lead_name || '').trim().toLowerCase()
    )
  );

  const createdLeads: any[] = [];
  let newLeadsCount = 0;
  let suppressedSkipped = 0;

  for (const row of unsyncedRows) {
    if (!row.name || !row.name.trim()) continue;

    // Skip (and hide) any lead an admin deleted from the CRM.
    if (suppressedNames.has(row.name.trim().toLowerCase())) {
      suppressedSkipped++;
      continue;
    }

    // Smart extraction for email, phone, company, message
    const derivedEmail =
      row.email?.trim() ||
      extractEmail(row.contact_source) ||
      extractEmail(row.main_features) ||
      `contact@${row.name.toLowerCase().replace(/[^a-z0-9]/g, '') || 'company'}.com`;

    const derivedPhone =
      row.phone?.trim() ||
      extractPhone(row.contact_source) ||
      extractPhone(row.main_features) ||
      '+1 (555) 019-2831';

    let region = ['West', 'East', 'North', 'South', 'Other'].includes(row.region || '')
      ? row.region!
      : 'Other';

    // Auto-detect region if NYC / Oman / etc.
    const combinedText = `${row.contact_source || ''} ${row.main_features || ''}`.toLowerCase();
    if (combinedText.includes('nyc') || combinedText.includes('new york') || combinedText.includes('ny ')) {
      region = 'East';
    } else if (combinedText.includes('oman') || combinedText.includes('muscat')) {
      region = 'Other';
    }

    const estValue = Number(row.estimated_value) || 35000;
    
    // Priority based on Mark Lead or value
    let priority = 'Medium';
    if (row.mark_lead) {
      const lowerMark = row.mark_lead.toLowerCase();
      if (lowerMark.includes('qualified') || lowerMark.includes('hot')) {
        priority = 'High';
      } else if (lowerMark.includes('warm')) {
        priority = 'Medium';
      } else {
        priority = 'Low';
      }
    } else {
      priority = estValue >= 40000 ? 'High' : (estValue >= 25000 ? 'Medium' : 'Low');
    }

    const leadPayload = {
      name: row.name.trim(),
      email: derivedEmail,
      phone: derivedPhone,
      company: row.company || row.name.trim(),
      message: row.main_features || row.message || `Lead from Google Sheet "Leads" / worksheet "sheet 1". Source: ${row.contact_source || 'Direct'}.`,
      region,
      priority,
      estimated_value: estValue,
    };

    const assignedUserId = pickNextAssigneeEmployee();

    // Check or create company
    let companyId = null;
    const companyName = row.company?.trim() || row.name.trim();
    if (companyName) {
      const comp = queryOne<any>(
        'SELECT id FROM companies WHERE LOWER(name) = ?',
        [companyName.toLowerCase()]
      );
      if (comp) {
        companyId = comp.id;
      } else {
        const compInsert = runQuery(
          'INSERT INTO companies (name, industry) VALUES (?, ?)',
          [companyName, row.industry || 'Dental & Healthcare']
        );
        companyId = compInsert.lastInsertRowid;
      }
    }

    // Insert lead into CRM
    const insertRes = runQuery(
      `INSERT INTO leads (name, email, phone, company, message, region, source, status, assigned_to, priority, estimated_value, company_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'Google Sheets (sheet 1)', 'New', ?, ?, ?, ?, datetime('now'), datetime('now'))`,
      [
        leadPayload.name,
        leadPayload.email,
        leadPayload.phone,
        leadPayload.company,
        leadPayload.message,
        region,
        assignedUserId,
        priority,
        estValue,
        companyId,
      ]
    );

    const leadId = insertRes.lastInsertRowid;

    // Surface sheet-synced clients everywhere a form client appears: an
    // activity row for the Recent Activity feeds, and bell notifications for
    // the assigned employee plus every admin. The legacy path inserted
    // neither, so sheet leads were invisible until someone opened the Leads
    // list. activity_log.author_id has a FK to users, so fall back to the
    // first admin when no employee picked it up.
    const syncAuthor = assignedUserId ?? systemAuthorId();
    if (syncAuthor !== null) {
      const repName = assignedUserId
        ? queryOne<{ name: string }>('SELECT name FROM users WHERE id = ?', [assignedUserId])?.name
        : undefined;
      runQuery(
        `INSERT INTO activity_log (lead_id, author_id, note, created_at)
         VALUES (?, ?, ?, datetime('now'))`,
        [
          leadId,
          syncAuthor,
          assignedUserId
            ? `Lead created via Google Sheets sync and automatically assigned to ${repName || 'a representative'}.`
            : `Lead created via Google Sheets sync. No active routing rule matched. Marked as Unassigned.`,
        ]
      );
    }
    const syncNotified = new Set<number>();
    const syncNotify = (userId: number | null | undefined, message: string) => {
      if (!userId || syncNotified.has(userId)) return;
      syncNotified.add(userId);
      notifyUsers([userId], {
        type: 'lead',
        message,
        leadId,
        dedupeKey: `lead-created:${leadId}:${userId}`,
      });
    };
    syncNotify(
      assignedUserId,
      `New lead assigned: ${leadPayload.name} from ${leadPayload.company || 'N/A'}`
    );
    for (const admin of adminUserIds()) {
      syncNotify(admin, `New lead: ${leadPayload.name} from ${leadPayload.company || 'N/A'}`);
    }
    await flushNotificationMirrors();

    // Mark row as synced
    if (row.id) {
      runQuery('UPDATE sheets_buffer SET synced = 1 WHERE id = ?', [row.id]);
    }

    // Trigger CRM automations for this new lead!
    await runAutomationsForEvent('lead_created', {
      leadId,
      name: leadPayload.name,
      email: leadPayload.email,
      company: leadPayload.company,
      region,
      assignedTo: assignedUserId,
      estimatedValue: estValue,
      source: 'Google Sheets (sheet 1)',
    });

    createdLeads.push({
      id: leadId,
      ...leadPayload,
      source: 'Google Sheets (sheet 1)',
      status: 'New',
    });

    newLeadsCount++;
  }

  // Update sync config
  runQuery(
    `UPDATE sheets_sync_config 
     SET last_synced_at = datetime('now'), total_synced = total_synced + ? 
     WHERE id = 1`,
    [newLeadsCount]
  );

  // Insert sync log
  const logMessage = newLeadsCount > 0
    ? `Successfully synced ${newLeadsCount} lead(s) from Google Sheet Leads (sheet 1) into active CRM pipeline.`
    : `Google Sheets sync checked: All ${totalBufferRows?.count || 0} rows from worksheet "sheet 1" are up to date.`;

  const syncLogRes = runQuery(
    `INSERT INTO sheets_sync_logs (rows_found, new_leads, status, message, created_at)
     VALUES (?, ?, 'success', ?, datetime('now'))`,
    [unsyncedRows.length, newLeadsCount, logMessage]
  );

  saveDb();

  const syncLog = queryOne<any>(
    'SELECT * FROM sheets_sync_logs WHERE id = ?',
    [syncLogRes.lastInsertRowid]
  );

  return {
    rowsFound: unsyncedRows.length,
    newLeadsCreated: newLeadsCount,
    leads: createdLeads,
    syncLog,
  };
}

export function addNewSheetRow(row: Partial<SheetRow>): SheetRow {
  const region = ['West', 'East', 'North', 'South', 'Other'].includes(row.region || '')
    ? row.region!
    : 'Other';
  const estValue = Number(row.estimated_value) || 35000;

  const derivedEmail =
    row.email?.trim() ||
    extractEmail(row.contact_source) ||
    extractEmail(row.main_features) ||
    `contact@${(row.name || 'prospect').toLowerCase().replace(/[^a-z0-9]/g, '')}.com`;

  const derivedPhone =
    row.phone?.trim() ||
    extractPhone(row.contact_source) ||
    extractPhone(row.main_features) ||
    '+1 (555) 019-2831';

  const res = runQuery(
    `INSERT INTO sheets_buffer (
      sheet_row_id, date, name, contact_source, main_features, mark_lead,
      email, phone, company, role_title, industry, region, estimated_value, message, synced, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, datetime('now'))`,
    [
      row.sheet_row_id?.trim() || `LEAD-${Date.now().toString().slice(-4)}`,
      row.date?.trim() || new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
      row.name?.trim() || 'New Sheet Prospect',
      row.contact_source?.trim() || null,
      row.main_features?.trim() || null,
      row.mark_lead?.trim() || 'Qualified',
      derivedEmail,
      derivedPhone,
      row.company?.trim() || row.name?.trim() || null,
      row.role_title?.trim() || 'Key Decision Maker',
      row.industry?.trim() || 'General Commercial',
      region,
      estValue,
      row.main_features?.trim() || row.message?.trim() || 'Added to Google Sheet Leads (sheet 1).',
    ]
  );

  saveDb();
  return queryOne<SheetRow>('SELECT * FROM sheets_buffer WHERE id = ?', [res.lastInsertRowid])!;
}

// --- Google Sheet write-back (delete a row) ---------------------------------
// Reading the sheet uses the public CSV export, which is read-only. Deleting a
// row therefore needs a write channel. The supported channel is a Google Apps
// Script web app (see scripts/google-sheets-apps-script.gs): the CRM POSTs the
// row identity to that URL and Apps Script deletes the row with the Spreadsheet
// API, which it can do because it runs as you.
//
// Configure the URL (and optional shared secret) in .env:
//   GOOGLE_SHEETS_WRITE_URL="https://script.google.com/macros/s/.../exec"
//   GOOGLE_SHEETS_WRITE_SECRET="some-shared-string"

export interface SheetWriteResult {
  attempted: boolean;
  deleted: boolean;
  reason: string;
}

/**
 * Parses the sheet_row_id we mint during fetch (`R<rowIndex>_<ID column value>`)
 * back into its parts so Apps Script can locate the exact row.
 */
function parseSheetRowId(sheetRowId?: string | null): { rowIndex: number; idValue: string } | null {
  if (!sheetRowId) return null;
  const m = sheetRowId.match(/^R(\d+)_(.*)$/);
  if (!m) return null;
  return { rowIndex: Number(m[1]), idValue: m[2] };
}

/**
 * Asks the Apps Script bridge to delete this lead's row from the Google Sheet.
 *
 * Never throws: a missing bridge or a Google outage is reported through the
 * return value so the CRM can still delete locally (the lead stays suppressed
 * and simply gets re-added if it is still in the sheet later).
 */
export async function deleteRowFromGoogleSheet(
  leadName: string,
  sheetRowId?: string | null
): Promise<SheetWriteResult> {
  const url = (process.env.GOOGLE_SHEETS_WRITE_URL || '').trim();
  if (!url) {
    return {
      attempted: false,
      deleted: false,
      reason: 'Google Sheets write-back is not configured (set GOOGLE_SHEETS_WRITE_URL).',
    };
  }

  const parsed = parseSheetRowId(sheetRowId);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'deleteRow',
        name: (leadName || '').trim(),
        id_value: parsed?.idValue ?? null,
        row_index: parsed?.rowIndex ?? null,
        secret: (process.env.GOOGLE_SHEETS_WRITE_SECRET || '').trim() || undefined,
      }),
      signal: AbortSignal.timeout(20_000),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.error(`[Sheets] Write-back failed (HTTP ${res.status}): ${body.slice(0, 200)}`);
      return { attempted: true, deleted: false, reason: `Bridge returned HTTP ${res.status}` };
    }

    const data = await res.json().catch(() => ({}));
    if (data?.deleted) {
      console.log(`[Sheets] Deleted "${leadName}" from Google Sheet.`);
      return { attempted: true, deleted: true, reason: 'Row deleted from Google Sheet.' };
    }

    return {
      attempted: true,
      deleted: false,
      reason: data?.reason || 'Bridge did not confirm deletion.',
    };
  } catch (err) {
    console.error('[Sheets] Write-back error:', err);
    return {
      attempted: true,
      deleted: false,
      reason: 'Could not reach the Google Sheets bridge.',
    };
  }
}

export function deleteSheetRow(id: number): boolean {
  runQuery('DELETE FROM sheets_buffer WHERE id = ?', [id]);
  saveDb();
  return true;
}

// --- Deleted-lead suppression ------------------------------------------------
// An admin deleting a lead in the CRM must not have it come back on the next
// sheet sync, even though its row is still present in the Google Sheet. We keep
// a tombstone and honour it in both the fetch (Agent Leads menu) and the
// sync-into-CRM paths.

function normalizeName(name?: string | null): string {
  return (name || '').trim().toLowerCase();
}

/** Records a tombstone for a lead an admin deleted. */
export function suppressLead(lead: {
  id?: number | null;
  name: string;
  sheet_row_id?: string | null;
  deletedBy?: string | null;
}): void {
  const name = normalizeName(lead.name);
  if (!name) return;
  runQuery(
    `INSERT INTO lead_suppressions (sheet_row_id, lead_name, lead_id, deleted_by)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (LOWER(TRIM(lead_name))) DO UPDATE SET
       sheet_row_id = COALESCE(excluded.sheet_row_id, lead_suppressions.sheet_row_id),
       deleted_by = excluded.deleted_by`,
    [lead.sheet_row_id?.trim() || null, name.trim(), lead.id ?? null, lead.deletedBy ?? null]
  );
}

/** Removes a tombstone so a restored lead can sync again. */
export function unsuppressLead(leadName: string): void {
  runQuery('DELETE FROM lead_suppressions WHERE LOWER(TRIM(lead_name)) = ?', [
    normalizeName(leadName),
  ]);
}

/** True when this lead was deleted by an admin and must stay hidden. */
export function isLeadSuppressed(name?: string | null, sheetRowId?: string | null): boolean {
  const key = normalizeName(name);
  if (!key) return false;
  const hit = queryOne<{ c: number }>(
    'SELECT COUNT(*) as c FROM lead_suppressions WHERE LOWER(TRIM(lead_name)) = ?',
    [key]
  );
  return Number(hit?.c || 0) > 0;
}


// Simple CSV parser that handles quoted fields with commas inside
function parseCSVLine(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        fields.push(current.trim());
        current = '';
      } else {
        current += ch;
      }
    }
  }
  fields.push(current.trim());
  return fields;
}

// Fetch the Google Sheet CSV, parse it, and mirror it into the buffer:
// new rows are inserted and rows that already exist are UPDATED in place, so
// an edit made in the Google Sheet always shows up in the Agent Leads menu.
export async function fetchFromGoogleSheet(): Promise<{
  rowsFound: number;
  newRowsImported: number;
  duplicatesSkipped: number;
  rowsUpdated: number;
  rowsRemoved: number;
  rows: SheetRow[];
}> {
  const empty = { rowsFound: 0, newRowsImported: 0, duplicatesSkipped: 0, rowsUpdated: 0, rowsRemoved: 0, rows: [] };
  const config = queryOne<{ sheet_url: string }>(
    'SELECT sheet_url FROM sheets_sync_config WHERE id = 1'
  );

  if (!config?.sheet_url) {
    return empty;
  }

  // Extract spreadsheet ID and build CSV export URL
  const idMatch = config.sheet_url.match(/\/d\/([a-zA-Z0-9_-]+)/);
  if (!idMatch) {
    return empty;
  }
  const spreadsheetId = idMatch[1];
  const csvUrl = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/export?format=csv`;

  const response = await fetch(csvUrl);
  if (!response.ok) {
    throw new Error(`Failed to fetch Google Sheet: ${response.status} ${response.statusText}`);
  }

  const csvText = await response.text();
  const lines = csvText.split('\n').filter((l) => l.trim());

  if (lines.length < 2) {
    return empty;
  }

  // Parse header row to map column indices
  const header = parseCSVLine(lines[0]).map((h) => h.toLowerCase().replace(/[^a-z]/g, ''));
  const colMap: Record<string, number> = {};
  header.forEach((h, i) => {
    if (h.includes('id')) colMap['id'] = i;
    else if (h.includes('date')) colMap['date'] = i;
    else if (h.includes('name')) colMap['name'] = i;
    else if (h.includes('contact')) colMap['contact_source'] = i;
    else if (h.includes('feature') || h.includes('main')) colMap['main_features'] = i;
    else if (h.includes('mark') || h.includes('lead')) colMap['mark_lead'] = i;
    else if (h.includes('email')) colMap['email'] = i;
    else if (h.includes('phone') || h.includes('mobile')) colMap['phone'] = i;
    else if (h.includes('compan') || h.includes('business')) colMap['company'] = i;
    else if (h.includes('role') || h.includes('title') || h.includes('position')) colMap['role_title'] = i;
    else if (h.includes('industr')) colMap['industry'] = i;
    else if (h.includes('region') || h.includes('location')) colMap['region'] = i;
    else if (h.includes('message') || h.includes('note')) colMap['message'] = i;
  });

  // Existing buffer rows, indexed by sheet_row_id so a sheet edit can be
  // pushed into the matching buffer row.
  const existingRows = queryAll<{ id: number; sheet_row_id: string; name: string }>(
    'SELECT id, sheet_row_id, name FROM sheets_buffer'
  );
  const existingBySheetId = new Map(existingRows.map((r) => [r.sheet_row_id, r.id]));
  const existingNames = new Set(existingRows.map((r) => (r.name || '').toLowerCase().trim()));

  const newRows: SheetRow[] = [];
  let duplicatesSkipped = 0;
  let rowsUpdated = 0;
  let rowsRemoved = 0;
  // Every sheet_row_id present in the sheet after this pass. Anything the
  // sheet no longer contains is a deletion and must disappear from the menu.
  const liveSheetIds = new Set<string>();
  // Leads an admin deleted in the CRM. They stay hidden even though the sheet
  // still has their row.
  const suppressed = new Set(
    queryAll<{ lead_name: string }>('SELECT lead_name FROM lead_suppressions').map((r) =>
      normalizeName(r.lead_name)
    )
  );

  for (let i = 1; i < lines.length; i++) {
    const cols = parseCSVLine(lines[i]);
    const sheetRowId = `R${i}_${cols[colMap['id'] ?? 0] || 'NA'}`;
    liveSheetIds.add(sheetRowId);
    const rawName = cols[colMap['name'] ?? 2] || '';
    const leadName = rawName.toLowerCase().trim();

    const parsed: SheetRow = {
      sheet_row_id: sheetRowId,
      date: cols[colMap['date'] ?? 1] || undefined,
      name: rawName || 'Unknown Lead',
      contact_source: cols[colMap['contact_source'] ?? 3] || undefined,
      main_features: cols[colMap['main_features'] ?? 4] || undefined,
      mark_lead: cols[colMap['mark_lead'] ?? 5] || undefined,
      email: cols[colMap['email'] ?? -1] || undefined,
      phone: cols[colMap['phone'] ?? -1] || undefined,
      company: cols[colMap['company'] ?? -1] || undefined,
      role_title: cols[colMap['role_title'] ?? -1] || undefined,
      industry: cols[colMap['industry'] ?? -1] || undefined,
      region: cols[colMap['region'] ?? -1] || undefined,
      message: cols[colMap['message'] ?? -1] || undefined,
    };

    // An admin deleted this lead in the CRM: never re-import it from the sheet.
    if (suppressed.has(leadName)) {
      const staleId = existingBySheetId.get(sheetRowId);
      if (staleId != null) {
        rowsRemoved += runQuery('DELETE FROM sheets_buffer WHERE id = ?', [staleId]).changes;
      }
      continue;
    }

    // The sheet is the source of truth for a row that is already buffered, so
    // push its current values into the existing buffer row. COALESCE keeps a
    // previously captured value when the sheet cell is simply blank.
    const existingId = existingBySheetId.get(sheetRowId);
    if (existingId != null) {
      rowsUpdated += runQuery(
        `UPDATE sheets_buffer SET
           date = COALESCE(?, date),
           name = ?,
           contact_source = COALESCE(?, contact_source),
           main_features = COALESCE(?, main_features),
           mark_lead = COALESCE(?, mark_lead),
           email = COALESCE(?, email),
           phone = COALESCE(?, phone),
           company = COALESCE(?, company),
           role_title = COALESCE(?, role_title),
           industry = COALESCE(?, industry),
           region = COALESCE(?, region),
           message = COALESCE(?, message)
         WHERE id = ?`,
        [
          parsed.date ?? null, parsed.name, parsed.contact_source ?? null,
          parsed.main_features ?? null, parsed.mark_lead ?? null, parsed.email ?? null,
          parsed.phone ?? null, parsed.company ?? null, parsed.role_title ?? null,
          parsed.industry ?? null, parsed.region ?? null, parsed.message ?? null,
          existingId,
        ]
      ).changes;
      if (leadName) existingNames.add(leadName);
      continue;
    }

    // Genuinely new row. Only skip when a different sheet row already claims
    // this name.
    if (leadName && existingNames.has(leadName)) {
      duplicatesSkipped++;
      continue;
    }

    const created = addNewSheetRow(parsed);
    newRows.push(created);
    if (leadName) existingNames.add(leadName);
  }

  // Propagate deletions: the sheet is the single source of truth, so any
  // buffered row whose sheet_row_id is no longer in the sheet was deleted there
  // and must disappear from the Agent Leads menu. This also clears out stale
  // rows left behind by earlier imports.
  //
  // Safety net: the prune is skipped entirely when the sheet came back with no
  // data rows, so a failed/partial read can never wipe the whole menu.
  if (liveSheetIds.size > 0) {
    for (const row of existingRows) {
      if (liveSheetIds.has(row.sheet_row_id)) continue;
      rowsRemoved += runQuery('DELETE FROM sheets_buffer WHERE id = ?', [row.id]).changes;
    }
  }

  // Update sync config
  if (newRows.length > 0) {
    runQuery(
      `UPDATE sheets_sync_config
       SET last_synced_at = datetime('now'), total_synced = total_synced + ?
       WHERE id = 1`,
      [newRows.length]
    );
  }

  // Log the sync
  const totalLines = lines.length - 1;
  const changed = newRows.length > 0 || rowsUpdated > 0 || rowsRemoved > 0;
  const logMessage = changed
    ? `Auto-fetched from Google Sheet: ${newRows.length} new row(s) imported, ${rowsUpdated} row(s) updated, ${rowsRemoved} row(s) removed (deleted in sheet), ${duplicatesSkipped} duplicate(s) skipped, ${totalLines} total rows in sheet.`
    : `Auto-fetch from Google Sheet: No changes. ${duplicatesSkipped} duplicate(s) skipped, ${totalLines} total rows in sheet.`;

  runQuery(
    `INSERT INTO sheets_sync_logs (rows_found, new_leads, status, message, created_at)
     VALUES (?, ?, 'success', ?, datetime('now'))`,
    [totalLines, newRows.length, logMessage]
  );

  saveDb();

  return {
    rowsFound: totalLines,
    newRowsImported: newRows.length,
    duplicatesSkipped,
    rowsUpdated,
    rowsRemoved,
    rows: newRows,
  };
}

