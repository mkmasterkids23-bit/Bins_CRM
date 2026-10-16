import React, { useState, useEffect } from 'react';
import {
  Sliders,
  ListChecks,
  Zap,
  Globe,
  FileSpreadsheet,
  Users,
  CheckCircle2,
  RefreshCw,
  Copy,
  Check,
  Play,
  ArrowRight,
  ExternalLink,
  ShieldCheck,
  Layers,
  Clock,
  AlertCircle,
  Trash2,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';

import ClientFormSettingsPage from './ClientFormSettingsPage';
import { EmployeesPage } from './EmployeesPage';

type TabKey = 'client-form' | 'employees' | 'general' | 'sheets';

export const SettingsPage: React.FC = () => {
  const { user, authFetch } = useAuth();
  const [activeTab, setActiveTab] = useState<TabKey>('client-form');
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  // Google Sheets state (kept for the Sheets Sync chip tab)
  const [sheetsConfig, setSheetsConfig] = useState<any>({
    sheet_url: '',
    sheet_name: 'Inbound Qualified Leads',
    auto_sync: 1,
    total_synced: 0,
  });
  const [sheetBuffer, setSheetBuffer] = useState<any[]>([]);
  const [syncLogs, setSyncLogs] = useState<any[]>([]);
  const [syncingSheets, setSyncingSheets] = useState(false);
  const [clearingData, setClearingData] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 3500);
  };

  const handleClearAllData = async () => {
    try {
      setClearingData(true);
      const res = await authFetch('/api/settings/clear-all-data', {
        method: 'POST',
      });
      if (res.ok) {
        setConfirmClear(false);
        showToast('All CRM records and leads wiped clean.');
        // Refresh local integration buffers
        fetchSheetsData();
      } else {
        showToast('Failed to reset data.');
      }
    } catch (e) {
      console.error(e);
      showToast('Error resetting data.');
    } finally {
      setClearingData(false);
    }
  };

  // Fetch Google Sheets Data
  const fetchSheetsData = async () => {
    try {
      const res = await authFetch('/api/integrations/google-sheets');
      if (res.ok) {
        const data = await res.json();
        if (data.config) setSheetsConfig(data.config);
        setSheetBuffer(data.buffer || []);
        setSyncLogs(data.logs || []);
      }
    } catch (e) {
      console.error(e);
    }
  };

  // Fetch state on mount: sheets (for the sync chip) only. Website inquiries and
  // automation rules were removed with their tabs.
  useEffect(() => {
    fetchSheetsData();
  }, []);

  const handleSyncSheetsNow = async () => {
    try {
      setSyncingSheets(true);
      const res = await authFetch('/api/integrations/google-sheets/sync', {
        method: 'POST',
      });
      if (res.ok) {
        const data = await res.json();
        showToast(
          data.newLeadsCreated > 0
            ? `Sync completed: Ingested ${data.newLeadsCreated} leads with automated tasks!`
            : 'Sync check complete: All sheet rows are up-to-date.'
        );
        fetchSheetsData();
      }
    } catch (e) {
      showToast('Error synchronizing Google Sheets');
    } finally {
      setSyncingSheets(false);
    }
  };

  // Save Google Sheets config
  const handleSaveSheetsConfig = async () => {
    try {
      const res = await authFetch('/api/integrations/google-sheets/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sheet_url: sheetsConfig.sheet_url,
          sheet_name: sheetsConfig.sheet_name,
          worksheet_name: sheetsConfig.worksheet_name,
        }),
      });
      if (res.ok) {
        showToast('Google Sheet connection settings saved!');
        fetchSheetsData();
      } else {
        showToast('Failed to save settings');
      }
    } catch (e) {
      showToast('Error saving settings');
    }
  };

  return (
    <div className="space-y-6">
      {/* Toast feedback */}
      {toastMessage && (
        <div className="fixed top-20 right-8 z-50 flex items-center gap-2 rounded-xl bg-slate-900 px-4 py-3 text-sm font-medium text-white shadow-xl animate-fade-in">
          <CheckCircle2 className="h-4 w-4 text-emerald-400" />
          <span>{toastMessage}</span>
        </div>
      )}

      {/* Header */}
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">Settings</h1>
        <p className="text-sm text-slate-500 dark:text-slate-400 mt-0.5">
          Client form, team members and routing, general workspace, and Google Sheets sync.
        </p>
      </div>

      {/* Four chips: Client Form Settings, Employees & Rules, General, Sheets Sync */}
      <div className="flex flex-wrap items-center gap-1.5">
        <SettingsChip
          active={activeTab === 'client-form'}
          onClick={() => setActiveTab('client-form')}
          icon={<ListChecks className="h-3.5 w-3.5" />}
          label="Client Form Settings"
        />
        <SettingsChip
          active={activeTab === 'employees'}
          onClick={() => setActiveTab('employees')}
          icon={<Users className="h-3.5 w-3.5" />}
          label="Employees & Rules"
        />
        <SettingsChip
          active={activeTab === 'general'}
          onClick={() => setActiveTab('general')}
          icon={<Sliders className="h-3.5 w-3.5" />}
          label="General"
        />
        <SettingsChip
          active={activeTab === 'sheets'}
          onClick={() => setActiveTab('sheets')}
          icon={<FileSpreadsheet className="h-3.5 w-3.5" />}
          label="Google Sheets Sync"
        />
      </div>

      {/* CHIP 1: CLIENT FORM SETTINGS (admin) */}
      {activeTab === 'client-form' && <ClientFormSettingsPage />}

      {/* CHIP 2: EMPLOYEES & RULES (admin) — the admin can add, edit and
          delete employee accounts here, and manage website-type routing. */}
      {activeTab === 'employees' && <EmployeesPage />}

      {/* TAB 3: GOOGLE SHEETS */}
      {activeTab === 'sheets' && (
        <div className="space-y-6">
          {/* Google Sheets Sync Settings */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-5 shadow-xs">
            <div className="flex items-center justify-between mb-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-900 dark:text-white">Google Sheet Connection</h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  CRM syncs qualified prospect leads directly from your linked Google Sheet.
                </p>
              </div>
              <FileSpreadsheet className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
            </div>

            <div className="grid grid-cols-1 md:grid-cols-4 gap-4 mt-4 text-xs">
              <div className="md:col-span-2">
                <label className="block font-semibold text-slate-700 dark:text-slate-200">Google Sheet URL</label>
                <input
                  type="text"
                  value={sheetsConfig.sheet_url || ''}
                  onChange={(e) => setSheetsConfig({ ...sheetsConfig, sheet_url: e.target.value })}
                  placeholder="https://docs.google.com/spreadsheets/d/.../edit"
                  className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 px-3 py-2 font-mono text-[11px] text-slate-800 dark:text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-200">Spreadsheet Name</label>
                <input
                  type="text"
                  value={sheetsConfig.sheet_name || 'Leads'}
                  onChange={(e) => setSheetsConfig({ ...sheetsConfig, sheet_name: e.target.value })}
                  className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 px-3 py-2 font-mono text-[11px] text-slate-800 dark:text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-200">Worksheet Tab</label>
                <div className="flex gap-2 items-center mt-1">
                  <input
                    type="text"
                    value={sheetsConfig.worksheet_name || 'sheet 1'}
                    onChange={(e) => setSheetsConfig({ ...sheetsConfig, worksheet_name: e.target.value })}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 px-3 py-2 font-mono text-[11px] text-slate-800 dark:text-slate-100 focus:border-indigo-500 focus:outline-none"
                  />
                  {user?.role === 'admin' && (
                    <button
                      type="button"
                      onClick={handleSaveSheetsConfig}
                      className="shrink-0 rounded-lg bg-slate-900 px-3 py-2 text-[11px] font-semibold text-white hover:bg-slate-800 shadow-2xs"
                    >
                      Save
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* Admin Toggle for Agent Leads Menu */}
            {user?.role === 'admin' && (
              <div className="mt-4 p-3.5 bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 rounded-lg flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-slate-900 dark:text-white">Agent Leads Menu Visibility</span>
                    <span className="rounded bg-indigo-100 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 text-[10px] font-bold px-1.5 py-0.2">
                      Admin Only
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                    When enabled, the dedicated "Agent Leads" workspace is visible in the sidebar to review and promote leads from worksheet "sheet 1".
                  </p>
                </div>
                <button
                  type="button"
                  onClick={async () => {
                    const nextState = !sheetsConfig.show_agent_leads_menu;
                    try {
                      const res = await authFetch('/api/integrations/google-sheets/toggle-menu', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ show: nextState }),
                      });
                      if (res.ok) {
                        setSheetsConfig((prev: any) => ({ ...prev, show_agent_leads_menu: nextState ? 1 : 0 }));
                        localStorage.setItem('bins_show_agent_leads_menu', String(nextState));
                        showToast(nextState ? 'Agent Leads menu activated in sidebar' : 'Agent Leads menu hidden from sidebar');
                        // Trigger custom storage event for instant UI update
                        window.dispatchEvent(new Event('storage'));
                      }
                    } catch (e) {
                      console.error(e);
                    }
                  }}
                  className={`inline-flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                    sheetsConfig.show_agent_leads_menu
                      ? 'bg-emerald-600 text-white hover:bg-emerald-700'
                      : 'bg-white border border-slate-300 dark:border-slate-600 text-slate-700 dark:text-slate-200 hover:bg-slate-100'
                  }`}
                >
                  <span className={`h-2 w-2 rounded-full ${sheetsConfig.show_agent_leads_menu ? 'bg-white' : 'bg-slate-400'}`} />
                  <span>{sheetsConfig.show_agent_leads_menu ? 'Menu Visible in Sidebar' : 'Menu Hidden (Click to Enable)'}</span>
                </button>
              </div>
            )}

            <div className="mt-5 pt-3 border-t border-slate-100 dark:border-slate-800/60 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-center gap-4 text-xs text-slate-500 dark:text-slate-400">
                <span>
                  Total Rows Synced: <strong className="text-slate-900 dark:text-white">{sheetsConfig.total_synced}</strong>
                </span>
                <span>•</span>
                <span>
                  Last sync: {sheetsConfig.last_synced_at ? new Date(sheetsConfig.last_synced_at).toLocaleTimeString() : 'Never'}
                </span>
              </div>

              <button
                onClick={handleSyncSheetsNow}
                disabled={syncingSheets}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50 transition-colors shadow-xs"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${syncingSheets ? 'animate-spin' : ''}`} />
                <span>{syncingSheets ? 'Syncing...' : 'Sync from Sheet Now'}</span>
              </button>
            </div>
          </div>

          {/* Live Google Sheet Buffer Table */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-5 shadow-xs">
            <div className="flex items-center justify-between mb-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-900 dark:text-white">Google Sheet Live Rows</h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">Rows from your Google Sheet ready to be synced into CRM leads</p>
              </div>
              <span className="text-xs font-semibold text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 px-2 py-0.5 rounded-full">
                {sheetBuffer.length} Rows in Sheet
              </span>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-100 dark:border-slate-800/60 text-slate-500 dark:text-slate-400">
                    <th className="pb-2 font-semibold">Prospect Name</th>
                    <th className="pb-2 font-semibold">Company</th>
                    <th className="pb-2 font-semibold">Title</th>
                    <th className="pb-2 font-semibold">Email</th>
                    <th className="pb-2 font-semibold">Deal Size</th>
                    <th className="pb-2 font-semibold text-right">Sync Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {sheetBuffer.map((row: any) => (
                    <tr key={row.id} className="hover:bg-slate-50/70">
                      <td className="py-2.5 font-semibold text-slate-900 dark:text-white">{row.name}</td>
                      <td className="py-2.5 text-slate-600 dark:text-slate-300">{row.company}</td>
                      <td className="py-2.5 text-slate-500 dark:text-slate-400">{row.role_title || 'Decision Maker'}</td>
                      <td className="py-2.5 font-mono text-[11px] text-slate-600 dark:text-slate-300">{row.email}</td>
                      <td className="py-2.5 font-semibold text-slate-900 dark:text-white">
                        ${Number(row.estimated_value || 0).toLocaleString()}
                      </td>
                      <td className="py-2.5 text-right">
                        {row.synced ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 dark:bg-emerald-500/10 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-500/30">
                            <Check className="h-3 w-3" />
                            <span>Synced to CRM</span>
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 dark:bg-amber-500/10 px-2 py-0.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-500/30">
                            <Clock className="h-3 w-3" />
                            <span>Pending Sync</span>
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: GENERAL */}
      {activeTab === 'general' && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-5 shadow-xs max-w-xl space-y-4">
          <h3 className="text-sm font-semibold text-slate-900 dark:text-white">Workspace & Profile</h3>
          <div className="space-y-3 text-xs">
            <div>
              <label className="block font-semibold text-slate-700 dark:text-slate-200">Organization Name</label>
              <input
                type="text"
                readOnly
                value="LeadTrack Global Enterprise"
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 px-3 py-2 text-xs text-slate-700 dark:text-slate-200"
              />
            </div>

            <div>
              <label className="block font-semibold text-slate-700 dark:text-slate-200">Signed-in User</label>
              <input
                type="text"
                readOnly
                value={`${user?.name} (${user?.role})`}
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 px-3 py-2 text-xs text-slate-700 dark:text-slate-200"
              />
            </div>

            <div>
              <label className="block font-semibold text-slate-700 dark:text-slate-200">Default Currency</label>
              <input
                type="text"
                readOnly
                value="USD ($)"
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 px-3 py-2 text-xs text-slate-700 dark:text-slate-200"
              />
            </div>
          </div>

          {/* Danger Zone: Data Reset */}
          <div className="mt-6 pt-5 border-t border-slate-200 dark:border-slate-700">
            <h4 className="text-xs font-bold text-rose-700 dark:text-rose-300 uppercase tracking-wider">Danger Zone</h4>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              Delete all CRM business records (leads, companies, contacts, tasks, proposals, and activity logs).
            </p>

            <div className="mt-3">
              {confirmClear ? (
                <div className="flex items-center gap-2">
                  <button
                    onClick={handleClearAllData}
                    disabled={clearingData}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-2 text-xs font-bold text-white hover:bg-rose-700 disabled:opacity-50 transition-colors shadow-xs"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>{clearingData ? 'Deleting...' : 'Yes, Permanently Delete All Data'}</span>
                  </button>
                  <button
                    onClick={() => setConfirmClear(false)}
                    className="rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2 text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  onClick={() => setConfirmClear(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 dark:border-rose-500/30 bg-rose-50/70 px-3 py-2 text-xs font-semibold text-rose-700 dark:text-rose-300 hover:bg-rose-100 dark:hover:bg-rose-500/15 hover:text-rose-800 transition-colors"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>Delete All CRM Data</span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};


/** One of the four Settings chips: an icon + label pill used for navigation. */
const SettingsChip: React.FC<{
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
}> = ({ active, onClick, icon, label }) => (
  <button
    type="button"
    onClick={onClick}
    className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold transition-colors shadow-xs ${
      active
        ? 'bg-indigo-600 text-white'
        : 'border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:border-indigo-300 dark:hover:border-indigo-500/40 hover:bg-indigo-50 dark:hover:bg-indigo-500/10 hover:text-indigo-700'
    }`}
  >
    {icon}
    <span>{label}</span>
  </button>
);
