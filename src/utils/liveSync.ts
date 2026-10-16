// Single source of truth for cross-view live sync.
// Any mutation (lead save, form config change, staff change, delete/restore)
// broadcasts a `crm:data-changed` CustomEvent on window + a StorageEvent via
// localStorage so other open tabs refresh too. Refresh-safe: no local draft is
// ever treated as authoritative — server data always wins on load.

export type CrmDataChangedDetail = {
  scope: 'leads' | 'tasks' | 'client-form-config' | 'staff' | 'all';
  originTabId?: string;
};

export const CRM_DATA_CHANGED_EVENT = 'crm:data-changed';
const STORAGE_KEY = 'bins_crm_data_changed';
const TAB_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

export function getTabId(): string {
  return TAB_ID;
}

function detailOf(scope: CrmDataChangedDetail['scope']): CrmDataChangedDetail {
  return { scope, originTabId: TAB_ID };
}

/** Broadcast that server data changed — every mounted list/form refetches. */
export function broadcastDataChanged(scope: CrmDataChangedDetail['scope'] = 'all'): void {
  try {
    window.dispatchEvent(new CustomEvent<CrmDataChangedDetail>(CRM_DATA_CHANGED_EVENT, { detail: detailOf(scope) }));
  } catch {
    // Non-browser or dispatch failure must never break a save flow.
  }
  try {
    // StorageEvent fires in *other* tabs only — exactly the cross-tab channel we need.
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...detailOf(scope), at: Date.now() }));
  } catch {
    // Private mode / blocked storage: same-tab event above already covered us.
  }
}

/**
 * Subscribe to data-changed broadcasts (same-tab events + other-tab storage).
 * Returns an unsubscribe function. By default the subscriber's OWN broadcasts
 * are echoed back to it (so the tab that saved also refetches from the server
 * instead of trusting local optimistic state). Pass `ignoreOwn: true` only
 * for high-frequency editors that already applied the change locally.
 */
export function subscribeDataChanged(
  handler: (scope: CrmDataChangedDetail['scope']) => void,
  options: { ignoreOwn?: boolean } = {},
): () => void {
  const { ignoreOwn = false } = options;
  const onCustom = (e: Event) => {
    const detail = (e as CustomEvent<CrmDataChangedDetail>).detail;
    if (ignoreOwn && detail?.originTabId && detail.originTabId === TAB_ID) return;
    handler(detail?.scope || 'all');
  };
  const onStorage = (e: StorageEvent) => {
    if (e.key !== STORAGE_KEY || !e.newValue) return;
    try {
      const parsed = JSON.parse(e.newValue) as CrmDataChangedDetail;
      if (parsed?.originTabId === TAB_ID) return;
      handler(parsed?.scope || 'all');
    } catch {
      handler('all');
    }
  };
  window.addEventListener(CRM_DATA_CHANGED_EVENT, onCustom);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(CRM_DATA_CHANGED_EVENT, onCustom);
    window.removeEventListener('storage', onStorage);
  };
}

/**
 * Does a scope update affect this subscriber?
 * 'all' matches everything; otherwise exact scope match.
 */
export function scopeMatches(
  updated: CrmDataChangedDetail['scope'],
  interested: CrmDataChangedDetail['scope'] | Array<CrmDataChangedDetail['scope']>,
): boolean {
  if (updated === 'all') return true;
  return Array.isArray(interested) ? interested.includes(updated) : interested === updated;
}

/** Fetch wrapper that never serves a cached response (refresh/cache-safe). */
export async function noCacheFetch(url: string, options: RequestInit = {}): Promise<Response> {
  const headers = new Headers(options.headers || {});
  headers.set('Cache-Control', 'no-store');
  headers.set('Pragma', 'no-cache');
  const sep = url.includes('?') ? '&' : '?';
  const busted = `${url}${sep}_t=${Date.now()}`;
  return fetch(busted, { ...options, headers, cache: 'no-store' });
}
