import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { User } from '../types';
import {
  CRM_DATA_CHANGED_EVENT,
  CrmDataChangedDetail,
  scopeMatches,
} from '../utils/liveSync';

/**
 * Single source of truth for every employee-selection dropdown in the app.
 *
 * Each dropdown reads the live staff directory (`GET /api/users`) instead of a
 * cached copy, so an admin-created hire appears immediately and a deleted
 * employee drops out everywhere at once. Components subscribe to the `staff`
 * broadcast (fired after any create / edit / delete / role change) and refetch
 * from the database — the DB is the authority, never local state.
 */
export function useStaffDirectory(options: { adminsOnly?: boolean } = {}) {
  const { authFetch, user } = useAuth();
  const [staff, setStaff] = useState<User[]>([]);
  const [loading, setLoading] = useState(true);

  const fetchStaff = useCallback(async () => {
    if (!user) {
      setStaff([]);
      setLoading(false);
      return;
    }
    try {
      const res = await authFetch('/api/users');
      if (!res.ok) {
        throw new Error(`Staff directory request failed (${res.status})`);
      }
      const data = await res.json();
      if (!Array.isArray(data.users)) {
        throw new Error('Staff directory response is invalid');
      }
      setStaff(data.users);
    } catch (err) {
      console.error('Failed to load staff directory:', err);
      setStaff([]);
    } finally {
      setLoading(false);
    }
  }, [authFetch, user]);

  useEffect(() => {
    fetchStaff();
  }, [fetchStaff]);

  // Refetch whenever staff changes anywhere (same tab) or in another tab via
  // the storage event — no dropdown can go stale after a create/delete.
  useEffect(() => {
    const onCustom = (e: Event) => {
      const detail = (e as CustomEvent<CrmDataChangedDetail>).detail;
      if (scopeMatches(detail?.scope || 'all', ['staff', 'all'])) fetchStaff();
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key !== 'bins_crm_data_changed' || !e.newValue) return;
      try {
        const parsed = JSON.parse(e.newValue) as CrmDataChangedDetail;
        if (scopeMatches(parsed?.scope || 'all', ['staff', 'all'])) fetchStaff();
      } catch {
        fetchStaff();
      }
    };
    window.addEventListener(CRM_DATA_CHANGED_EVENT, onCustom);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(CRM_DATA_CHANGED_EVENT, onCustom);
      window.removeEventListener('storage', onStorage);
    };
  }, [fetchStaff]);

  const adminsOnly = options.adminsOnly === true;
  const visible = adminsOnly ? staff.filter((u) => u.role === 'admin') : staff;
  return { staff: visible, allStaff: staff, loading, refetch: fetchStaff };
}
