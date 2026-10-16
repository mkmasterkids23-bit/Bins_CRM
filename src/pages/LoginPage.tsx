import React, { useEffect, useRef, useState } from 'react';
import { Lock, Mail, ArrowRight, AlertCircle, Users, KeyRound } from 'lucide-react';
import { useAuth } from '../context/AuthContext';

/** One row of the sign-in directory the server exposes for quick sign-in. */
interface StaffAccount {
  name: string;
  email: string;
  role: string;
}

interface LoginPageProps {
  onSuccess: (role: 'admin' | 'employee' | 'client') => void;
  onGoToIntake: () => void;
}

export const LoginPage: React.FC<LoginPageProps> = ({ onSuccess, onGoToIntake }) => {
  const { login, quickLogin } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  // Quick sign-in accounts. Fetched from the live directory, so someone added
  // from the admin panel is selectable on their very first login — the
  // hardcoded list this replaces could never keep up. A 404 just means the
  // feature is not configured here, and the form below stands on its own.
  const [staff, setStaff] = useState<StaffAccount[]>([]);
  const [selected, setSelected] = useState<StaffAccount | null>(null);
  const [pin, setPin] = useState('');
  const [quickLoading, setQuickLoading] = useState(false);
  const pinRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch('/api/auth/staff-directory');
        if (!res.ok) return;
        const data = await res.json();
        if (!cancelled && Array.isArray(data?.staff)) setStaff(data.staff);
      } catch {
        // Unreachable or an older deployment without the route; the manual
        // form is unaffected either way.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleQuickLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected) return;
    setError(null);
    setQuickLoading(true);
    try {
      const result = await quickLogin(selected.email, pin);
      if (!result.success) {
        setError(result.error || 'Unable to sign in');
        return;
      }
      setPin('');
      const stored = localStorage.getItem('crm_user');
      const user = stored ? JSON.parse(stored) : null;
      onSuccess(user?.role || 'employee');
    } finally {
      setQuickLoading(false);
    }
  };

  const performLogin = async (targetEmail: string, targetPass: string) => {
    setError(null);
    if (!targetEmail || !targetPass) {
      setError('Please enter both company email and password');
      return;
    }

    setLoading(true);

    try {
      const result = await login(targetEmail, targetPass);
      if (result.success) {
        const stored = localStorage.getItem('crm_user');
        const user = stored ? JSON.parse(stored) : null;
        onSuccess(user?.role || 'employee');
      } else {
        setError(result.error || 'Invalid email or password');
      }
    } catch (err) {
      setError('An error occurred during login. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await performLogin(email, password);
  };

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-800/50 flex flex-col justify-between">
      {/* Header */}
      <header className="border-b border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900">
        <div className="mx-auto flex h-16 max-w-5xl items-center justify-between px-4 sm:px-6">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-indigo-600 text-white font-bold text-sm shadow-xs">
              LT
            </div>
            <div>
              <span className="text-base font-bold tracking-tight text-slate-900 dark:text-white">
                Bins CRM
              </span>
              <span className="ml-1.5 rounded bg-indigo-50 dark:bg-indigo-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700 dark:text-indigo-300">
                v2.0
              </span>
            </div>
          </div>

          <button
            onClick={onGoToIntake}
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-indigo-600 dark:text-indigo-400 hover:text-indigo-800 transition-colors"
            id="login-view-intake-link"
          >
            <span>← View Public Lead Intake Form</span>
          </button>
        </div>
      </header>

      {/* Main Login Box */}
      <div className="mx-auto my-8 w-full max-w-xl px-4 sm:px-6">
        <div className="rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-6 sm:p-8 shadow-xs">
          <div className="mb-6 text-center">
            <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">Sign in to CRM</h1>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Sign in with the email and password provided by your CRM administrator.
            </p>
          </div>

          {error && (
            <div
              id="login-error-message"
              className="mb-4 flex items-center gap-2 rounded-lg border border-rose-200 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 p-3 text-xs text-rose-700 dark:text-rose-300 animate-in fade-in duration-200"
            >
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {/* Quick sign-in: live directory, PIN held by the server only */}
          {staff.length > 0 && (
            <div className="mb-5" id="login-account-picker">
              <div className="mb-2 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                <Users className="h-3.5 w-3.5" />
                <span>Sign in as</span>
              </div>

              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                {staff.map((acc) => {
                  const isSelected = selected?.email === acc.email;
                  return (
                    <button
                      type="button"
                      key={acc.email}
                      id={`login-account-${acc.email}`}
                      onClick={() => {
                        setSelected(acc);
                        setError(null);
                        window.setTimeout(() => pinRef.current?.focus(), 0);
                      }}
                      className={`flex items-center gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors ${
                        isSelected
                          ? 'border-indigo-600 bg-indigo-50 dark:border-indigo-400 dark:bg-indigo-500/10'
                          : 'border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:hover:border-slate-600 dark:hover:bg-slate-800/60'
                      }`}
                    >
                      <span
                        className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[10px] font-bold ${
                          acc.role === 'admin'
                            ? 'bg-indigo-100 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-300'
                            : 'bg-slate-100 text-slate-600 dark:bg-slate-700/60 dark:text-slate-300'
                        }`}
                        aria-hidden="true"
                      >
                        {acc.name.trim().slice(0, 1).toUpperCase()}
                      </span>
                      <span className="min-w-0">
                        <span className="block truncate text-xs font-semibold text-slate-800 dark:text-slate-100">
                          {acc.name}
                          {acc.role === 'admin' && (
                            <span className="ml-1.5 rounded bg-indigo-50 dark:bg-indigo-500/15 px-1 py-px text-[9px] font-bold uppercase tracking-wide text-indigo-600 dark:text-indigo-300">
                              admin
                            </span>
                          )}
                        </span>
                        <span className="block truncate text-[10px] text-slate-500 dark:text-slate-400">
                          {acc.email}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>

              {selected && (
                <form onSubmit={handleQuickLogin} className="mt-3 space-y-3" id="login-quick-form">
                  <div className="flex items-start gap-2 text-xs text-slate-600 dark:text-slate-300">
                    <KeyRound className="mt-px h-3.5 w-3.5 shrink-0 text-slate-400" />
                    <span>
                      Signing in as <strong>{selected.name}</strong>. Enter the shared sign-in PIN.
                    </span>
                  </div>
                  <input
                    ref={pinRef}
                    type="password"
                    id="login-pin-input"
                    value={pin}
                    onChange={(e) => setPin(e.target.value)}
                    placeholder="Sign-in PIN"
                    autoComplete="off"
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 py-2 px-3 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-indigo-600 focus:outline-hidden focus:ring-2 focus:ring-indigo-100"
                  />
                  <button
                    type="submit"
                    disabled={quickLoading || !pin}
                    id="login-quick-submit-btn"
                    className="flex w-full items-center justify-center gap-2 rounded-lg bg-indigo-600 py-2.5 px-4 text-sm font-semibold text-white shadow-xs hover:bg-indigo-700 focus:outline-hidden focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2 disabled:opacity-50 transition-colors"
                  >
                    {quickLoading ? (
                      <div className="h-4 w-4 animate-spin rounded-full border-2 border-white border-t-transparent" />
                    ) : (
                      <>
                        <span>Sign In</span>
                        <ArrowRight className="h-4 w-4" />
                      </>
                    )}
                  </button>
                </form>
              )}
            </div>
          )}

          {/* Manual Login Form */}
          <form onSubmit={handleSubmit} className="space-y-4" id="login-form">
            {/* Only a divider when there is actually something above it to
                divide from; on its own it reads as a leftover. */}
            {staff.length > 0 && (
            <div className="relative flex items-center justify-center">
              <div className="absolute inset-0 flex items-center">
                <div className="w-full border-t border-slate-200 dark:border-slate-700" />
              </div>
              <span className="relative bg-white dark:bg-slate-900 px-3 text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                Or Sign In Manually
              </span>
            </div>
            )}

            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">
                Company Email or Username
              </label>
              <div className="relative">
                <div className="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3 text-slate-400 dark:text-slate-500">
                  <Mail className="h-4 w-4" />
                </div>
                <input
                  type="text"
                  id="login-email-input"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="name@company.com"
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 py-2 pl-9 pr-3 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-indigo-600 focus:outline-hidden focus:ring-2 focus:ring-indigo-100"
                />
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200">
                  Password
                </label>
              </div>
              <div className="relative">
                <div className="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3 text-slate-400 dark:text-slate-500">
                  <Lock className="h-4 w-4" />
                </div>
                <input
                  type="password"
                  id="login-password-input"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 py-2 pl-9 pr-3 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-indigo-600 focus:outline-hidden focus:ring-2 focus:ring-indigo-100"
                />
              </div>
            </div>

            <button
              type="submit"
              disabled={loading}
              id="login-submit-btn"
              className="flex w-full items-center justify-center gap-2 rounded-lg bg-indigo-600 py-2.5 px-4 text-sm font-semibold text-white shadow-xs hover:bg-indigo-700 focus:outline-hidden focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2 disabled:opacity-50 transition-colors"
            >
              {loading ? (
                <div className="h-4 w-4 animate-spin rounded-full border-2 border-white border-t-transparent" />
              ) : (
                <>
                  <span>Sign In</span>
                  <ArrowRight className="h-4 w-4" />
                </>
              )}
            </button>
          </form>
        </div>
      </div>

      <footer className="border-t border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 py-4 text-center text-xs text-slate-400 dark:text-slate-500">
        Bins Internal Sales Pipeline System &copy; 2026 &bull; Production Workspace
      </footer>
    </div>
  );
};
