import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Plus,
  Loader2,
  CalendarCheck,
  Users,
  ListFilter,
  LayoutGrid,
  Rows3,
  Bell,
  X,
  CheckCircle2,
  AlertCircle,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { scopeMatches, subscribeDataChanged } from '../utils/liveSync';
import { Meeting, MeetingAssignee, SchedulableClient } from '../types';
import {
  addDays,
  addMonths,
  formatDayLabel,
  formatMonthLabel,
  formatReminderOffsets,
  formatTime,
  fromIsoDate,
  groupByDate,
  isPastDate,
  isSameMonth,
  monthGrid,
  todayIso,
  WEEK_HEADERS,
  weekOf,
} from '../utils/calendar';
import { MeetingFormModal } from '../components/MeetingFormModal';
import { MeetingDetailsModal } from '../components/MeetingDetailsModal';

type CalendarView = 'month' | 'week' | 'agenda';

interface SchedulePageProps {
  onNavigate?: (view: string, id?: number) => void;
}

/**
 * The Schedule / Calendar section — a dedicated menu available to admins AND
 * employees.
 *
 * Employees see only the meetings they are assigned to (the API enforces this)
 * and can inspect them; admins additionally get create / edit / cancel /
 * reassign. Reminder times shown here are computed server-side so the calendar
 * and the chatbot always agree.
 */
