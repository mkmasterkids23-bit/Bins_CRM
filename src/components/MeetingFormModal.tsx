import React, { useEffect, useMemo, useState } from 'react';
import {
  X,
  CalendarDays,
  Clock,
  Users,
  Bell,
  MapPin,
  StickyNote,
  Loader2,
  CheckCircle2,
  AlertCircle,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { Meeting, MeetingAssignee, SchedulableClient } from '../types';
import { formatTime, todayIso } from '../utils/calendar';

interface MeetingFormModalProps {
  isOpen: boolean;
  /** Existing meeting when editing/rescheduling; null when creating. */
  meeting: Meeting | null;
  /** Pre-selected date (YYYY-MM-DD) when opened from a calendar cell. */
  defaultDate?: string;
  clients: SchedulableClient[];
  employees: MeetingAssignee[];
  onClose: () => void;
  onSaved: (meeting: Meeting) => void;
}

const REMINDER_PRESETS = [
  { minutes: 15, label: '15 minutes before' },
  { minutes: 30, label: '30 minutes before' },
  { minutes: 60, label: '1 hour before' },
  { minutes: 120, label: '2 hours before' },
  { minutes: 1440, label: '1 day before' },
];

/**
 * Create / edit / reschedule form.
 *
 * Staff may schedule meetings, and selected employees are added to the meeting
 * so it appears on each attendee's calendar. The reminder time is previewed
 * from the chosen start time so the "1 hour before" rule is visible up front.
 */
export const MeetingFormModal: React.FC<MeetingFormModalProps> = ({
  isOpen,
  meeting,
  defaultDate,
  clients,
  employees,
  onClose,
  onSaved,
}) => {
  const { authFetch } = useAuth();
  const isEditing = Boolean(meeting);

  const [leadId, setLeadId] = useState<string>('');
  const [title, setTitle] = useState('');
  const [purpose, setPurpose] = useState('');
  const [notes, setNotes] = useState('');
  const [location, setLocation] = useState('');
  const [meetingDate, setMeetingDate] = useState('');
  const [startTime, setStartTime] = useState('18:00');
  const [endTime, setEndTime] = useState('');
  const [selectedEmployees, setSelectedEmployees] = useState<number[]>([]);
  const [reminderOffsets, setReminderOffsets] = useState<number[]>([60]);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [employeeSearch, setEmployeeSearch] = useState('');

  // Reset the form whenever the modal opens (or switches between create/edit).
  useEffect(() => {
    if (!isOpen) return;

    if (meeting) {
      setLeadId(meeting.lead_id ? String(meeting.lead_id) : '');
      setTitle(meeting.title || '');
      setPurpose(meeting.purpose || '');
      setNotes(meeting.notes || '');
      setLocation(meeting.location || '');
      setMeetingDate(meeting.meeting_date);
      setStartTime(meeting.start_time);
      setEndTime(meeting.end_time || '');
      setSelectedEmployees(meeting.employee_ids || []);
      setReminderOffsets(meeting.reminder_offsets_minutes || [meeting.reminder_offset_minutes ?? 60]);
    } else {
      setLeadId('');
      setTitle('');
      setPurpose('');
      setNotes('');
      setLocation('');
      setMeetingDate(defaultDate || todayIso());
      setStartTime('18:00');
      setEndTime('');
      setSelectedEmployees([]);
      setReminderOffsets([60]);
    }

    setFormError(null);
    setEmployeeSearch('');
  }, [isOpen, meeting, defaultDate]);

  const selectedClient = useMemo(
    () => clients.find((c) => String(c.id) === leadId) || null,
    [clients, leadId]
  );

  const selectedEmployeeRecords = useMemo(
    () => employees.filter((e) => selectedEmployees.includes(e.id)),
    [employees, selectedEmployees]
  );

  const filteredEmployees = useMemo(() => {
    const term = employeeSearch.trim().toLowerCase();
    if (!term) return employees;
    return employees.filter(
      (e) =>
        e.name.toLowerCase().includes(term) ||
        (e.email || '').toLowerCase().includes(term)
    );
  }, [employees, employeeSearch]);

  const toggleEmployee = (employeeId: number) => {
    setSelectedEmployees((prev) =>
      prev.includes(employeeId) ? prev.filter((id) => id !== employeeId) : [...prev, employeeId]
    );
  };

  /** Preview of the reminder moment, mirroring the server's calculation. */
  const reminderPreview = useMemo(() => {
    if (!meetingDate || !startTime) return '';
    const [y, m, d] = meetingDate.split('-').map(Number);
    const [hh, mm] = startTime.split(':').map(Number);
    const start = new Date(y, m - 1, d, hh, mm);
    if (Number.isNaN(start.getTime())) return '';
    return reminderOffsets.map((offset) => {
      const remindAt = new Date(start.getTime() - offset * 60_000);
      const hhmm = `${String(remindAt.getHours()).padStart(2, '0')}:${String(
        remindAt.getMinutes()
      ).padStart(2, '0')}`;
      const preset = REMINDER_PRESETS.find((item) => item.minutes === offset);
      return `${preset?.label || `${offset} minutes before`}: ${formatTime(hhmm)} on ${remindAt.toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
      })}`;
    });
  }, [meetingDate, startTime, reminderOffsets]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    if (!title.trim()) {
      setFormError('Meeting title / purpose is required');
      return;
    }
    if (!meetingDate) {
      setFormError('Please choose a meeting date');
      return;
    }
    if (!startTime) {
      setFormError('Please choose a meeting time');
      return;
    }
    if (reminderOffsets.length === 0) {
      setFormError('Select at least one reminder time');
      return;
    }
    if (endTime && endTime <= startTime) {
      setFormError('End time must be after the start time');
      return;
    }
    // No employee picked is fine: the meeting is always saved to YOUR account
    // (the server attaches the signed-in user), with or without extra attendees.

    setSubmitting(true);
    try {
      const payload = {
        leadId: leadId ? Number(leadId) : null,
        title: title.trim(),
        purpose: purpose.trim(),
        notes: notes.trim(),
        location: location.trim(),
        meetingDate,
        startTime,
        endTime: endTime || null,
        employeeIds: selectedEmployees,
        reminderOffsetsMinutes: reminderOffsets,
      };

      const res = await authFetch(
        isEditing ? `/api/scheduling/meetings/${meeting!.id}` : '/api/scheduling/meetings',
        {
          method: isEditing ? 'PATCH' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }
      );

      const data = await res.json();
      if (!res.ok) {
        setFormError(data.error || 'Failed to save the meeting');
        return;
      }

      onSaved(data.meeting);
      onClose();
    } catch (err: any) {
      setFormError(err.message || 'Failed to save the meeting');
    } finally {
      setSubmitting(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-900/60 p-4 backdrop-blur-xs">
      <div className="relative my-8 w-full max-w-2xl rounded-2xl border border-slate-100 dark:border-slate-800/60 bg-white dark:bg-slate-900 shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800/60 px-6 py-4">
          <div>
            <h2 className="flex items-center gap-2 text-base font-bold text-slate-900 dark:text-white">
              <CalendarDays className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
              {isEditing ? 'Edit / Reschedule Meeting' : 'Schedule New Meeting'}
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              {isEditing
                ? 'Changing the time automatically recalculates the reminder.'
                : 'Link a client, pick the time and select everyone who should see it on their calendar.'}
            </p>
          </div>
          <button
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 dark:text-slate-500 transition-colors hover:bg-slate-100 dark:hover:bg-slate-700 hover:text-slate-600 dark:hover:text-slate-300"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {formError && (
          <div className="mx-6 mt-4 flex items-start gap-2 rounded-xl border border-red-100 bg-red-50 dark:bg-red-500/10 p-3 text-xs text-red-700 dark:text-red-300">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{formError}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4 px-6 py-5">
          <div>
            <label className="mb-1 block text-xs font-semibold text-slate-700 dark:text-slate-200">
              Client / Lead
            </label>
            <select
              value={leadId}
              onChange={(e) => setLeadId(e.target.value)}
              className="w-full rounded-xl border border-slate-200 dark:border-slate-700 p-2.5 text-sm text-slate-800 dark:text-slate-100 focus:border-indigo-500 focus:outline-none"
            >
              <option value="">Internal meeting (no client)</option>
              {clients.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                  {c.company ? ` - ${c.company}` : ''} ({c.status})
                </option>
              ))}
            </select>
            {selectedClient?.email && (
              <p className="mt-1 text-[11px] text-slate-400 dark:text-slate-500">{selectedClient.email}</p>
            )}
          </div>

          <div>
            <label className="mb-1 block text-xs font-semibold text-slate-700 dark:text-slate-200">
              Meeting Title / Purpose *
            </label>
            <input
              type="text"
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. Client discussion"
              className="w-full rounded-xl border border-slate-200 dark:border-slate-700 p-2.5 text-sm focus:border-indigo-500 focus:outline-none"
            />
          </div>

          <div>
            <label className="mb-1 block text-xs font-semibold text-slate-700 dark:text-slate-200">Purpose</label>
            <input
              type="text"
              value={purpose}
              onChange={(e) => setPurpose(e.target.value)}
              placeholder="e.g. Discuss website scope and timeline"
              className="w-full rounded-xl border border-slate-200 dark:border-slate-700 p-2.5 text-sm focus:border-indigo-500 focus:outline-none"
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label className="mb-1 block text-xs font-semibold text-slate-700 dark:text-slate-200">Date *</label>
              <input
                type="date"
                required
                value={meetingDate}
                onChange={(e) => setMeetingDate(e.target.value)}
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 p-2.5 text-sm text-slate-800 dark:text-slate-100 focus:border-indigo-500 focus:outline-none"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold text-slate-700 dark:text-slate-200">Start Time *</label>
              <input
                type="time"
                required
                value={startTime}
                onChange={(e) => setStartTime(e.target.value)}
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 p-2.5 text-sm text-slate-800 dark:text-slate-100 focus:border-indigo-500 focus:outline-none"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold text-slate-700 dark:text-slate-200">
                End Time <span className="font-normal text-slate-400 dark:text-slate-500">(optional)</span>
              </label>
              <input
                type="time"
                value={endTime}
                onChange={(e) => setEndTime(e.target.value)}
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 p-2.5 text-sm text-slate-800 dark:text-slate-100 focus:border-indigo-500 focus:outline-none"
              />
            </div>
          </div>

          <div className="rounded-xl border border-amber-100 bg-amber-50/60 p-3">
            <div className="flex items-center gap-2">
              <Bell className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
              <label className="text-xs font-semibold text-amber-900">Reminder</label>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              {REMINDER_PRESETS.map((preset) => (
                <button
                  key={preset.minutes}
                  type="button"
                  onClick={() =>
                    setReminderOffsets((current) =>
                      current.includes(preset.minutes)
                        ? current.filter((offset) => offset !== preset.minutes)
                        : [...current, preset.minutes]
                    )
                  }
                  className={`rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                    reminderOffsets.includes(preset.minutes)
                      ? 'bg-amber-600 text-white'
                      : 'bg-white text-amber-800 dark:text-amber-200 ring-1 ring-amber-200 dark:ring-amber-500/30 hover:bg-amber-100'
                  }`}
                >
                  {preset.label}
                </button>
              ))}
            </div>
            {reminderOffsets.length === 0 && (
              <p className="mt-2 text-[11px] font-medium text-amber-800 dark:text-amber-200">
                Select at least one reminder time.
              </p>
            )}
            {reminderPreview.length > 0 && (
              <ul className="mt-2 space-y-1 text-[11px] font-medium text-amber-800 dark:text-amber-200">
                {reminderPreview.map((preview) => <li key={preview}>{preview}</li>)}
              </ul>
            )}
          </div>

          <div>
            <label className="mb-1 block text-xs font-semibold text-slate-700 dark:text-slate-200">
              Employees attending / handling <span className="font-normal text-slate-400 dark:text-slate-500">(optional — saved to your account even if nobody else is picked)</span>
            </label>

            {selectedEmployeeRecords.length > 0 && (
              <div className="mb-2 flex flex-wrap items-center gap-1.5 rounded-xl border border-indigo-100 bg-indigo-50/60 p-2">
                <span className="text-[11px] font-semibold text-indigo-700 dark:text-indigo-300">Selected:</span>
                {selectedEmployeeRecords.map((emp) => (
                  <span
                    key={emp.id}
                    className="inline-flex items-center gap-1 rounded-lg bg-white dark:bg-slate-900 px-2 py-1 text-[11px] font-semibold text-indigo-700 dark:text-indigo-300 shadow-xs ring-1 ring-indigo-200 dark:ring-indigo-500/30"
                  >
                    {emp.name}
                    <button
                      type="button"
                      onClick={() => toggleEmployee(emp.id)}
                      className="text-indigo-400 transition-colors hover:text-red-600 dark:hover:text-red-400"
                      aria-label={`Remove ${emp.name}`}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            <input
              type="text"
              value={employeeSearch}
              onChange={(e) => setEmployeeSearch(e.target.value)}
              placeholder="Search employees..."
              className="mb-2 w-full rounded-xl border border-slate-200 dark:border-slate-700 p-2 text-xs focus:border-indigo-500 focus:outline-none"
            />

            <div className="max-h-44 overflow-y-auto rounded-xl border border-slate-200 dark:border-slate-700">
              {filteredEmployees.length === 0 ? (
                <p className="px-3 py-4 text-center text-xs text-slate-400 dark:text-slate-500">
                  No employees match your search.
                </p>
              ) : (
                filteredEmployees.map((emp) => {
                  const checked = selectedEmployees.includes(emp.id);
                  return (
                    <button
                      key={emp.id}
                      type="button"
                      onClick={() => toggleEmployee(emp.id)}
                      className={`flex w-full items-center justify-between gap-2 border-b border-slate-50 px-3 py-2 text-left text-xs transition-colors last:border-b-0 ${
                        checked ? 'bg-indigo-50/70' : 'hover:bg-slate-50'
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <span
                          className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                            checked
                              ? 'border-indigo-600 bg-indigo-600 text-white'
                              : 'border-slate-300 bg-white'
                          }`}
                        >
                          {checked && <CheckCircle2 className="h-3 w-3" />}
                        </span>
                        <span className="min-w-0">
                          <span className="block truncate font-semibold text-slate-800 dark:text-slate-100">
                            {emp.name}
                          </span>
                          <span className="block truncate text-[10px] text-slate-400 dark:text-slate-500">
                            {emp.email}
                          </span>
                        </span>
                      </span>
                      <span className="shrink-0 rounded bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5 text-[9px] font-semibold uppercase text-slate-500 dark:text-slate-400">
                        {emp.role}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </div>

          <div>
            <label className="mb-1 block text-xs font-semibold text-slate-700 dark:text-slate-200">Location</label>
            <div className="relative">
              <MapPin className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400 dark:text-slate-500" />
              <input
                type="text"
                value={location}
                onChange={(e) => setLocation(e.target.value)}
                placeholder="e.g. Office, Zoom, client HQ"
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 py-2.5 pl-9 pr-3 text-sm focus:border-indigo-500 focus:outline-none"
              />
            </div>
          </div>

          <div>
            <label className="mb-1 block text-xs font-semibold text-slate-700 dark:text-slate-200">
              Meeting Notes / Details
            </label>
            <div className="relative">
              <StickyNote className="pointer-events-none absolute left-3 top-3 h-3.5 w-3.5 text-slate-400 dark:text-slate-500" />
              <textarea
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                rows={3}
                placeholder="Agenda, links, anything the attendees should prepare..."
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 py-2.5 pl-9 pr-3 text-sm focus:border-indigo-500 focus:outline-none"
              />
            </div>
          </div>

          <div className="flex items-center justify-end gap-2 border-t border-slate-100 dark:border-slate-800/60 pt-4">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl px-4 py-2 text-xs font-semibold text-slate-600 dark:text-slate-300 transition-colors hover:bg-slate-100 dark:hover:bg-slate-700"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-indigo-700 disabled:opacity-50"
            >
              {submitting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : isEditing ? (
                <Clock className="h-3.5 w-3.5" />
              ) : (
                <Users className="h-3.5 w-3.5" />
              )}
              {isEditing ? 'Save Changes' : 'Confirm Meeting'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
