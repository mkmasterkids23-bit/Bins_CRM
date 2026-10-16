import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';

// --------------------------------------------------------------------------
// GLOBAL DATE RANGE (shared by every analytics surface)
// --------------------------------------------------------------------------

export type RangePresetId =
  | 'today'
  | 'yesterday'
  | 'last7'
  | 'last30'
  | 'thisMonth'
  | 'prevMonth'
  | 'thisQuarter'
  | 'thisYear'
  | 'custom';

export interface DateRange {
  preset: RangePresetId;
  from: string;
  to: string;
  label: string;
  /** Inclusive day count of the window. */
  days: number;
}

function iso(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate()
  ).padStart(2, '0')}`;
}

function shift(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00`);
  d.setDate(d.getDate() + days);
  return iso(d);
}

function span(from: string, to: string): number {
  return (
    Math.round(
      (new Date(`${to}T00:00:00`).getTime() - new Date(`${from}T00:00:00`).getTime()) / 86400000
    ) + 1
  );
}

export const RANGE_PRESETS: Array<{ id: RangePresetId; label: string }> = [
  { id: 'today', label: 'Today' },
  { id: 'yesterday', label: 'Yesterday' },
  { id: 'last7', label: 'Last 7 days' },
  { id: 'last30', label: 'Last 30 days' },
  { id: 'thisMonth', label: 'This month' },
  { id: 'prevMonth', label: 'Previous month' },
  { id: 'thisQuarter', label: 'This quarter' },
  { id: 'thisYear', label: 'This year' },
  { id: 'custom', label: 'Custom range' },
];

/** Resolves a preset (or explicit dates) into the inclusive day window sent to the API. */
export function resolveRange(preset: RangePresetId, from?: string, to?: string): DateRange {
  const today = iso(new Date());
  if (preset === 'custom') {
    const f = from && from <= today ? from : shift(today, -29);
    const t = to && to <= today && to >= f ? to : today;
    return { preset, from: f, to: t, label: `${f} to ${t}`, days: span(f, t) };
  }
  const now = new Date();
  switch (preset) {
    case 'today':
      return { preset, from: today, to: today, label: 'Today', days: 1 };
    case 'yesterday': {
      const y = shift(today, -1);
      return { preset, from: y, to: y, label: 'Yesterday', days: 1 };
    }
    case 'last7':
      return { preset, from: shift(today, -6), to: today, label: 'Last 7 days', days: 7 };
    case 'last30':
      return { preset, from: shift(today, -29), to: today, label: 'Last 30 days', days: 30 };
    case 'thisMonth': {
      const first = iso(new Date(now.getFullYear(), now.getMonth(), 1));
      return { preset, from: first, to: today, label: 'This month', days: span(first, today) };
    }
    case 'prevMonth': {
      const first = iso(new Date(now.getFullYear(), now.getMonth() - 1, 1));
      const last = iso(new Date(now.getFullYear(), now.getMonth(), 0));
      return { preset, from: first, to: last, label: 'Previous month', days: span(first, last) };
    }
    case 'thisQuarter': {
      const q = Math.floor(now.getMonth() / 3) * 3;
      const first = iso(new Date(now.getFullYear(), q, 1));
      return {
        preset,
        from: first,
        to: today,
        label: 'This quarter',
        days: span(first, today),
      };
    }
    case 'thisYear': {
      const first = iso(new Date(now.getFullYear(), 0, 1));
      return { preset, from: first, to: today, label: 'This year', days: span(first, today) };
    }
    default: {
      const first = shift(today, -29);
      return { preset: 'last30', from: first, to: today, label: 'Last 30 days', days: 30 };
    }
  }
}

interface RangeContextValue {
  range: DateRange;
  setPreset: (preset: RangePresetId) => void;
  setCustom: (from: string, to: string) => void;
  /** Query-string suffix appended to every analytics request. */
  query: string;
  /** The granularity the server will use for this span (mirrors the server rule). */
  granularity: 'day' | 'week' | 'month';
}

const RangeContext = createContext<RangeContextValue | null>(null);

function granularityFor(from: string, to: string): 'day' | 'week' | 'month' {
  const days = span(from, to);
  return days <= 45 ? 'day' : days <= 180 ? 'week' : 'month';
}

export const AnalyticsRangeProvider = ({ children }: { children: ReactNode }) => {
  const [preset, setPresetState] = useState<RangePresetId>(() => {
    const saved = localStorage.getItem('analytics_range_preset');
    return (RANGE_PRESETS.find((p) => p.id === saved)?.id as RangePresetId) || 'last30';
  });
  const [customFrom, setCustomFrom] = useState<string>(
    () => localStorage.getItem('analytics_range_from') || ''
  );
  const [customTo, setCustomTo] = useState<string>(
    () => localStorage.getItem('analytics_range_to') || ''
  );

  const range = useMemo(() => resolveRange(preset, customFrom, customTo), [
    preset,
    customFrom,
    customTo,
  ]);

  const setPreset = useCallback((next: RangePresetId) => {
    setPresetState(next);
    localStorage.setItem('analytics_range_preset', next);
  }, []);

  const setCustom = useCallback((from: string, to: string) => {
    setCustomFrom(from);
    setCustomTo(to);
    localStorage.setItem('analytics_range_from', from);
    localStorage.setItem('analytics_range_to', to);
  }, []);
  const value = useMemo<RangeContextValue>(
    () => ({
      range,
      setPreset,
      setCustom,
      query: `from=${range.from}&to=${range.to}`,
      granularity: granularityFor(range.from, range.to),
    }),
    [range, setPreset, setCustom]
  );

  return <RangeContext.Provider value={value}>{children}</RangeContext.Provider>;
};

export function useAnalyticsRange(): RangeContextValue {
  const ctx = useContext(RangeContext);
  if (!ctx) throw new Error('useAnalyticsRange must be used inside AnalyticsRangeProvider');
  return ctx;
}




/**
 * Fetches one analytics endpoint for the active date range.
 * Exposes loading / error / data plus a manual retry, and refetches whenever
 * the CRM broadcasts a change so analytics stay a live read model.
 */
export function useAnalyticsData<T>(
  path: string,
  authFetch: (url: string, options?: RequestInit) => Promise<Response>,
  extra?: string
): { data: T | null; loading: boolean; error: string | null; reload: () => void } {
  const { query } = useAnalyticsRange();
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);

  const url = `/api/analytics/${path}?${query}${extra ? `&${extra}` : ''}`;

  useEffect(() => {
    let alive = true;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    (async () => {
      try {
        const res = await authFetch(url, { signal: controller.signal });
        if (!res.ok) throw new Error(`Request failed (${res.status})`);
        const json = (await res.json()) as T;
        if (alive) setData(json);
      } catch (err) {
        if (!alive || (err as Error)?.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : 'Unable to load analytics.');
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
      controller.abort();
    };
  }, [url, authFetch, nonce]);

  // Single source of truth: any CRM mutation refreshes the read model.
  useEffect(() => {
    const onChange = () => setNonce((n) => n + 1);
    window.addEventListener('crm:data-changed', onChange);
    return () => window.removeEventListener('crm:data-changed', onChange);
  }, []);

  return { data, loading, error, reload: () => setNonce((n) => n + 1) };
}