export const SchedulePage: React.FC<SchedulePageProps> = ({ onNavigate }) => {
  const { authFetch, user } = useAuth();
  const isAdmin = user?.role === 'admin';

  const [meetings, setMeetings] = useState<Meeting[]>([]);
  const [clients, setClients] = useState<SchedulableClient[]>([]);
  const [employees, setEmployees] = useState<MeetingAssignee[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [optionsError, setOptionsError] = useState<string | null>(null);
  const userId = user?.id ?? null;

  const [anchorDate, setAnchorDate] = useState(todayIso());
  const [selectedDate, setSelectedDate] = useState(todayIso());
  const [view, setView] = useState<CalendarView>('month');

  // Admin-only employee filter (view any employee's schedule).
  const [employeeFilter, setEmployeeFilter] = useState<string>('all');
  const [showCancelled, setShowCancelled] = useState(true);

  const [formOpen, setFormOpen] = useState(false);
  const [editingMeeting, setEditingMeeting] = useState<Meeting | null>(null);
  const [formDate, setFormDate] = useState<string>(todayIso());
  const [detailMeeting, setDetailMeeting] = useState<Meeting | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const showToast = useCallback((message: string) => {
    setToast(message);
    setTimeout(() => setToast(null), 3500);
  }, []);

  /** Loads the visible date range for the current view. */
  const rangeForView = useCallback((): { from: string; to: string } => {
    if (view === 'week') {
      const days = weekOf(anchorDate);
      return { from: days[0], to: days[6] };
    }
    if (view === 'agenda') {
      // Agenda shows a forward-looking window from today.
      return { from: todayIso(), to: addDays(anchorDate, 30) };
    }
    const grid = monthGrid(anchorDate);
    return { from: grid[0], to: grid[41] };
  }, [anchorDate, view]);

  const fetchMeetings = useCallback(async () => {
    try {
      const { from, to } = rangeForView();
      const params = new URLSearchParams({ from, to });

      // The employee filter ONLY narrows what the server returns for this
      // request. It is a query parameter on a read - it never writes, moves or
      // deletes anything, so changing it can never cause data loss.
      // 'mine' resolves to the signed-in admin's own user id (never a name).
      if (isAdmin && employeeFilter !== 'all') {
        const targetId = employeeFilter === 'mine' ? userId : Number(employeeFilter);
        if (targetId) params.set('employeeId', String(targetId));
      }

      const res = await authFetch(`/api/scheduling/meetings?${params.toString()}`);
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        // Keep whatever was already on screen rather than blanking the calendar;
        // a failed read must never look like the data was deleted.
        setLoadError(data.error || 'Failed to load meetings');
        return;
      }

      const data = await res.json();
      const all: Meeting[] = data.meetings || [];
      setMeetings(showCancelled ? all : all.filter((m) => m.status !== 'cancelled'));
      setLoadError(null);
    } catch (err: any) {
      setLoadError(err.message || 'Failed to load meetings');
    } finally {
      setLoading(false);
    }
  }, [authFetch, isAdmin, employeeFilter, userId, rangeForView, showCancelled]);

  const fetchOptions = useCallback(async () => {
    try {
      const res = await authFetch('/api/scheduling/options');
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setOptionsError(data.error || 'Failed to load the employee and client pickers');
        return;
      }
      const data = await res.json();
      setClients(data.clients || []);
      setEmployees(data.employees || []);
      setOptionsError(null);
    } catch (err: any) {
      console.error('Failed to load scheduling options:', err);
      setOptionsError(err.message || 'Failed to load the employee and client pickers');
    }
  }, [authFetch]);

  useEffect(() => {
    setLoading(true);
    fetchMeetings();
  }, [fetchMeetings]);

  useEffect(() => {
    fetchOptions();
  }, [fetchOptions]);

  useEffect(
    () =>
      subscribeDataChanged((scope) => {
        if (scopeMatches(scope, ['leads', 'staff'])) fetchOptions();
        if (scopeMatches(scope, ['staff'])) fetchMeetings();
      }),
    [fetchMeetings, fetchOptions]
  );

  useEffect(() => {
    if (
      employeeFilter !== 'all' &&
      employeeFilter !== 'mine' &&
      !employees.some((employee) => String(employee.id) === employeeFilter)
    ) {
      setEmployeeFilter('all');
    }
  }, [employeeFilter, employees]);

  const meetingsByDate = useMemo(() => groupByDate(meetings), [meetings]);

  const openCreate = (date?: string) => {
    setEditingMeeting(null);
    setFormDate(date || selectedDate);
    setFormOpen(true);
  };

  const openEdit = (meeting: Meeting) => {
    setDetailMeeting(null);
    setEditingMeeting(meeting);
    setFormOpen(true);
  };

  const navigate = (direction: number) => {
    if (view === 'week') {
      setAnchorDate(addDays(anchorDate, direction * 7));
      return;
    }
    setAnchorDate(addMonths(anchorDate, view === 'agenda' ? direction : direction));
  };

  const isParticipant = detailMeeting
    ? detailMeeting.employee_ids.includes(user?.id ?? -1)
    : false;

  // Employees may edit/cancel meetings they created themselves; admins may
  // always. The server re-checks this on every call.
  const canModify = Boolean(
    detailMeeting && (isAdmin || detailMeeting.created_by === user?.id)
  );

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-col gap-3 border-b border-slate-200 dark:border-slate-700 pb-4 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-bold tracking-tight text-slate-900 dark:text-white">
            <CalendarDays className="h-5 w-5 text-indigo-600 dark:text-indigo-400" />
            Schedule &amp; Calendar
          </h1>
          <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
            {isAdmin
              ? 'Create, assign and manage every meeting. Reminders are sent 1 hour before each meeting.'
              : 'Schedule your own meetings and see everyone you are assigned to. Reminders are sent 1 hour before each meeting.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {isAdmin && (
            <select
              value={employeeFilter}
              onChange={(e) => setEmployeeFilter(e.target.value)}
              className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200 focus:border-indigo-500 focus:outline-none"
            >
              <option value="all">All employees</option>
              <option value="mine">My schedules</option>
              {employees.map((emp) => (
                <option key={emp.id} value={emp.id}>
                  {emp.name}
                </option>
              ))}
            </select>
          )}
          <div className="flex items-center rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-0.5">
            {(['month', 'week', 'agenda'] as CalendarView[]).map((v) => (
              <button
                key={v}
                onClick={() => setView(v)}
                className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-semibold capitalize transition-colors ${
                  view === v ? 'bg-indigo-600 text-white' : 'text-slate-600 hover:bg-slate-50'
                }`}
              >
                {v === 'month' && <LayoutGrid className="h-3.5 w-3.5" />}
                {v === 'week' && <Rows3 className="h-3.5 w-3.5" />}
                {v === 'agenda' && <ListFilter className="h-3.5 w-3.5" />}
                {v}
              </button>
            ))}
          </div>

          <button
            onClick={() => openCreate()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-indigo-700"
            id="schedule-new-meeting-btn"
          >
            <Plus className="h-3.5 w-3.5" /> New Meeting
          </button>
        </div>
      </div>

      {loadError && (
        <div className="flex items-center gap-2 rounded-xl border border-red-100 bg-red-50 dark:bg-red-500/10 p-3 text-xs text-red-700 dark:text-red-300">
          <AlertCircle className="h-3.5 w-3.5" /> {loadError}
        </div>
      )}

      {/* Calendar navigation */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1.5">
          <button
            onClick={() => navigate(-1)}
            className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-1.5 text-slate-600 dark:text-slate-300 transition-colors hover:bg-slate-50 dark:hover:bg-slate-800"
            aria-label="Previous"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
          <button
            onClick={() => navigate(1)}
            className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-1.5 text-slate-600 dark:text-slate-300 transition-colors hover:bg-slate-50 dark:hover:bg-slate-800"
            aria-label="Next"
          >
            <ChevronRight className="h-4 w-4" />
          </button>
          <button
            onClick={() => {
              setAnchorDate(todayIso());
              setSelectedDate(todayIso());
            }}
            className="ml-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200 transition-colors hover:bg-slate-50 dark:hover:bg-slate-800"
          >
            Today
          </button>
          <h2 className="ml-2 text-sm font-bold text-slate-900 dark:text-white">
            {view === 'week'
              ? `${formatDayLabel(weekOf(anchorDate)[0])} - ${formatDayLabel(weekOf(anchorDate)[6])}`
              : formatMonthLabel(anchorDate)}
          </h2>
        </div>

        <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-slate-600 dark:text-slate-300">
          <input
            type="checkbox"
            checked={showCancelled}
            onChange={(e) => setShowCancelled(e.target.checked)}
            className="h-3.5 w-3.5 rounded border-slate-300 dark:border-slate-600 text-indigo-600 dark:text-indigo-400 focus:ring-indigo-500"
          />
          Show cancelled
        </label>
      </div>

      {loading ? (
        <div className="flex h-64 items-center justify-center rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900">
          <Loader2 className="h-5 w-5 animate-spin text-indigo-600 dark:text-indigo-400" />
        </div>
      ) : view === 'agenda' ? (
        <AgendaView meetings={meetings} onSelect={setDetailMeeting} />
      ) : (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
          <div className="lg:col-span-2">
            <CalendarGrid
              anchorDate={anchorDate}
              view={view}
              meetingsByDate={meetingsByDate}
              selectedDate={selectedDate}
              onSelectDate={(d) => {
                setSelectedDate(d);
                openCreate(d);
              }}
              onSelectMeeting={setDetailMeeting}
            />
          </div>
          <DayPanel
            date={selectedDate}
            meetings={meetingsByDate[selectedDate] || []}
            onSelectMeeting={setDetailMeeting}
            onCreate={() => openCreate(selectedDate)}
          />
        </div>
      )}

      {/* Modals */}
      <MeetingFormModal
        isOpen={formOpen}
        meeting={editingMeeting}
        defaultDate={formDate}
        clients={clients}
        employees={employees}
        onClose={() => setFormOpen(false)}
        onSaved={(meeting) => {
          fetchMeetings();
          showToast(
            editingMeeting
              ? `Meeting #${meeting.id} updated - reminders: ${formatReminderOffsets(meeting.reminder_offsets_minutes)}.`
              : `Meeting scheduled for ${formatDayLabel(meeting.meeting_date)} at ${formatTime(
                  meeting.start_time
                )}. Reminders: ${formatReminderOffsets(meeting.reminder_offsets_minutes)}.`
          );
        }}
      />

      <MeetingDetailsModal
        isOpen={Boolean(detailMeeting)}
        meeting={detailMeeting}
        isAdmin={isAdmin}
        canModify={canModify}
        isParticipant={isParticipant}
        onClose={() => setDetailMeeting(null)}
        onEdit={openEdit}
        onChanged={() => {
          fetchMeetings();
          showToast('Meeting updated.');
        }}
      />

      {toast && (
        <div className="fixed bottom-5 right-5 z-50 flex max-w-sm items-start gap-2 rounded-xl border border-indigo-100 bg-white dark:bg-slate-900 p-3 text-xs font-medium text-slate-700 dark:text-slate-200 shadow-lg">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
          <span>{toast}</span>
          <button onClick={() => setToast(null)} className="ml-1 text-slate-400 dark:text-slate-500 hover:text-slate-600 dark:hover:text-slate-300">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );
};

