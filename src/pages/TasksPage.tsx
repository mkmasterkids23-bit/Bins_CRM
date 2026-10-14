import React, { useState, useEffect, useRef } from 'react';
import {
  CheckSquare,
  Square,
  Plus,
  Calendar,
  AlertCircle,
  Clock,
  CheckCircle2,
  Trash2,
  Loader2,
  Filter,
  X,
  ArrowUpRight,
  Check,
  Play,
  Pause,
  RefreshCw,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useStaffDirectory } from '../hooks/useStaffDirectory';
import { scopeMatches, subscribeDataChanged, broadcastDataChanged } from '../utils/liveSync';
import { Task } from '../types';

interface TasksPageProps {
  onNavigate: (view: string, id?: number) => void;
}

interface TaskCounts {
  pending: number;
  inProgress: number;
  completed: number;
  overdue: number;
}

type StatusFilter = 'pending' | 'in_progress' | 'completed' | 'all';

export const TasksPage: React.FC<TasksPageProps> = ({ onNavigate }) => {
  const { authFetch, user } = useAuth();
  const isAdmin = user?.role === 'admin';
  // Live staff directory for the admin employee filter + assign-to dropdown.
  const { staff: employees } = useStaffDirectory();
  const [tasks, setTasks] = useState<Task[]>([]);
  const [counts, setCounts] = useState<TaskCounts>({ pending: 0, inProgress: 0, completed: 0, overdue: 0 });
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('pending');
  const [priorityFilter, setPriorityFilter] = useState<string>('all');
  // Admin-only filters: by employee and by due date. Employees are scoped by
  // the backend regardless, so these never widen visibility.
  const [employeeFilter, setEmployeeFilter] = useState<string>('all');
  const [dueFilter, setDueFilter] = useState<string>('all');
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  // Bumped on every fetch so only the newest request may write to state — a
  // slow earlier response can never overwrite a newer one.
  const fetchSeq = useRef(0);

  // New task form state
  const [title, setTitle] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [priority, setPriority] = useState<'low' | 'medium' | 'high'>('medium');
  const [leadId, setLeadId] = useState('');
  const [assignTo, setAssignTo] = useState(''); // admin only; '' = self
  const [availableLeads, setAvailableLeads] = useState<any[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const fetchTasks = async (opts?: { silent?: boolean }) => {
    const seq = ++fetchSeq.current;
    try {
      // A background refresh (live sync, after a toggle) must not blank the
      // list, so only an explicit load turns the spinner on.
      if (!opts?.silent) {
        setLoading(true);
        setLoadError(null);
      }
      // All filtering happens server-side so that changing a filter can never
      // drop data the user is allowed to see, and counts always reflect the
      // full allowed set (not just the filtered page).
      const params = new URLSearchParams();
      if (statusFilter !== 'all') params.set('status', statusFilter);
      if (priorityFilter !== 'all') params.set('priority', priorityFilter);
      if (employeeFilter !== 'all') {
        // 'me' (My Tasks) resolves to this admin's own user id — it is the
        // same assigned_to filter used for any employee, never a widening of
        // access; the backend applies the visibility scope on top regardless.
        const assignedTo = employeeFilter === 'me' ? user?.id : employeeFilter;
        if (assignedTo) params.set('assigned_to', String(assignedTo));
      }
      if (dueFilter !== 'all') params.set('due', dueFilter);
      const qs = params.toString();
      const url = `/api/tasks${qs ? `?${qs}` : ''}`;
      const [tasksRes, leadsRes] = await Promise.all([
        authFetch(url),
        authFetch('/api/leads'),
      ]);

      // A newer request is already in flight (or has landed) — discard this one.
      if (seq !== fetchSeq.current) return;

      if (!tasksRes.ok) {
        const data = await tasksRes.json().catch(() => ({}));
        // Surface the real failure instead of pretending the board is empty.
        throw new Error(data.error || `Could not load tasks (HTTP ${tasksRes.status}).`);
      }
      const data = await tasksRes.json();
      setTasks(data.tasks || []);
      if (data.counts) setCounts(data.counts);
      setLoadError(null);

      if (leadsRes.ok) {
        const leadData = await leadsRes.json();
        if (seq === fetchSeq.current) setAvailableLeads(leadData.leads || []);
      }
    } catch (err: any) {
      if (seq !== fetchSeq.current) return;
      // Keep whatever is already on screen; just say why it may be out of date.
      setLoadError(err?.message || 'Could not load tasks. Check your connection and try again.');
    } finally {
      if (seq === fetchSeq.current) setLoading(false);
    }
  };

  useEffect(() => {
    fetchTasks();
  }, [statusFilter, priorityFilter, employeeFilter, dueFilter]);

  useEffect(
    () =>
      subscribeDataChanged((scope) => {
        if (scopeMatches(scope, ['tasks', 'leads', 'staff'])) fetchTasks({ silent: true });
      }),
    [authFetch, statusFilter, priorityFilter, employeeFilter, dueFilter]
  );

  /**
   * Applies a status change optimistically, rolling the row back if the
   * database refuses — a task must never appear completed when it was not
   * saved, and never vanish because a request failed.
   */
  const patchTaskStatus = async (task: Task, newStatus: Task['status']) => {
    if (task.status === newStatus) return;
    const previous = task.status;
    // Optimistic UI update
    setTasks((prev) => prev.map((t) => (t.id === task.id ? { ...t, status: newStatus } : t)));

    try {
      const res = await authFetch(`/api/tasks/${task.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: newStatus }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `Could not update the task (HTTP ${res.status}).`);
      }
      // Broadcast so lead pages, dashboards, and other tabs refresh too, then
      // silently refetch so the header counts stay truthful after the move.
      broadcastDataChanged('tasks');
      fetchTasks({ silent: true });
    } catch (err: any) {
      // Revert on failure so the board never shows a status the DB rejected.
      setTasks((prev) => prev.map((t) => (t.id === task.id ? { ...t, status: previous } : t)));
      setLoadError(err?.message || 'Could not update the task.');
    }
  };

  /** Checkbox: complete the task, or reopen it back to pending. */
  const toggleTaskStatus = (task: Task) =>
    patchTaskStatus(task, task.status === 'completed' ? 'pending' : 'completed');

  /** Play/Pause: move an open task between pending and in progress. */
  const startOrPauseTask = (task: Task) =>
    patchTaskStatus(task, task.status === 'in_progress' ? 'pending' : 'in_progress');

  const deleteTask = async (taskId: number) => {
    // Deletion is destructive and unrecoverable, so it is never a single
    // accidental click; a refusal from the server is surfaced, not swallowed.
    if (!window.confirm('Delete this task permanently? This cannot be undone.')) return;

    const previous = tasks;
    setTasks((prev) => prev.filter((t) => t.id !== taskId));
    try {
      const res = await authFetch(`/api/tasks/${taskId}`, { method: 'DELETE' });
      if (res.ok) {
        setLoadError(null);
        broadcastDataChanged('tasks');
        fetchTasks({ silent: true });
      } else {
        // Roll back the optimistic removal so the task doesn't "vanish" and
        // reappear only after a refresh.
        const data = await res.json().catch(() => ({}));
        setTasks(previous);
        setLoadError(data.error || `Could not delete the task (HTTP ${res.status}).`);
      }
    } catch (err: any) {
      setTasks(previous);
      setLoadError(err?.message || 'Could not delete the task. Check your connection and try again.');
    }
  };

  const handleCreateTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      setFormError('Task title is required');
      return;
    }
    setSubmitting(true);
    setFormError(null);
    try {
      const res = await authFetch('/api/tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: title.trim(),
          due_date: dueDate || new Date(Date.now() + 86400000).toISOString().split('T')[0],
          priority,
          lead_id: leadId ? Number(leadId) : null,
          assigned_to: assignTo ? Number(assignTo) : user?.id,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to create task');
      setIsAddModalOpen(false);
      setTitle('');
      setDueDate('');
      setLeadId('');
      setAssignTo('');
      // Refetch + broadcast so the task shows up in lead pages/dashboards.
      fetchTasks();
      broadcastDataChanged('tasks');
    } catch (err: any) {
      setFormError(err.message || 'Error creating task');
    } finally {
      setSubmitting(false);
    }
  };

  const pendingCount = counts.pending;
  const inProgressCount = counts.inProgress ?? 0;
  const completedCount = counts.completed;
  const overdueCount = counts.overdue;

  /** Tab + card definitions kept in one place so counts and tabs can't drift. */
  const statusTabs: Array<{ key: StatusFilter; label: string; count: number }> = [
    { key: 'pending', label: 'Pending', count: pendingCount },
    { key: 'in_progress', label: 'In Progress', count: inProgressCount },
    { key: 'completed', label: 'Completed', count: completedCount },
    { key: 'all', label: 'All Tasks', count: pendingCount + inProgressCount + completedCount },
  ];

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">Tasks & Reminders</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Action items, executive follow-ups, and automated meeting commitments
          </p>
        </div>
        <button
          onClick={() => {
            setDueDate(new Date(Date.now() + 86400000).toISOString().split('T')[0]);
            setIsAddModalOpen(true);
          }}
          className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow-xs hover:bg-indigo-700 transition-colors self-start"
        >
          <Plus className="h-4 w-4" />
          <span>New Task</span>
        </button>
      </div>

      {/* Metrics — from server-side counts over the full allowed set, so they
          stay accurate no matter which filters are active. */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-5 shadow-2xs">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-400 dark:text-slate-500 uppercase tracking-wider">Pending Tasks</span>
            <Clock className="h-4 w-4 text-amber-500 dark:text-amber-400" />
          </div>
          <p className="mt-2 text-2xl font-bold text-slate-900 dark:text-white">{pendingCount}</p>
        </div>
        <div className="rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-5 shadow-2xs">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-400 dark:text-slate-500 uppercase tracking-wider">In Progress</span>
            <Play className="h-4 w-4 text-sky-500 dark:text-sky-400" />
          </div>
          <p className="mt-2 text-2xl font-bold text-slate-900 dark:text-white">{inProgressCount}</p>
        </div>
        <div className="rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-5 shadow-2xs">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-400 dark:text-slate-500 uppercase tracking-wider">Overdue</span>
            <AlertCircle className="h-4 w-4 text-rose-500 dark:text-rose-400" />
          </div>
          <p className="mt-2 text-2xl font-bold text-rose-600 dark:text-rose-400">{overdueCount}</p>
        </div>
        <div className="rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-5 shadow-2xs">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-400 dark:text-slate-500 uppercase tracking-wider">Completed</span>
            <CheckCircle2 className="h-4 w-4 text-emerald-500 dark:text-emerald-400" />
          </div>
          <p className="mt-2 text-2xl font-bold text-emerald-600 dark:text-emerald-400">{completedCount}</p>
        </div>
      </div>

      {/* Load failure: say so instead of pretending the board is empty. */}
      {loadError && !loading && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-rose-200 bg-rose-50 dark:border-rose-500/30 dark:bg-rose-500/10 px-4 py-3">
          <span className="flex items-center gap-2 text-sm text-rose-700 dark:text-rose-300">
            <AlertCircle className="h-4 w-4 shrink-0" />
            {loadError}
          </span>
          <button
            onClick={() => fetchTasks()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-semibold text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-500/30 hover:bg-rose-100 dark:hover:bg-rose-500/20 transition-colors"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Retry
          </button>
        </div>
      )}

      {/* Controls & Filter bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-3 shadow-2xs">
        <div className="flex flex-wrap items-center gap-1 bg-slate-100 dark:bg-slate-800 p-1 rounded-xl">
          {statusTabs.map((tab) => (
            <button
              key={tab.key}
              onClick={() => setStatusFilter(tab.key)}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                statusFilter === tab.key
                  ? 'bg-white text-indigo-700 dark:text-indigo-300 shadow-2xs'
                  : 'text-slate-600 hover:text-slate-900 dark:hover:text-slate-300'
              }`}
            >
              {tab.label} ({tab.count})
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-medium text-slate-400 dark:text-slate-500">Priority:</span>
          <select
            value={priorityFilter}
            onChange={(e) => setPriorityFilter(e.target.value)}
            className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs text-slate-700 dark:text-slate-200 focus:outline-none"
          >
            <option value="all">All Priorities</option>
            <option value="high">High Priority</option>
            <option value="medium">Medium Priority</option>
            <option value="low">Low Priority</option>
          </select>

          <span className="text-xs font-medium text-slate-400 dark:text-slate-500">Due:</span>
          <select
            value={dueFilter}
            onChange={(e) => setDueFilter(e.target.value)}
            className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs text-slate-700 dark:text-slate-200 focus:outline-none"
          >
            <option value="all">Any Due Date</option>
            <option value="overdue">Overdue</option>
            <option value="today">Due Today</option>
            <option value="week">Next 7 Days</option>
          </select>

          {/* Admin-only: filter the whole team's tasks by employee. */}
          {isAdmin && (
            <>
              <span className="text-xs font-medium text-slate-400 dark:text-slate-500">Employee:</span>
              <select
                value={employeeFilter}
                onChange={(e) => setEmployeeFilter(e.target.value)}
                className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs text-slate-700 dark:text-slate-200 focus:outline-none"
              >
                <option value="all">All Employees</option>
                <option value="me">My Tasks</option>
                {employees.map((emp) => (
                  <option key={emp.id} value={emp.id}>
                    {emp.name}
                  </option>
                ))}
              </select>
            </>
          )}

          {(priorityFilter !== 'all' || dueFilter !== 'all' || employeeFilter !== 'all') && (
            <button
              onClick={() => {
                setPriorityFilter('all');
                setDueFilter('all');
                setEmployeeFilter('all');
              }}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs font-semibold text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200 transition-colors"
              title="Clear all filters"
            >
              <X className="h-3.5 w-3.5" />
              <span>Clear</span>
            </button>
          )}
        </div>
      </div>

      {/* Tasks List */}
      {loading ? (
        <div className="flex py-12 items-center justify-center">
          <Loader2 className="h-6 w-6 animate-spin text-indigo-600 dark:text-indigo-400" />
        </div>
      ) : tasks.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 py-12 text-center text-sm text-slate-500 dark:text-slate-400">
          {loadError
            ? 'Tasks could not be loaded. Use Retry above to try again.'
            : 'No tasks found matching your filter.'}
        </div>
      ) : (
        <div className="rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden shadow-2xs">
          {tasks.map((t) => {
            const isCompleted = t.status === 'completed';
            const isOverdue = !isCompleted && new Date(t.due_date) < new Date(new Date().setHours(0, 0, 0, 0));

            return (
              <div
                key={t.id}
                className={`p-4 flex items-center justify-between gap-4 transition-colors ${
                  isCompleted ? 'bg-slate-50/60 opacity-70' : 'hover:bg-slate-50'
                }`}
              >
                <div className="flex items-start gap-3.5 min-w-0">
                  <button
                    onClick={() => toggleTaskStatus(t)}
                    className="mt-0.5 text-indigo-600 dark:text-indigo-400 hover:text-indigo-800 focus:outline-none"
                  >
                    {isCompleted ? (
                      <CheckCircle2 className="h-5 w-5 text-emerald-600 dark:text-emerald-400 fill-emerald-50" />
                    ) : (
                      <Square className="h-5 w-5 text-slate-300 hover:text-indigo-500" />
                    )}
                  </button>

                  <div className="min-w-0">
                    <p
                      className={`text-sm font-medium ${
                        isCompleted ? 'line-through text-slate-400' : 'text-slate-900'
                      }`}
                    >
                      {t.title}
                    </p>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                      <span className="flex items-center gap-1">
                        <Calendar className="h-3 w-3 text-slate-400 dark:text-slate-500" />
                        <span className={isOverdue ? 'font-bold text-rose-600' : ''}>
                          Due {t.due_date} {isOverdue && '(Overdue)'}
                        </span>
                      </span>
                      <span>•</span>
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-bold uppercase ${
                          t.priority === 'high'
                            ? 'bg-rose-50 text-rose-700'
                            : t.priority === 'medium'
                            ? 'bg-amber-50 text-amber-700'
                            : 'bg-slate-100 text-slate-600'
                        }`}
                      >
                        {t.priority}
                      </span>
                      {t.status === 'in_progress' && (
                        <span className="inline-flex items-center rounded bg-sky-50 dark:bg-sky-500/10 px-1.5 py-0.5 text-[10px] font-bold uppercase text-sky-700 dark:text-sky-300">
                          In Progress
                        </span>
                      )}
                      {t.assigned_to_name && (
                        <span className="inline-flex items-center rounded bg-indigo-50 dark:bg-indigo-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700 dark:text-indigo-300">
                          {t.assigned_to_name}
                        </span>
                      )}
                      {t.lead_id && (
                        <>
                          <span>•</span>
                          <button
                            onClick={() => onNavigate('lead-detail', t.lead_id!)}
                            className="inline-flex items-center gap-0.5 font-semibold text-indigo-600 dark:text-indigo-400 hover:underline"
                          >
                            <span>Deal: {t.lead_name || `#${t.lead_id}`}</span>
                            <ArrowUpRight className="h-3 w-3" />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  {/* Open tasks can be started or paused; completed ones are
                      reopened with the checkbox on the left. */}
                  {!isCompleted && (
                    <button
                      onClick={() => startOrPauseTask(t)}
                      className={`rounded-lg p-1.5 transition-colors ${
                        t.status === 'in_progress'
                          ? 'bg-sky-50 dark:bg-sky-500/10 text-sky-600 dark:text-sky-400'
                          : 'text-slate-300 hover:bg-sky-50 dark:hover:bg-sky-500/10 hover:text-sky-600 dark:hover:text-sky-400'
                      }`}
                      title={t.status === 'in_progress' ? 'Move back to pending' : 'Start working on this task'}
                    >
                      {t.status === 'in_progress' ? (
                        <Pause className="h-4 w-4" />
                      ) : (
                        <Play className="h-4 w-4" />
                      )}
                    </button>
                  )}
                  <button
                    onClick={() => deleteTask(t.id)}
                    className="rounded-lg p-1.5 text-slate-300 hover:bg-rose-50 dark:hover:bg-rose-500/10 hover:text-rose-600 dark:hover:text-rose-400 transition-colors"
                    title="Delete task"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* New Task Modal */}
      {isAddModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4">
          <div className="relative w-full max-w-md rounded-2xl bg-white dark:bg-slate-900 p-6 shadow-2xl border border-slate-100 dark:border-slate-800/60">
            <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800/60 pb-3 mb-4">
              <h2 className="text-base font-bold text-slate-900 dark:text-white">Create Action Item / Task</h2>
              <button
                onClick={() => setIsAddModalOpen(false)}
                className="rounded-lg p-1.5 text-slate-400 dark:text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {formError && (
              <div className="mb-4 rounded-xl bg-red-50 dark:bg-red-500/10 p-3 text-xs text-red-700 dark:text-red-300 border border-red-100">
                {formError}
              </div>
            )}

            <form onSubmit={handleCreateTask} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">Task Title *</label>
                <input
                  type="text"
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="e.g. Send updated pricing proposal with enterprise SLAs"
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 p-2.5 text-sm focus:border-indigo-500 focus:outline-none"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">Due Date</label>
                  <input
                    type="date"
                    value={dueDate}
                    onChange={(e) => setDueDate(e.target.value)}
                    className="w-full rounded-xl border border-slate-200 dark:border-slate-700 p-2.5 text-xs text-slate-800 dark:text-slate-100 focus:border-indigo-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">Priority</label>
                  <select
                    value={priority}
                    onChange={(e) => setPriority(e.target.value as any)}
                    className="w-full rounded-xl border border-slate-200 dark:border-slate-700 p-2.5 text-xs text-slate-800 dark:text-slate-100 focus:border-indigo-500 focus:outline-none"
                  >
                    <option value="high">High Priority</option>
                    <option value="medium">Medium Priority</option>
                    <option value="low">Low Priority</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">Attach to Deal (Optional)</label>
                <select
                  value={leadId}
                  onChange={(e) => setLeadId(e.target.value)}
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 p-2.5 text-xs text-slate-800 dark:text-slate-100 focus:border-indigo-500 focus:outline-none"
                >
                  <option value="">No deal attached</option>
                  {availableLeads.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.name} - {l.company || 'Private'} (${(l.estimated_value || 0).toLocaleString()})
                    </option>
                  ))}
                </select>
              </div>

              {/* Admin-only: assign the task to any employee (backend enforces
                  this too — employees can only create self-assigned tasks). */}
              {isAdmin && (
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">Assign To</label>
                  <select
                    value={assignTo}
                    onChange={(e) => setAssignTo(e.target.value)}
                    className="w-full rounded-xl border border-slate-200 dark:border-slate-700 p-2.5 text-xs text-slate-800 dark:text-slate-100 focus:border-indigo-500 focus:outline-none"
                  >
                    <option value="">{user?.name || 'Me'}</option>
                    {employees.map((emp) => (
                      <option key={emp.id} value={emp.id}>
                        {emp.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div className="flex justify-end gap-3 pt-3 border-t border-slate-100 dark:border-slate-800/60">
                <button
                  type="button"
                  onClick={() => setIsAddModalOpen(false)}
                  className="rounded-xl px-4 py-2 text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white shadow-xs hover:bg-indigo-700 disabled:opacity-50"
                >
                  {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
                  <span>Save Task</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
