import React, { useMemo, useState, useEffect, useRef } from 'react';
import {
  Bell,
  LogOut,
  User as UserIcon,
  ExternalLink,
  CheckCheck,
  Shield,
  Briefcase,
  ChevronDown,
  UserCheck,
  RefreshCw,
  Search,
  FileText,
  ListChecks,
  Moon,
  Sun,
  Volume2,
  VolumeX,
  Monitor,
} from 'lucide-react';
import { useAuth, useTheme } from '../context/AuthContext';
import { useStaffDirectory } from '../hooks/useStaffDirectory';
import { notificationTitle, useNotificationFeedback } from '../hooks/useNotificationFeedback';
import { Notification } from '../types';
import { scopeMatches, subscribeDataChanged } from '../utils/liveSync';
import { GlobalSearchModal } from './GlobalSearchModal';

interface NavbarProps {
  currentView: string;
  onNavigate: (view: string, leadId?: number) => void;
}

export const Navbar: React.FC<NavbarProps> = ({ currentView, onNavigate }) => {
  const { user, logout, authFetch, switchUser } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const { staff } = useStaffDirectory();
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [bellError, setBellError] = useState<string | null>(null);
  const [showBellDropdown, setShowBellDropdown] = useState(false);
  const [showSwitchDropdown, setShowSwitchDropdown] = useState(false);
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [switchingId, setSwitchingId] = useState<number | null>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const switchRef = useRef<HTMLDivElement>(null);

  const {
    soundEnabled,
    desktopPermission,
    desktopEnabled,
    toggleSound,
    enableDesktop,
    disableDesktop,
  } = useNotificationFeedback(notifications);

  const switchableUsers = useMemo(
    () =>
      [...staff].sort((a, b) => {
        if (a.role !== b.role) return a.role === 'admin' ? -1 : 1;
        return a.name.localeCompare(b.name);
      }),
    [staff]
  );

  const fetchNotifications = async () => {
    try {
      const res = await authFetch('/api/notifications');
      if (res.ok) {
        const data = await res.json();
        setNotifications(data.notifications || []);
        setBellError(null);
        return;
      }
      // 503 means the server could not reach the notification store. The list
      // it holds may well be stale, but replacing it with an empty one would
      // tell the user their notifications had vanished — so keep what we have
      // and say plainly that this is a failed check, not an empty inbox.
      if (res.status === 503) {
        setBellError('Could not refresh notifications. Showing the last known list.');
        return;
      }
      setBellError(null);
    } catch (err) {
      console.error('Failed to load notifications:', err);
      setBellError('Could not refresh notifications. Showing the last known list.');
    }
  };

  useEffect(() => {
    if (!user) return;
    fetchNotifications();
    // Poll every 5s so newly arrived/assigned clients ring the bell almost
    // immediately, and refresh at once when the tab regains focus (a form
    // submission often happens while this tab sits in the background).
    const interval = setInterval(fetchNotifications, 5000);
    const onFocus = () => fetchNotifications();
    const onVisible = () => {
      if (document.visibilityState === 'visible') fetchNotifications();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);
    // Same-browser edits (reassign, bulk import, sheets sync) broadcast a
    // data-changed event — refetch the bell without waiting for the poll.
    const unsubscribe = subscribeDataChanged((scope) => {
      if (scopeMatches(scope, ['leads', 'staff', 'all'])) fetchNotifications();
    });
    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisible);
      unsubscribe();
    };
  }, [user]);

  // Close dropdowns on outside click
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (dropdownRef.current && !dropdownRef.current.contains(target)) {
        setShowBellDropdown(false);
      }
      if (switchRef.current && !switchRef.current.contains(target)) {
        setShowSwitchDropdown(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const unreadCount = notifications.filter((n) => !n.is_read).length;

  const handleMarkAllRead = async () => {
    try {
      await authFetch('/api/notifications/read-all', { method: 'PATCH' });
      setNotifications((prev) => prev.map((n) => ({ ...n, is_read: 1 })));
      // Refetch from the server so the unread count is guaranteed to match
      // the authoritative store (especially after a server restart or
      // pull reconciliation where local sqlite changes might be
      // reconciled against Supabase).
      await fetchNotifications();
    } catch (err) {
      console.error('Error marking notifications read:', err);
    }
  };

  const handleNotificationClick = async (notif: Notification) => {
    try {
      if (!notif.is_read) {
        await authFetch(`/api/notifications/${notif.id}/read`, { method: 'PATCH' });
        setNotifications((prev) =>
          prev.map((n) => (n.id === notif.id ? { ...n, is_read: 1 } : n))
        );
      }
    } catch (err) {
      console.error('Failed to mark notification read:', err);
    }
    setShowBellDropdown(false);

    // Take the user to the record the notification is actually about. A meeting
    // or a task has its own home, and a task or meeting with no client attached
    // would be a dead end if every click simply opened the lead.
    switch (notif.type) {
      case 'meeting':
        onNavigate('schedule');
        return;
      case 'task':
        if (notif.lead_id) onNavigate('lead-detail', notif.lead_id);
        else onNavigate('tasks');
        return;
      case 'complaint':
        if (notif.lead_id) onNavigate('lead-detail', notif.lead_id);
        else onNavigate('complaints');
        return;
      default:
        if (notif.lead_id) onNavigate('lead-detail', notif.lead_id);
        else onNavigate('leads');
    }
  };

  return (
    <header className="sticky top-0 z-30 flex h-16 w-full items-center justify-between border-b border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-4 sm:px-6 shadow-xs">
      <div className="flex items-center gap-3">
        <button
          onClick={() => onNavigate('dashboard')}
          className="flex items-center gap-2.5 text-left focus:outline-hidden"
          id="navbar-brand-button"
        >
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-indigo-600 text-white shadow-xs">
            <Briefcase className="h-5 w-5" />
          </div>
          <div>
            <div className="flex items-center gap-1.5">
              <span className="text-base font-bold tracking-tight text-slate-900 dark:text-white">
                Bins
              </span>
              <span className="rounded bg-indigo-50 dark:bg-indigo-500/10 px-1.5 py-0.5 text-xs font-semibold text-indigo-700 dark:text-indigo-300">
                CRM
              </span>
            </div>
          </div>
        </button>

        {/* Universal Global Search input button */}
        <button
          type="button"
          onClick={() => setIsSearchOpen(true)}
          className="hidden md:flex items-center gap-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 px-3 py-1.5 text-xs text-slate-400 dark:text-slate-500 hover:border-slate-300 dark:hover:border-slate-600 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors w-64 lg:w-72"
        >
          <Search className="h-3.5 w-3.5 text-slate-400 dark:text-slate-500" />
          <span className="flex-1 text-left">Search CRM records...</span>
          <kbd className="rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-1.5 py-0.5 text-[10px] font-semibold text-slate-500 dark:text-slate-400">
            ⌘K
          </kbd>
        </button>
      </div>

      <div className="flex items-center gap-2 sm:gap-3">
        {/* Client Details Intake Form Button */}
        <button
          type="button"
          onClick={() => onNavigate('public-form')}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white transition-colors shadow-2xs"
          title="Open Client Details Intake Form"
          id="nav-client-form-btn"
        >
          <FileText className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
          <span className="hidden sm:inline">Client Form</span>
        </button>

        {/* Admin Panel Button (admin only) */}
        {user?.role === 'admin' && (
          <button
            type="button"
            onClick={() => onNavigate('client-form-settings')}
            className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 dark:border-indigo-500/30 bg-indigo-50 dark:bg-indigo-500/10 px-2.5 py-1.5 text-xs font-semibold text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 dark:hover:bg-indigo-500/15 hover:text-indigo-800 transition-colors shadow-2xs"
            title="Admin Panel — manage client form fields & website checklist"
            id="nav-admin-panel-btn"
          >
            <ListChecks className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
            <span className="hidden sm:inline">Admin Panel</span>
          </button>
        )}

        {/* Mobile Search Button */}
        <button
          type="button"
          onClick={() => setIsSearchOpen(true)}
          className="md:hidden rounded-lg p-2 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700"
          title="Search CRM"
        >
          <Search className="h-5 w-5" />
        </button>

        {/* Notification Bell Dropdown */}
        <div className="relative" ref={dropdownRef}>
          <button
            onClick={() => setShowBellDropdown(!showBellDropdown)}
            className="relative rounded-lg p-2 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 hover:text-slate-900 dark:hover:text-white transition-colors"
            title="Notifications"
            id="nav-notifications-bell-btn"
          >
            <Bell className="h-5 w-5" />
            {unreadCount > 0 && (
              <span className="absolute top-1.5 right-1.5 flex h-4 w-4 items-center justify-center rounded-full bg-rose-600 text-[10px] font-bold text-white shadow-xs">
                {unreadCount > 9 ? '9+' : unreadCount}
              </span>
            )}
          </button>

          {showBellDropdown && (
            <div className="absolute right-0 mt-2 w-80 sm:w-96 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-2 shadow-xl z-50">
              <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800/60 px-3 py-2">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold text-slate-900 dark:text-white">Notifications</span>
                  {unreadCount > 0 && (
                    <span className="rounded-full bg-indigo-100 dark:bg-indigo-500/15 px-2 py-0.5 text-[11px] font-medium text-indigo-700 dark:text-indigo-300">
                      {unreadCount} unread
                    </span>
                  )}
                </div>
                {unreadCount > 0 && (
                  <button
                    onClick={handleMarkAllRead}
                    className="flex items-center gap-1 text-xs text-indigo-600 dark:text-indigo-400 hover:text-indigo-800"
                    id="notifications-mark-all-read"
                  >
                    <CheckCheck className="h-3.5 w-3.5" />
                    Mark read
                  </button>
                )}
              </div>

              {/* Alert preferences. Muting persists across sessions, and the
                  desktop permission is only ever requested from this click —
                  a prompt shown on page load gets dismissed without being read,
                  and cannot be asked for again once denied. */}
              <div className="flex items-center justify-between gap-2 border-b border-slate-100 dark:border-slate-800/60 px-3 py-1.5">
                <button
                  onClick={toggleSound}
                  className={`flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium transition-colors ${
                    soundEnabled === 'on'
                      ? 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                      : 'text-slate-400 dark:text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                  title={soundEnabled === 'on' ? 'Mute notification sound' : 'Unmute notification sound'}
                  id="notifications-sound-toggle"
                >
                  {soundEnabled === 'on' ? (
                    <Volume2 className="h-3.5 w-3.5" />
                  ) : (
                    <VolumeX className="h-3.5 w-3.5" />
                  )}
                  {soundEnabled === 'on' ? 'Sound on' : 'Muted'}
                </button>

                {desktopPermission !== 'unsupported' &&
                  (desktopEnabled ? (
                    <button
                      onClick={disableDesktop}
                      className="flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium text-slate-600 dark:text-slate-300 transition-colors hover:bg-slate-100 dark:hover:bg-slate-800"
                      title="Turn off desktop notifications"
                      id="notifications-desktop-toggle"
                    >
                      <Monitor className="h-3.5 w-3.5 text-emerald-500" />
                      Desktop on
                    </button>
                  ) : (
                    <button
                      onClick={async () => {
                        const granted = await enableDesktop();
                        if (!granted) {
                          // Say so instead of silently doing nothing — the
                          // in-app list keeps working either way.
                          setBellError(
                            'Desktop alerts are blocked. Allow notifications for this site to enable them.'
                          );
                        }
                      }}
                      className="flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium text-indigo-600 dark:text-indigo-400 transition-colors hover:bg-indigo-50 dark:hover:bg-indigo-500/10"
                      title="Ask permission to show desktop notifications"
                      id="notifications-desktop-enable"
                    >
                      <Monitor className="h-3.5 w-3.5" />
                      Enable desktop
                    </button>
                  ))}
              </div>

              {bellError && (
                <div className="border-b border-slate-100 dark:border-slate-800/60 bg-amber-50/70 dark:bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-700 dark:text-amber-300">
                  {bellError}
                </div>
              )}

              <div className="max-h-72 divide-y divide-slate-100 dark:divide-slate-800 overflow-y-auto py-1">
                {notifications.length === 0 ? (
                  <div className="py-6 text-center text-xs text-slate-500 dark:text-slate-400">
                    No notifications yet
                  </div>
                ) : (
                  notifications.slice(0, 8).map((notif) => (
                    <div
                      key={notif.id}
                      onClick={() => handleNotificationClick(notif)}
                      className={`cursor-pointer px-3 py-2.5 transition-colors hover:bg-slate-50 dark:hover:bg-slate-800 ${
                        !notif.is_read ? 'bg-indigo-50/40' : ''
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <p className={`text-xs ${!notif.is_read ? 'font-semibold text-slate-900' : 'text-slate-700'}`}>
                          {notif.message}
                        </p>
                        {!notif.is_read && (
                          <span className="mt-1 h-2 w-2 shrink-0 rounded-full bg-indigo-600" />
                        )}
                      </div>
                      <div className="mt-1 flex items-center gap-2">
                        {/* What kind of thing this is about, so a list of
                            twenty messages is scannable rather than a wall of
                            sentences. */}
                        <span
                          className={`shrink-0 rounded px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide ${typeBadgeClass(notif.type)}`}
                        >
                          {notificationTitle(notif)}
                        </span>
                        <p className="text-[11px] text-slate-400 dark:text-slate-500">
                          {new Date(notif.created_at).toLocaleString([], {
                            month: 'short',
                            day: 'numeric',
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </p>
                      </div>
                    </div>
                  ))
                )}
              </div>

              <div className="border-t border-slate-100 dark:border-slate-800/60 pt-1.5 text-center">
                <button
                  onClick={() => {
                    setShowBellDropdown(false);
                    onNavigate('notifications');
                  }}
                  className="w-full rounded-md py-1.5 text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-500/10"
                  id="view-all-notifications-link"
                >
                  View all notifications
                </button>
              </div>
            </div>
          )}
        </div>

        {/* User Badge & Profile with Quick Switcher */}
        <div className="flex items-center gap-2 border-l border-slate-200 dark:border-slate-700 pl-3 sm:pl-4">
          <div className="relative" ref={switchRef}>
            <button
              onClick={() => setShowSwitchDropdown(!showSwitchDropdown)}
              className="flex items-center gap-2 rounded-lg p-1.5 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors text-left"
              title="Click to switch active account"
              id="nav-switch-user-btn"
            >
              <div className="flex flex-col text-right">
                <span className="text-xs font-semibold text-slate-900 dark:text-white leading-tight flex items-center gap-1 justify-end">
                  {user?.name}
                  <ChevronDown className="h-3 w-3 text-slate-400 dark:text-slate-500" />
                </span>
                <div className="flex items-center justify-end gap-1">
                  {user?.role === 'admin' ? (
                    <span className="inline-flex items-center gap-0.5 rounded bg-amber-50 dark:bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300 uppercase tracking-wide">
                      <Shield className="h-2.5 w-2.5" />
                      Admin
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-0.5 rounded bg-blue-50 dark:bg-blue-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-blue-700 dark:text-blue-300 uppercase tracking-wide">
                      Employee
                    </span>
                  )}
                </div>
              </div>
            </button>

            {showSwitchDropdown && (
              <div className="absolute right-0 mt-2 max-h-[70vh] w-72 overflow-y-auto rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-2 shadow-xl z-50 animate-in fade-in duration-150">
                <div className="border-b border-slate-100 dark:border-slate-800/60 px-3 py-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                  Switch Active Account
                </div>
                <div className="divide-y divide-slate-50 py-1">
                  {switchableUsers.length === 0 && (
                    <p className="px-3 py-3 text-[11px] text-slate-400 dark:text-slate-500">
                      No other staff accounts available.
                    </p>
                  )}
                  {switchableUsers.map((staff) => (
                    <button
                      key={staff.id}
                      disabled={switchingId !== null}
                      onClick={async () => {
                        if (user?.id === staff.id) {
                          setShowSwitchDropdown(false);
                          return;
                        }
                        setSwitchingId(staff.id);
                        const result = await switchUser(staff.id);
                        setSwitchingId(null);
                        if (result.success) {
                          setShowSwitchDropdown(false);
                          onNavigate('dashboard');
                        } else {
                          console.error('Account switch failed:', result.error);
                        }
                      }}
                      className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors disabled:opacity-60 ${
                        user?.id === staff.id
                          ? 'bg-indigo-50 font-bold text-indigo-700'
                          : 'text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      <div className="min-w-0">
                        <p className="truncate">{staff.name}</p>
                        <p className="text-[10px] text-slate-400 dark:text-slate-500 font-mono truncate">{staff.email}</p>
                      </div>
                      <span
                        className={`shrink-0 rounded px-1.5 py-0.5 text-[9px] font-medium ${
                          staff.role === 'admin'
                            ? 'bg-amber-100 text-amber-800'
                            : 'bg-blue-100 text-blue-800'
                        }`}
                      >
                        {switchingId === staff.id ? 'Switching...' : staff.role === 'admin' ? 'Admin' : 'Employee'}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          <button
            onClick={toggleTheme}
            className="flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-2 text-slate-600 dark:text-slate-300 transition-colors hover:border-slate-300 dark:hover:border-slate-600 hover:bg-slate-100 dark:hover:bg-slate-700 hover:text-slate-900 dark:hover:text-white dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:border-slate-600 dark:hover:bg-slate-700"
            title={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
            id="nav-theme-toggle"
          >
            {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
          </button>

          <button
            onClick={logout}
            className="flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 p-2 text-slate-600 dark:text-slate-300 hover:border-slate-300 dark:hover:border-slate-600 hover:bg-slate-100 dark:hover:bg-slate-700 hover:text-slate-900 dark:hover:text-white transition-colors dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:border-slate-600 dark:hover:bg-slate-700"
            title="Log out"
            id="nav-logout-button"
          >
            <LogOut className="h-4 w-4" />
          </button>
        </div>
      </div>

      <GlobalSearchModal
        isOpen={isSearchOpen}
        onClose={() => setIsSearchOpen(false)}
        onNavigate={onNavigate}
      />
    </header>
  );
};

/** Colour for the small "what is this about" chip on each notification. */
function typeBadgeClass(type: Notification['type']): string {
  switch (type) {
    case 'task':
      return 'bg-blue-50 text-blue-700 dark:bg-blue-500/10 dark:text-blue-300';
    case 'meeting':
      return 'bg-violet-50 text-violet-700 dark:bg-violet-500/10 dark:text-violet-300';
    case 'complaint':
      return 'bg-rose-50 text-rose-700 dark:bg-rose-500/10 dark:text-rose-300';
    case 'assignment':
      return 'bg-amber-50 text-amber-700 dark:bg-amber-500/10 dark:text-amber-300';
    case 'client':
      return 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300';
    case 'lead':
    default:
      return 'bg-indigo-50 text-indigo-700 dark:bg-indigo-500/10 dark:text-indigo-300';
  }
}