// ==========================================
// SUB-COMPONENTS
// ==========================================

/** Colour token for a meeting, derived from its status. */
function chipClasses(meeting: Meeting): string {
  if (meeting.status === 'cancelled') {
    return 'bg-slate-100 text-slate-500 dark:text-slate-400 line-through';
  }
  if (meeting.status === 'completed') {
    return 'bg-emerald-50 text-emerald-700';
  }
  if (isPastDate(meeting.meeting_date)) {
    return 'bg-slate-50 text-slate-500';
  }
  return 'bg-indigo-50 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100';
}

const MeetingChip: React.FC<{
  meeting: Meeting;
  onClick: () => void;
  compact?: boolean;
}> = ({ meeting, onClick, compact }) => (
  <button
    onClick={(e) => {
      e.stopPropagation();
      onClick();
    }}
    title={`${formatTime(meeting.start_time)} - ${meeting.title}`}
    className={`flex w-full items-center gap-1 rounded-md px-1.5 py-1 text-left text-[10px] font-semibold transition-colors ${chipClasses(
      meeting
    )} ${compact ? '' : 'mb-0.5'}`}
  >
    <span className="shrink-0 font-bold">{formatTime(meeting.start_time).replace(' ', '')}</span>
    <span className="truncate">{meeting.title}</span>
  </button>
);

