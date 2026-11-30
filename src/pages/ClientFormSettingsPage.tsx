import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  Plus,
  ArrowUp,
  ArrowDown,
  Trash2,
  Edit2,
  CheckCircle2,
  AlertCircle,
  X,
  ListChecks,
  FormInput,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { scopeMatches, subscribeDataChanged, broadcastDataChanged } from '../utils/liveSync';
import {
  ClientFormField,
  ClientFormFieldType,
  WebsiteChecklistItem,
} from '../types';

type Tab = 'fields' | 'checklist';

const FIELD_TYPE_LABELS: Record<ClientFormFieldType, string> = {
  text: 'Text',
  select: 'Select / Dropdown',
  textarea: 'Text Area',
  email: 'Email',
  tel: 'Phone Number',
  number: 'Number (Digits Only)',
};
const FIELD_TYPES: ClientFormFieldType[] = ['text', 'select', 'textarea', 'email', 'tel', 'number'];

export const ClientFormSettingsPage: React.FC = () => {
  const { authFetch } = useAuth();
  const [tab, setTab] = useState<Tab>('fields');

  const [fields, setFields] = useState<ClientFormField[]>([]);
  const [checklist, setChecklist] = useState<WebsiteChecklistItem[]>([]);
  // Which employee(s) each website type routes to (admin-only). Kept next to
  // the checklist so a new type can be assigned the moment it is created —
  // the same map the Employees page edits.
  const [, setAssignedByType] = useState<Record<number, number[]>>({});
  const [, setAssignableEmployees] = useState<
    Array<{ id: number; name: string; email: string }>
  >([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; kind: 'success' | 'error' } | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Monotonic guards prevent stale GET responses from overwriting newer mutation state.
  const fetchSeqRef = useRef(0);
  const mutationEpochRef = useRef(0);

  // Field modal state
  const [showFieldModal, setShowFieldModal] = useState(false);
  const [editingField, setEditingField] = useState<ClientFormField | null>(null);
  const [fieldForm, setFieldForm] = useState({
    label: '',
    type: 'text' as ClientFormFieldType,
    required: false,
    placeholder: '',
    options: '',
    enabled: true,
  });
  const [fieldFormError, setFieldFormError] = useState<string | null>(null);
  const [savingField, setSavingField] = useState(false);

  // Checklist modal state
  const [showChecklistModal, setShowChecklistModal] = useState(false);
  const [editingChecklist, setEditingChecklist] = useState<WebsiteChecklistItem | null>(null);
  const [checklistForm, setChecklistForm] = useState({ label: '', enabled: true });
  const [checklistFormError, setChecklistFormError] = useState<string | null>(null);
  const [savingChecklist, setSavingChecklist] = useState(false);

  // In-flight row/reorder locks
  const [togglingFieldIds, setTogglingFieldIds] = useState<Record<number, boolean>>({});
  const [togglingChecklistIds, setTogglingChecklistIds] = useState<Record<number, boolean>>({});
  const [reorderingFields, setReorderingFields] = useState(false);
  const [reorderingChecklist, setReorderingChecklist] = useState(false);

  // Delete confirm
  const [deleteTarget, setDeleteTarget] = useState<{
    kind: 'field' | 'checklist';
    id: number;
    label: string;
  } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const showToast = useCallback((message: string, kind: 'success' | 'error' = 'success') => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast({ message, kind });
    toastTimerRef.current = setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 3200);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const fetchAll = useCallback(
    async ({ silent = false }: { silent?: boolean } = {}) => {
      const seq = ++fetchSeqRef.current;
      const epochAtStart = mutationEpochRef.current;
      try {
        if (!silent) setLoading(true);
        const [fieldsRes, checklistRes] = await Promise.all([
          authFetch('/api/admin/client-form/fields'),
          authFetch('/api/admin/client-form/checklist'),
        ]);
        if (seq !== fetchSeqRef.current || epochAtStart !== mutationEpochRef.current) {
          return;
        }
        const errs: string[] = [];
        if (fieldsRes.ok) {
          const d = await fieldsRes.json();
          if (seq === fetchSeqRef.current && epochAtStart === mutationEpochRef.current) {
            setFields(Array.isArray(d.fields) ? d.fields : []);
          }
        } else {
          const d = await fieldsRes.json().catch(() => null);
          errs.push(d?.error || 'Failed to load form fields');
        }
        if (checklistRes.ok) {
          const d = await checklistRes.json();
          if (seq === fetchSeqRef.current && epochAtStart === mutationEpochRef.current) {
            setChecklist(Array.isArray(d.checklist) ? d.checklist : []);
            setAssignedByType(d.assignedByType || {});
            setAssignableEmployees(d.activeEmployees || []);
          }
        } else {
          const d = await checklistRes.json().catch(() => null);
          errs.push(d?.error || 'Failed to load website checklist');
        }
        if (seq === fetchSeqRef.current) {
          setLoadError(errs.length > 0 ? errs.join(' · ') : null);
        }
      } catch (err) {
        if (seq === fetchSeqRef.current) {
          console.error('Failed to load client form config:', err);
          setLoadError('Unable to load client form settings. Please check your connection and retry.');
        }
      } finally {
        if (seq === fetchSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [authFetch]
  );

  useEffect(() => {
    fetchAll();
  }, [fetchAll]);

  useEffect(
    () =>
      subscribeDataChanged(
        (scope) => {
          if (scopeMatches(scope, 'client-form-config')) fetchAll({ silent: true });
        },
        { ignoreOwn: true }
      ),
    [fetchAll]
  );

  /* ---------- Field handlers ---------- */

  const openAddField = () => {
    setEditingField(null);
    setFieldForm({
      label: '',
      type: 'text',
      required: false,
      placeholder: '',
      options: '',
      enabled: true,
    });
    setFieldFormError(null);
    setShowFieldModal(true);
  };

  const openEditField = (field: ClientFormField) => {
    setEditingField(field);
    setFieldForm({
      label: field.label,
      type: field.type || 'text',
      required: Boolean(field.required),
      placeholder: field.placeholder || '',
      options: field.options || '',
      enabled: Boolean(field.enabled),
    });
    setFieldFormError(null);
    setShowFieldModal(true);
  };

  const handleSaveField = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingField) return;
    setFieldFormError(null);
    if (!fieldForm.label.trim()) {
      setFieldFormError('Field label is required');
      return;
    }
    const normalizedOptions =
      fieldForm.type === 'select'
        ? fieldForm.options
            .split(',')
            .map((opt) => opt.trim())
            .filter(Boolean)
            .join(', ')
        : '';
    if (fieldForm.type === 'select' && !normalizedOptions) {
      setFieldFormError('Select fields need at least one option (comma separated)');
      return;
    }

    const payload = {
      label: fieldForm.label.trim(),
      type: fieldForm.type,
      required: fieldForm.required,
      placeholder: fieldForm.placeholder.trim(),
      options: normalizedOptions,
      enabled: fieldForm.enabled,
    };

    setSavingField(true);
    try {
      const res = await authFetch(
        editingField
          ? `/api/admin/client-form/fields/${editingField.id}`
          : '/api/admin/client-form/fields',
        {
          method: editingField ? 'PATCH' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }
      );
      const d = await res.json().catch(() => null);
      if (!res.ok) {
        if (res.status === 404 && Array.isArray(d?.fields)) {
          mutationEpochRef.current += 1;
          setFields(d.fields);
        }
        setFieldFormError(
          d?.error || (editingField ? 'Failed to update field' : 'Failed to add field')
        );
        return;
      }

      mutationEpochRef.current += 1;
      if (Array.isArray(d?.fields)) {
        setFields(d.fields);
      } else {
        await fetchAll({ silent: true });
      }
      setShowFieldModal(false);
      setEditingField(null);
      setLoadError(null);
      showToast(editingField ? 'Field updated' : 'Field added');
      broadcastDataChanged('client-form-config');
    } catch {
      setFieldFormError('Network error. Please try again.');
    } finally {
      setSavingField(false);
    }
  };

  const handleToggleFieldEnabled = async (field: ClientFormField) => {
    if (togglingFieldIds[field.id]) return;
    setTogglingFieldIds((prev) => ({ ...prev, [field.id]: true }));
    try {
      const res = await authFetch(`/api/admin/client-form/fields/${field.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !field.enabled }),
      });
      const d = await res.json().catch(() => null);
      if (!res.ok) {
        if (Array.isArray(d?.fields)) {
          mutationEpochRef.current += 1;
          setFields(d.fields);
        } else {
          await fetchAll({ silent: true });
        }
        showToast(d?.error || 'Failed to update field visibility', 'error');
        return;
      }

      mutationEpochRef.current += 1;
      if (Array.isArray(d?.fields)) {
        setFields(d.fields);
      } else if (d?.field) {
        setFields((prev) => prev.map((f) => (f.id === field.id ? d.field : f)));
      } else {
        setFields((prev) =>
          prev.map((f) => (f.id === field.id ? { ...f, enabled: !field.enabled } : f))
        );
      }
      showToast(field.enabled ? 'Field hidden from form' : 'Field visible on form');
      broadcastDataChanged('client-form-config');
    } catch {
      showToast('Network error while updating field', 'error');
    } finally {
      setTogglingFieldIds((prev) => {
        const next = { ...prev };
        delete next[field.id];
        return next;
      });
    }
  };

  const handleMoveField = async (index: number, direction: 'up' | 'down') => {
    if (reorderingFields) return;
    const target = direction === 'up' ? index - 1 : index + 1;
    if (target < 0 || target >= fields.length) return;
    const reordered = [...fields];
    const [moved] = reordered.splice(index, 1);
    reordered.splice(target, 0, moved);

    setReorderingFields(true);
    try {
      const res = await authFetch('/api/admin/client-form/fields/reorder', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: reordered.map((f) => f.id) }),
      });
      const d = await res.json().catch(() => null);
      if (!res.ok) {
        if (Array.isArray(d?.fields)) {
          mutationEpochRef.current += 1;
          setFields(d.fields);
        } else {
          await fetchAll({ silent: true });
        }
        showToast(d?.error || 'Failed to reorder fields', 'error');
        return;
      }
      mutationEpochRef.current += 1;
      setFields(Array.isArray(d?.fields) ? d.fields : reordered);
      showToast('Field order updated');
      broadcastDataChanged('client-form-config');
    } catch {
      showToast('Network error while reordering fields', 'error');
    } finally {
      setReorderingFields(false);
    }
  };

  /* ---------- Checklist handlers ---------- */

  const openAddChecklist = () => {
    setEditingChecklist(null);
    setChecklistForm({ label: '', enabled: true });
    setChecklistFormError(null);
    setShowChecklistModal(true);
  };

  const openEditChecklist = (item: WebsiteChecklistItem) => {
    setEditingChecklist(item);
    setChecklistForm({ label: item.label, enabled: Boolean(item.enabled) });
    setChecklistFormError(null);
    setShowChecklistModal(true);
  };

  const handleSaveChecklist = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingChecklist) return;
    setChecklistFormError(null);
    if (!checklistForm.label.trim()) {
      setChecklistFormError('Checklist label is required');
      return;
    }

    const payload = { label: checklistForm.label.trim(), enabled: checklistForm.enabled };

    setSavingChecklist(true);
    try {
      const res = await authFetch(
        editingChecklist
          ? `/api/admin/client-form/checklist/${editingChecklist.id}`
          : '/api/admin/client-form/checklist',
        {
          method: editingChecklist ? 'PATCH' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }
      );
      const d = await res.json().catch(() => null);
      if (!res.ok) {
        if (res.status === 404 && Array.isArray(d?.checklist)) {
          mutationEpochRef.current += 1;
          setChecklist(d.checklist);
        }
        setChecklistFormError(
          d?.error || (editingChecklist ? 'Failed to update item' : 'Failed to add item')
        );
        return;
      }

      mutationEpochRef.current += 1;
      if (Array.isArray(d?.checklist)) {
        setChecklist(d.checklist);
      } else {
        await fetchAll({ silent: true });
      }
      setShowChecklistModal(false);
      setEditingChecklist(null);
      setLoadError(null);
      showToast(editingChecklist ? 'Checklist item updated' : 'Checklist item added');
      broadcastDataChanged('client-form-config');
    } catch {
      setChecklistFormError('Network error. Please try again.');
    } finally {
      setSavingChecklist(false);
    }
  };

  const handleToggleChecklistEnabled = async (item: WebsiteChecklistItem) => {
    if (togglingChecklistIds[item.id]) return;
    setTogglingChecklistIds((prev) => ({ ...prev, [item.id]: true }));
    try {
      const res = await authFetch(`/api/admin/client-form/checklist/${item.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !item.enabled }),
      });
      const d = await res.json().catch(() => null);
      if (!res.ok) {
        if (Array.isArray(d?.checklist)) {
          mutationEpochRef.current += 1;
          setChecklist(d.checklist);
        } else {
          await fetchAll({ silent: true });
        }
        showToast(d?.error || 'Failed to update checklist item', 'error');
        return;
      }
      mutationEpochRef.current += 1;
      if (Array.isArray(d?.checklist)) {
        setChecklist(d.checklist);
      } else if (d?.item) {
        setChecklist((prev) => prev.map((c) => (c.id === item.id ? d.item : c)));
      } else {
        setChecklist((prev) =>
          prev.map((c) => (c.id === item.id ? { ...c, enabled: !item.enabled } : c))
        );
      }
      showToast(item.enabled ? 'Checklist item hidden' : 'Checklist item shown');
      broadcastDataChanged('client-form-config');
    } catch {
      showToast('Network error while updating checklist item', 'error');
    } finally {
      setTogglingChecklistIds((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
    }
  };

  const handleMoveChecklist = async (index: number, direction: 'up' | 'down') => {
    if (reorderingChecklist) return;
    const target = direction === 'up' ? index - 1 : index + 1;
    if (target < 0 || target >= checklist.length) return;
    const reordered = [...checklist];
    const [moved] = reordered.splice(index, 1);
    reordered.splice(target, 0, moved);

    setReorderingChecklist(true);
    try {
      const res = await authFetch('/api/admin/client-form/checklist/reorder', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: reordered.map((c) => c.id) }),
      });
      const d = await res.json().catch(() => null);
      if (!res.ok) {
        if (Array.isArray(d?.checklist)) {
          mutationEpochRef.current += 1;
          setChecklist(d.checklist);
        } else {
          await fetchAll({ silent: true });
        }
        showToast(d?.error || 'Failed to reorder checklist', 'error');
        return;
      }
      mutationEpochRef.current += 1;
      setChecklist(Array.isArray(d?.checklist) ? d.checklist : reordered);
      showToast('Checklist order updated');
      broadcastDataChanged('client-form-config');
    } catch {
      showToast('Network error while reordering checklist', 'error');
    } finally {
      setReorderingChecklist(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    const endpoint =
      deleteTarget.kind === 'field'
        ? `/api/admin/client-form/fields/${deleteTarget.id}`
        : `/api/admin/client-form/checklist/${deleteTarget.id}`;
    try {
      const res = await authFetch(endpoint, { method: 'DELETE' });
      const d = await res.json().catch(() => null);
      if (res.ok) {
        mutationEpochRef.current += 1;
        // Server returns the fully re-numbered list — use it directly so the
        // table reflects the permanent deletion immediately.
        if (deleteTarget.kind === 'field' && Array.isArray(d?.fields)) {
          setFields(d.fields);
        } else if (deleteTarget.kind === 'checklist' && Array.isArray(d?.checklist)) {
          setChecklist(d.checklist);
        } else {
          await fetchAll({ silent: true });
        }
        broadcastDataChanged('client-form-config');
        setDeleteTarget(null);
        showToast(deleteTarget.kind === 'field' ? 'Field deleted' : 'Checklist item deleted');
      } else if (res.status === 404) {
        mutationEpochRef.current += 1;
        if (deleteTarget.kind === 'field' && Array.isArray(d?.fields)) {
          setFields(d.fields);
        } else if (deleteTarget.kind === 'checklist' && Array.isArray(d?.checklist)) {
          setChecklist(d.checklist);
        } else {
          await fetchAll({ silent: true });
        }
        broadcastDataChanged('client-form-config');
        setDeleteTarget(null);
        showToast('Item no longer exists — list refreshed');
      } else {
        setDeleteError(d?.error || 'Failed to delete. Please try again.');
      }
    } catch {
      setDeleteError('Network error. Please try again.');
    } finally {
      setDeleting(false);
    }
  };

  const openDeleteTarget = (kind: 'field' | 'checklist', id: number, label: string) => {
    setDeleteError(null);
    setDeleteTarget({ kind, id, label });
  };

  const inputClass =
    'w-full rounded-lg border border-slate-300 dark:border-slate-600 p-2 text-xs text-slate-900 dark:text-white focus:border-indigo-600 focus:outline-hidden';

  return (
    <div className="space-y-6">
      {/* Toast */}
      {toast && (
        <div
          className={`fixed bottom-5 right-5 z-50 flex items-center gap-2 rounded-lg border px-4 py-3 text-xs font-semibold shadow-lg animate-in fade-in slide-in-from-bottom-2 ${
            toast.kind === 'error'
              ? 'border-rose-200 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 text-rose-800 dark:text-rose-200'
              : 'border-emerald-200 dark:border-emerald-500/30 bg-emerald-50 dark:bg-emerald-500/10 text-emerald-800 dark:text-emerald-200'
          }`}
        >
          {toast.kind === 'error' ? (
            <AlertCircle className="h-4 w-4 text-rose-600 dark:text-rose-400" />
          ) : (
            <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
          )}
          <span>{toast.message}</span>
        </div>
      )}

      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b border-slate-200 dark:border-slate-700 pb-4">
        <div>
          <h1 className="text-xl font-bold tracking-tight text-slate-900 dark:text-white">
            Client Form Settings
          </h1>
          <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
            Manage the fields and website-type checklist shown on the public Client Intake
            Form. Changes apply immediately.
          </p>
        </div>
      </div>

      {loadError && (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-rose-200 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 px-4 py-3 text-xs text-rose-700 dark:text-rose-300">
          <div className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{loadError}</span>
          </div>
          <button
            type="button"
            onClick={() => fetchAll()}
            className="rounded-md border border-rose-300 dark:border-rose-500/40 px-2.5 py-1 text-[11px] font-semibold hover:bg-rose-100 dark:hover:bg-rose-500/20"
          >
            Retry
          </button>
        </div>
      )}

      {/* Tabs */}
      <div className="flex gap-2 border-b border-slate-200 dark:border-slate-700">
        <button
          type="button"
          onClick={() => setTab('fields')}
          className={`inline-flex items-center gap-2 border-b-2 px-4 py-2.5 text-xs font-bold transition-colors ${
            tab === 'fields'
              ? 'border-indigo-600 text-indigo-700'
              : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-800'
          }`}
        >
          <FormInput className="h-4 w-4" />
          Form Fields
        </button>
        <button
          type="button"
          onClick={() => setTab('checklist')}
          className={`inline-flex items-center gap-2 border-b-2 px-4 py-2.5 text-xs font-bold transition-colors ${
            tab === 'checklist'
              ? 'border-indigo-600 text-indigo-700'
              : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-800'
          }`}
        >
          <ListChecks className="h-4 w-4" />
          Website Types Checklist
        </button>
      </div>

      {loading ? (
        <div className="flex h-48 items-center justify-center">
          <div className="h-6 w-6 animate-spin rounded-full border-2 border-indigo-600 border-t-transparent" />
        </div>
      ) : tab === 'fields' ? (
        /* ================= FORM FIELDS ================= */
        <div className="space-y-4">
          <div className="flex justify-end">
            <button
              onClick={openAddField}
              id="add-client-form-field-btn"
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white shadow-xs hover:bg-indigo-700 transition-colors"
            >
              <Plus className="h-4 w-4" />
              <span>Add Form Field</span>
            </button>
          </div>

          <div className="overflow-hidden rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xs">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs text-slate-600 dark:text-slate-300" id="client-form-fields-table">
                <thead className="border-b border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  <tr>
                    <th className="py-3 px-4 text-center w-20">Order</th>
                    <th className="py-3 px-4">Field Label</th>
                    <th className="py-3 px-4">Type</th>
                    <th className="py-3 px-4 text-center">Mandatory</th>
                    <th className="py-3 px-4">Placeholder / Options</th>
                    <th className="py-3 px-4 text-center">Visible</th>
                    <th className="py-3 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {fields.length === 0 && (
                    <tr>
                      <td colSpan={7} className="py-8 text-center text-slate-400 dark:text-slate-500">
                        No custom fields yet. Click &quot;Add Form Field&quot; to create one.
                      </td>
                    </tr>
                  )}
                  {fields.map((field, idx) => (
                    <tr
                      key={field.id}
                      className={`hover:bg-slate-50/70 transition-colors ${
                        !field.enabled ? 'opacity-50 bg-slate-50/40' : ''
                      }`}
                    >
                      <td className="py-3.5 px-4">
                        <div className="flex items-center justify-center gap-1">
                          <span className="flex h-6 w-6 items-center justify-center rounded-full bg-slate-100 dark:bg-slate-800 font-bold text-slate-800 dark:text-slate-100 text-[11px]">
                            {field.sort_order}
                          </span>
                          <div className="flex flex-col">
                            <button
                              disabled={idx === 0 || reorderingFields}
                              onClick={() => handleMoveField(idx, 'up')}
                              className="p-0.5 text-slate-400 dark:text-slate-500 hover:text-slate-700 dark:hover:text-slate-200 disabled:opacity-20"
                              title="Move Up"
                            >
                              <ArrowUp className="h-3 w-3" />
                            </button>
                            <button
                              disabled={idx === fields.length - 1 || reorderingFields}
                              onClick={() => handleMoveField(idx, 'down')}
                              className="p-0.5 text-slate-400 dark:text-slate-500 hover:text-slate-700 dark:hover:text-slate-200 disabled:opacity-20"
                              title="Move Down"
                            >
                              <ArrowDown className="h-3 w-3" />
                            </button>
                          </div>
                        </div>
                      </td>
                      <td className="py-3.5 px-4 font-semibold text-slate-900 dark:text-white">{field.label}</td>
                      <td className="py-3.5 px-4">
                        <span className="rounded bg-slate-100 dark:bg-slate-800 px-2 py-0.5 text-[11px] font-bold uppercase text-slate-600 dark:text-slate-300">
                          {FIELD_TYPE_LABELS[field.type as ClientFormFieldType] || 'Text'}
                        </span>
                      </td>
                      <td className="py-3.5 px-4 text-center">
                        {field.required ? (
                          <span className="rounded bg-rose-50 dark:bg-rose-500/10 px-2 py-0.5 text-[11px] font-bold text-rose-700 dark:text-rose-300 border border-rose-100">
                            Mandatory
                          </span>
                        ) : (
                          <span className="rounded bg-slate-100 dark:bg-slate-800 px-2 py-0.5 text-[11px] font-bold text-slate-500 dark:text-slate-400 border border-slate-200 dark:border-slate-700">
                            Optional
                          </span>
                        )}
                      </td>
                      <td className="py-3.5 px-4 max-w-[240px]">
                        <span className="block truncate text-slate-500 dark:text-slate-400">
                          {field.placeholder ||
                            (field.options ? field.options.replace(/,/g, ', ') : '') ||
                            '—'}
                        </span>
                      </td>
                      <td className="py-3.5 px-4 text-center">
                        <button
                          type="button"
                          disabled={Boolean(togglingFieldIds[field.id])}
                          onClick={() => handleToggleFieldEnabled(field)}
                          className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-hidden disabled:opacity-50 ${
                            field.enabled ? 'bg-indigo-600' : 'bg-slate-300'
                          }`}
                          title={field.enabled ? 'Click to hide' : 'Click to show'}
                        >
                          <span
                            className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white dark:bg-slate-900 shadow-xs ring-0 transition duration-200 ease-in-out ${
                              field.enabled ? 'translate-x-4' : 'translate-x-0'
                            }`}
                          />
                        </button>
                      </td>
                      <td className="py-3.5 px-4 text-right space-x-1">
                        <button
                          onClick={() => openEditField(field)}
                          className="rounded border border-slate-200 dark:border-slate-700 p-1 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700"
                          title="Edit Field"
                        >
                          <Edit2 className="h-3.5 w-3.5" />
                        </button>
                        <button
                          onClick={() => openDeleteTarget('field', field.id, field.label)}
                          className="rounded border border-rose-200 dark:border-rose-500/30 p-1 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-500/10"
                          title="Delete Field"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      ) : (
        /* ================= WEBSITE TYPES CHECKLIST ================= */
        <div className="space-y-4">
          <div className="flex justify-end">
            <button
              onClick={openAddChecklist}
              id="add-website-checklist-item-btn"
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white shadow-xs hover:bg-indigo-700 transition-colors"
            >
              <Plus className="h-4 w-4" />
              <span>Add Checklist Item</span>
            </button>
          </div>

          <div className="overflow-hidden rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xs">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs text-slate-600 dark:text-slate-300" id="website-checklist-table">
                <thead className="border-b border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  <tr>
                    <th className="py-3 px-4 text-center w-20">Order</th>
                    <th className="py-3 px-4">Website Type</th>
                    <th className="py-3 px-4 text-center">Visible</th>
                    <th className="py-3 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {checklist.length === 0 && (
                    <tr>
                      <td colSpan={4} className="py-8 text-center text-slate-400 dark:text-slate-500">
                        No checklist items yet. Click &quot;Add Checklist Item&quot; to create one.
                      </td>
                    </tr>
                  )}
                  {checklist.map((item, idx) => (
                    <tr
                      key={item.id}
                      className={`hover:bg-slate-50/70 transition-colors ${
                        !item.enabled ? 'opacity-50 bg-slate-50/40' : ''
                      }`}
                    >
                      <td className="py-3.5 px-4">
                        <div className="flex items-center justify-center gap-1">
                          <span className="flex h-6 w-6 items-center justify-center rounded-full bg-slate-100 dark:bg-slate-800 font-bold text-slate-800 dark:text-slate-100 text-[11px]">
                            {item.sort_order}
                          </span>
                          <div className="flex flex-col">
                            <button
                              disabled={idx === 0 || reorderingChecklist}
                              onClick={() => handleMoveChecklist(idx, 'up')}
                              className="p-0.5 text-slate-400 dark:text-slate-500 hover:text-slate-700 dark:hover:text-slate-200 disabled:opacity-20"
                              title="Move Up"
                            >
                              <ArrowUp className="h-3 w-3" />
                            </button>
                            <button
                              disabled={idx === checklist.length - 1 || reorderingChecklist}
                              onClick={() => handleMoveChecklist(idx, 'down')}
                              className="p-0.5 text-slate-400 dark:text-slate-500 hover:text-slate-700 dark:hover:text-slate-200 disabled:opacity-20"
                              title="Move Down"
                            >
                              <ArrowDown className="h-3 w-3" />
                            </button>
                          </div>
                        </div>
                      </td>
                      <td className="py-3.5 px-4 font-semibold text-slate-900 dark:text-white">{item.label}</td>
                      <td className="py-3.5 px-4 text-center">
                        <button
                          type="button"
                          disabled={Boolean(togglingChecklistIds[item.id])}
                          onClick={() => handleToggleChecklistEnabled(item)}
                          className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-hidden disabled:opacity-50 ${
                            item.enabled ? 'bg-indigo-600' : 'bg-slate-300'
                          }`}
                          title={item.enabled ? 'Click to hide' : 'Click to show'}
                        >
                          <span
                            className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white dark:bg-slate-900 shadow-xs ring-0 transition duration-200 ease-in-out ${
                              item.enabled ? 'translate-x-4' : 'translate-x-0'
                            }`}
                          />
                        </button>
                      </td>
                      <td className="py-3.5 px-4 text-right space-x-1">
                        <button
                          onClick={() => openEditChecklist(item)}
                          className="rounded border border-slate-200 dark:border-slate-700 p-1 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700"
                          title="Edit Item"
                        >
                          <Edit2 className="h-3.5 w-3.5" />
                        </button>
                        <button
                          onClick={() => openDeleteTarget('checklist', item.id, item.label)}
                          className="rounded border border-rose-200 dark:border-rose-500/30 p-1 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-500/10"
                          title="Delete Item"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ============ Field Modal ============ */}
      {showFieldModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4">
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-slate-900 p-6 shadow-xl animate-in zoom-in-95">
            <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800/60 pb-3">
              <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                {editingField ? 'Edit Form Field' : 'Add Form Field'}
              </h3>
              <button onClick={() => setShowFieldModal(false)} className="text-slate-400 dark:text-slate-500 hover:text-slate-600 dark:hover:text-slate-300">
                <X className="h-4 w-4" />
              </button>
            </div>

            {fieldFormError && (
              <div className="mt-3 rounded-lg border border-rose-200 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 p-2.5 text-xs text-rose-700 dark:text-rose-300">
                {fieldFormError}
              </div>
            )}

            <form onSubmit={handleSaveField} className="mt-4 space-y-3.5">
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">
                  Field Label <span className="text-rose-500 dark:text-rose-400">*</span>
                </label>
                <input
                  type="text"
                  value={fieldForm.label}
                  onChange={(e) => setFieldForm({ ...fieldForm, label: e.target.value })}
                  placeholder="e.g. Website Languages Needed"
                  className={inputClass}
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">Field Type</label>
                <select
                  value={fieldForm.type}
                  onChange={(e) =>
                    setFieldForm({ ...fieldForm, type: e.target.value as ClientFormFieldType })
                  }
                  className={inputClass}
                >
                  {FIELD_TYPES.map((t) => (
                    <option key={t} value={t}>
                      {FIELD_TYPE_LABELS[t]}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">Placeholder Text</label>
                <input
                  type="text"
                  value={fieldForm.placeholder}
                  onChange={(e) => setFieldForm({ ...fieldForm, placeholder: e.target.value })}
                  placeholder="Shown inside the field before typing"
                  className={inputClass}
                />
              </div>

              {fieldForm.type === 'select' && (
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">
                    Options (comma separated) <span className="text-rose-500 dark:text-rose-400">*</span>
                  </label>
                  <textarea
                    rows={3}
                    value={fieldForm.options}
                    onChange={(e) => setFieldForm({ ...fieldForm, options: e.target.value })}
                    placeholder="Option A, Option B, Option C"
                    className={`${inputClass} leading-relaxed`}
                  />
                </div>
              )}

              <div className="flex items-center justify-between gap-3 pt-1">
                <div>
                  <label className="block text-xs text-slate-700 dark:text-slate-200 font-medium" htmlFor="field-required-switch">
                    Mandatory field
                  </label>
                  <p className="text-[11px] text-slate-400 dark:text-slate-500">
                    {fieldForm.required
                      ? 'Clients must fill this field before submitting'
                      : 'Clients may leave this field empty (optional)'}
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={fieldForm.required}
                  id="field-required-switch"
                  onClick={() => setFieldForm({ ...fieldForm, required: !fieldForm.required })}
                  className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-hidden focus:ring-2 focus:ring-indigo-200 ${
                    fieldForm.required ? 'bg-indigo-600' : 'bg-slate-300'
                  }`}
                  title={fieldForm.required ? 'Mandatory — client must fill' : 'Optional — client may skip'}
                >
                  <span
                    className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white dark:bg-slate-900 shadow-xs ring-0 transition duration-200 ease-in-out ${
                      fieldForm.required ? 'translate-x-4' : 'translate-x-0'
                    }`}
                  />
                </button>
              </div>

              <div className="flex items-center gap-2 pt-1">
                <input
                  type="checkbox"
                  id="field-visible-checkbox"
                  checked={fieldForm.enabled}
                  onChange={(e) => setFieldForm({ ...fieldForm, enabled: e.target.checked })}
                  className="h-4 w-4 rounded border-slate-300 dark:border-slate-600 text-indigo-600 dark:text-indigo-400 focus:ring-indigo-500"
                />
                <label htmlFor="field-visible-checkbox" className="text-xs text-slate-700 dark:text-slate-200 font-medium">
                  Visible on the client form
                </label>
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  disabled={savingField}
                  onClick={() => setShowFieldModal(false)}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingField}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white shadow-xs hover:bg-indigo-700 disabled:opacity-60"
                >
                  {savingField
                    ? 'Saving...'
                    : editingField
                      ? 'Save Changes'
                      : 'Add Field'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ============ Checklist Modal ============ */}
      {showChecklistModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4">
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-slate-900 p-6 shadow-xl animate-in zoom-in-95">
            <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800/60 pb-3">
              <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                {editingChecklist ? 'Edit Checklist Item' : 'Add Checklist Item'}
              </h3>
              <button onClick={() => setShowChecklistModal(false)} className="text-slate-400 dark:text-slate-500 hover:text-slate-600 dark:hover:text-slate-300">
                <X className="h-4 w-4" />
              </button>
            </div>

            {checklistFormError && (
              <div className="mt-3 rounded-lg border border-rose-200 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 p-2.5 text-xs text-rose-700 dark:text-rose-300">
                {checklistFormError}
              </div>
            )}

            <form onSubmit={handleSaveChecklist} className="mt-4 space-y-3.5">
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">
                  Website Type Label <span className="text-rose-500 dark:text-rose-400">*</span>
                </label>
                <input
                  type="text"
                  value={checklistForm.label}
                  onChange={(e) => setChecklistForm({ ...checklistForm, label: e.target.value })}
                  placeholder="e.g. E-commerce / Online Store"
                  className={inputClass}
                />
              </div>

              <div className="flex items-center gap-2 pt-1">
                <input
                  type="checkbox"
                  id="checklist-visible-checkbox"
                  checked={checklistForm.enabled}
                  onChange={(e) => setChecklistForm({ ...checklistForm, enabled: e.target.checked })}
                  className="h-4 w-4 rounded border-slate-300 dark:border-slate-600 text-indigo-600 dark:text-indigo-400 focus:ring-indigo-500"
                />
                <label htmlFor="checklist-visible-checkbox" className="text-xs text-slate-700 dark:text-slate-200 font-medium">
                  Visible on the client form
                </label>
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  disabled={savingChecklist}
                  onClick={() => setShowChecklistModal(false)}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingChecklist}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white shadow-xs hover:bg-indigo-700 disabled:opacity-60"
                >
                  {savingChecklist
                    ? 'Saving...'
                    : editingChecklist
                      ? 'Save Changes'
                      : 'Add Item'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ============ Delete Confirmation ============ */}
      {deleteTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4">
          <div className="w-full max-w-sm rounded-2xl bg-white dark:bg-slate-900 p-6 shadow-xl animate-in zoom-in-95">
            <h3 className="text-sm font-bold text-slate-900 dark:text-white">
              Delete {deleteTarget.kind === 'field' ? 'Form Field' : 'Checklist Item'}
            </h3>
            <p className="mt-2 text-xs text-slate-600 dark:text-slate-300">
              Are you sure you want to delete &quot;
              <span className="font-semibold">{deleteTarget.label}</span>&quot;?
            </p>
            <p className="mt-1.5 text-[11px] font-semibold text-rose-600 dark:text-rose-400">
              This permanently removes it from the client form and cannot be undone.
            </p>
            {deleteError && (
              <div className="mt-3 rounded-lg border border-rose-200 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 p-2.5 text-xs text-rose-700 dark:text-rose-300">
                {deleteError}
              </div>
            )}
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setDeleteTarget(null);
                  setDeleteError(null);
                }}
                disabled={deleting}
                className="rounded-lg border border-slate-200 dark:border-slate-700 px-3.5 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleDelete}
                disabled={deleting}
                className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-4 py-1.5 text-xs font-semibold text-white shadow-xs hover:bg-rose-700 disabled:opacity-60"
              >
                {deleting && (
                  <span className="h-3 w-3 animate-spin rounded-full border-2 border-white border-t-transparent" />
                )}
                {deleting ? 'Deleting...' : 'Delete Permanently'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default ClientFormSettingsPage;