interface CalendarGridProps {
  anchorDate: string;
  view: 'month' | 'week';
  meetingsByDate: Record<string, Meeting[]>;
  selectedDate: string;
  onSelectDate: (date: string) => void;
  onSelectMeeting: (meeting: Meeting) => void;
}

const CalendarGrid: React.FC<CalendarGridProps> = ({
  anchorDate,
  view,
  meetingsByDate,
  selectedDate,
  onSelectDate,
  onSelectMeeting,
}) => {
  const days = view === 'week' ? weekOf(anchorDate) : monthGrid(anchorDate);
  const today = todayIso();

  return (
    <div className="overflow-hidden rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xs">
      <div className="grid grid-cols-7 border-b border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50">
        {WEEK_HEADERS.map((label) => (
          <div
            key={label}
            className="px-2 py-2 text-center text-[10px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400"
          >
            {label}
          </div>
        ))}
      </div>

      <div className="grid grid-cols-7">
        {days.map((date) => {
          const dayMeetings = meetingsByDate[date] || [];
          const isToday = date === today;
          const isSelected = date === selectedDate;
          const outsideMonth = view === 'month' && !isSameMonth(date, anchorDate);

          return (
            <div
              key={date}
              onClick={() => onSelectDate(date)}
              className={`min-h-[92px] cursor-pointer border-b border-r border-slate-100 dark:border-slate-800/60 p-1.5 transition-colors ${
                isSelected ? 'bg-indigo-50/50' : 'hover:bg-slate-50'
              } ${outsideMonth ? 'bg-slate-50/60' : ''}`}
            >
              <div className="mb-1 flex items-center justify-between">
                <span
                  className={`inline-flex h-5 min-w-[20px] items-center justify-center rounded-full px-1 text-[10px] font-bold ${
                    isToday
                      ? 'bg-indigo-600 text-white'
                      : outsideMonth
                      ? 'text-slate-300'
                      : 'text-slate-600'
                  }`}
                >
                  {fromIsoDate(date).getDate()}
                </span>
                {dayMeetings.length > 2 && (
                  <span className="text-[9px] font-semibold text-slate-400 dark:text-slate-500">
                    {dayMeetings.length}
                  </span>
                )}
              </div>

              <div className="space-y-0.5">
                {(view === 'week' ? dayMeetings : dayMeetings.slice(0, 3)).map((meeting) => (
                  <MeetingChip
                    key={meeting.id}
                    meeting={meeting}
                    onClick={() => onSelectMeeting(meeting)}
                  />
                ))}
                {view === 'month' && dayMeetings.length > 3 && (
                  <p className="px-1 text-[9px] font-semibold text-slate-400 dark:text-slate-500">
                    +{dayMeetings.length - 3} more
                  </p>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};

interface DayPanelProps {
  date: string;
  meetings: Meeting[];
  onSelectMeeting: (meeting: Meeting) => void;
  onCreate: () => void;
}

/** Right-hand panel: the selected day's agenda. */
const DayPanel: React.FC<DayPanelProps> = ({
  date,
  meetings,
  onSelectMeeting,
  onCreate,
}) => (
  <div className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xs">
    <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800/60 px-4 py-3">
      <div>
        <p className="text-[10px] font-bold uppercase tracking-wide text-indigo-600 dark:text-indigo-400">
          {date === todayIso() ? 'Today' : 'Selected day'}
        </p>
        <p className="text-sm font-bold text-slate-900 dark:text-white">{formatDayLabel(date)}</p>
      </div>
      <button
        onClick={onCreate}
        className="rounded-lg bg-indigo-50 dark:bg-indigo-500/10 p-1.5 text-indigo-600 dark:text-indigo-400 transition-colors hover:bg-indigo-100 dark:hover:bg-indigo-500/15"
        title="Add meeting on this day"
      >
        <Plus className="h-4 w-4" />
      </button>
    </div>

    <div className="space-y-2 p-3">
      {meetings.length === 0 ? (
        <div className="py-8 text-center">
          <CalendarCheck className="mx-auto h-6 w-6 text-slate-300" />
          <p className="mt-1.5 text-xs font-medium text-slate-500 dark:text-slate-400">No meetings for this day</p>
          <p className="text-[11px] text-slate-400 dark:text-slate-500">
            Click + to schedule one — it will be saved to your account.
          </p>
        </div>
      ) : (
        meetings.map((meeting) => (
          <button
            key={meeting.id}
            onClick={() => onSelectMeeting(meeting)}
            className="block w-full rounded-xl border border-slate-200 dark:border-slate-700 p-2.5 text-left transition-colors hover:border-indigo-200 hover:bg-indigo-50/40"
          >
            <div className="flex items-start justify-between gap-2">
              <span className="text-xs font-bold text-indigo-700 dark:text-indigo-300">
                {formatTime(meeting.start_time)}
                {meeting.end_time ? ` - ${formatTime(meeting.end_time)}` : ''}
              </span>
              {meeting.status === 'cancelled' && (
                <span className="rounded bg-red-50 dark:bg-red-500/10 px-1.5 py-0.5 text-[9px] font-bold uppercase text-red-600 dark:text-red-400">
                  Cancelled
                </span>
              )}
            </div>
            <p
              className={`mt-0.5 truncate text-xs font-semibold text-slate-800 dark:text-slate-100 ${
                meeting.status === 'cancelled' ? 'line-through' : ''
              }`}
            >
              {meeting.title}
            </p>
            {meeting.lead_name && (
              <p className="truncate text-[11px] text-slate-500 dark:text-slate-400">
                {meeting.lead_name}
                {meeting.lead_company ? ` (${meeting.lead_company})` : ''}
              </p>
            )}
            <p className="mt-1 flex items-center gap-1 text-[10px] text-slate-400 dark:text-slate-500">
              <Users className="h-3 w-3" />
              {meeting.employees.map((e) => e.name).join(', ') || 'No employees'}
            </p>
            <p className="mt-0.5 flex items-center gap-1 text-[10px] text-amber-600 dark:text-amber-400">
              <Bell className="h-3 w-3" />
              Reminders {formatReminderOffsets(meeting.reminder_offsets_minutes)}
            </p>
          </button>
        ))
      )}
    </div>
  </div>
);

/** Flat forward-looking list, handy for small screens and quick scanning. */
const AgendaView: React.FC<{
  meetings: Meeting[];
  onSelect: (meeting: Meeting) => void;
}> = ({ meetings, onSelect }) => {
  const grouped = useMemo(() => groupByDate(meetings), [meetings]);
  const dates = Object.keys(grouped).sort();

  if (dates.length === 0) {
    return (
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 py-16 text-center">
        <CalendarCheck className="mx-auto h-8 w-8 text-slate-300" />
        <p className="mt-2 text-sm font-semibold text-slate-800 dark:text-slate-100">Nothing scheduled</p>
        <p className="text-xs text-slate-500 dark:text-slate-400">No meetings in the coming weeks.</p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {dates.map((date) => (
        <div key={date} className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xs">
          <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800/60 px-4 py-2.5">
            <span className="text-xs font-bold text-slate-900 dark:text-white">{formatDayLabel(date)}</span>
            {date === todayIso() && (
              <span className="rounded bg-indigo-600 px-1.5 py-0.5 text-[9px] font-bold uppercase text-white">
                Today
              </span>
            )}
          </div>
          <div className="divide-y divide-slate-50">
            {grouped[date].map((meeting) => (
              <button
                key={meeting.id}
                onClick={() => onSelect(meeting)}
                className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-slate-50 dark:hover:bg-slate-800"
              >
                <span className="w-20 shrink-0 text-xs font-bold text-indigo-700 dark:text-indigo-300">
                  {formatTime(meeting.start_time)}
                </span>
                <span className="min-w-0 flex-1">
                  <span
                    className={`block truncate text-sm font-semibold text-slate-800 dark:text-slate-100 ${
                      meeting.status === 'cancelled' ? 'line-through' : ''
                    }`}
                  >
                    {meeting.title}
                  </span>
                  <span className="block truncate text-[11px] text-slate-500 dark:text-slate-400">
                    {meeting.lead_name || 'Internal meeting'} -{' '}
                    {meeting.employees.map((e) => e.name).join(', ')}
                  </span>
                </span>
                <span className="hidden shrink-0 text-[10px] text-amber-600 dark:text-amber-400 sm:block">
                  Reminders {formatReminderOffsets(meeting.reminder_offsets_minutes)}
                </span>
              </button>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
};
