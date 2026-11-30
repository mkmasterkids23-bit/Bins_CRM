import React, { useState, useEffect } from 'react';
import {
  CheckCircle2,
  Send,
  ArrowRight,
  Sparkles,
  Copy,
  Check,
  Lock,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';

interface PublicIntakeFormProps {
  onGoToLogin: () => void;
  onGoToPortal?: () => void;
  isLoggedIn?: boolean;
}

export const PublicIntakeForm: React.FC<PublicIntakeFormProps> = ({
  onGoToLogin,
  onGoToPortal,
  isLoggedIn,
}) => {
  const [formData, setFormData] = useState({ message: '' });

  const [errors, setErrors] = useState<Record<string, string>>({});
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isSubmitted, setIsSubmitted] = useState(false);
  const [submittedLeadInfo, setSubmittedLeadInfo] = useState<any>(null);
  const [copiedLink, setCopiedLink] = useState(false);
  const [websiteItems, setWebsiteItems] = useState<Array<{ id: string; label: string }>>([]);
  const [customFields, setCustomFields] = useState<
    Array<{ id: string; label: string; type: string; required: boolean; placeholder: string; options: string }>
  >([]);
  // Selected website types are stored as checklist IDs (not labels) so the
  // server can route the lead to the employees the admin assigned to those
  // types, even if a label is renamed later.
  const [selectedTypes, setSelectedTypes] = useState<string[]>([]);
  const [customValues, setCustomValues] = useState<Record<string, string>>({});
  // Duplicate-email warning. Deliberately kept OUT of `errors` so it never
  // blocks submit — the client can still fill and send the form.
  const [emailDupWarning, setEmailDupWarning] = useState<string | null>(null);
  const [checkingEmail, setCheckingEmail] = useState(false);
  // The { login } hook backs both the header "Go to CRM" panel and the
  // post-submission "Enter CRM" gate. Both authenticate real staff accounts
  // (admin/employee) against the API — there is no shared client-portal login.
  const { login } = useAuth();
  // Email + password login opened by the header "Go to CRM" action and by the
  // "Enter CRM" button on the post-submission confirmation card. The
  // workspace must never open from either without credentials.
  const [showCrmLogin, setShowCrmLogin] = useState(false);
  const [crmLoginEmail, setCrmLoginEmail] = useState('');
  const [crmLoginPassword, setCrmLoginPassword] = useState('');
  const [crmLoginError, setCrmLoginError] = useState<string | null>(null);
  const [crmLoginSubmitting, setCrmLoginSubmitting] = useState(false);

  // The email input is an admin-managed field, so we resolve it dynamically
  // by label/type — same rule the submit handler uses to map lead columns.
  const emailField = customFields.find(
    (f) => f.type === 'email' || /email/.test(f.label.toLowerCase())
  );

  const checkEmailDuplicate = async (value: string): Promise<boolean> => {
    const email = (value || '').trim();
    if (!email || !email.includes('@')) {
      setEmailDupWarning(null);
      return false;
    }
    try {
      setCheckingEmail(true);
      const res = await fetch(
        `/api/leads/check-email?email=${encodeURIComponent(email)}`,
        { cache: 'no-store' }
      );
      if (!res.ok) return false;
      const data = await res.json();
      if (data.exists) {
        setEmailDupWarning('Email already registered');
        return true;
      }
      setEmailDupWarning(null);
      return false;
    } catch {
      // Lookup failure must never block the form.
      setEmailDupWarning(null);
      return false;
    } finally {
      setCheckingEmail(false);
    }
  };

  useEffect(() => {
    // Re-fetch the live config on mount, on window focus, and every 30s so
    // admin edits to fields/checklist appear here without a manual refresh.
    const refreshConfig = async () => {
      try {
        const res = await fetch('/api/client-form/config', { cache: 'no-store' });
        if (!res.ok) return;
        const data = await res.json();
        if (Array.isArray(data.checklist)) setWebsiteItems(data.checklist);
        if (Array.isArray(data.fields)) {
          setCustomFields(data.fields.filter((f: any) => f.enabled !== false));
        }
      } catch {
        // Config fetch failed — form still works without the dynamic sections
      }
    };

    refreshConfig();
    const handleFocus = () => refreshConfig();
    const interval = setInterval(refreshConfig, 30000);
    window.addEventListener('focus', handleFocus);
    return () => {
      window.removeEventListener('focus', handleFocus);
      clearInterval(interval);
    };
  }, []);

  const parseOptions = (opts: string): string[] => {
    if (!opts) return [];
    try {
      const parsed = JSON.parse(opts);
      if (Array.isArray(parsed)) return parsed.map(String);
      return [];
    } catch {
      return opts
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }
  };

  // Strip a trailing " N" (space + number) from field labels, e.g. "Name 0" → "Name".
  // Only used for display — the raw label is still used for field matching/submission.
  const cleanLabel = (label: string) => label.replace(/\s+\d+$/, '').trim();

  // Sanitize free-text input based on field semantics:
  //  - Name fields → letters and spaces only
  //  - Phone/tel fields → digits only
  //  - Number fields → digits only
  const sanitizeInput = (field: { type: string; label: string }, value: string): string => {
    const isNameField =
      /name/.test(field.label.toLowerCase()) &&
      !/(company|organization|business)/.test(field.label.toLowerCase());
    if (isNameField) return value.replace(/[^a-zA-Z\s]/g, '');
    if (field.type === 'tel' || /phone|contact number|mobile/.test(field.label.toLowerCase())) {
      return value.replace(/\D/g, '');
    }
    if (field.type === 'number') return value.replace(/\D/g, '');
    return value;
  };

  const validate = () => {
    const errs: Record<string, string> = {};
    customFields.forEach((field) => {
      if (field.required && !(customValues[field.id] || '').trim()) {
        errs[field.id] = `${field.label} is required`;
      }
    });
    setErrors(errs);
    return Object.keys(errs).length === 0;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!validate()) return;

    setIsSubmitting(true);
    try {
      // Derive the core lead record from admin-managed fields by matching
      // label keywords. Missing values fall back to generic placeholders so
      // the form only ever shows what the admin configured.
      const labelOf = (keywords: string[]) =>
        customFields.find((f) => keywords.some((k) => f.label.toLowerCase().includes(k)));
      const valueOf = (field?: { id: string }) =>
        field ? (customValues[field.id] || '').trim() : '';

      const nameField = customFields.find(
        (f) => /name/.test(f.label.toLowerCase()) && !/(company|organization|business)/.test(f.label.toLowerCase())
      );
      const emailField = labelOf(['email']);

      // Check for a duplicate email FIRST so the red warning is shown, but it
      // is deliberately non-blocking — we never return early here, the form
      // still submits even if this address is already registered.
      await checkEmailDuplicate(valueOf(emailField));
      const phoneField = labelOf(['phone', 'contact number', 'mobile']);
      const companyField = labelOf(['company', 'organization']);
      const regionField = labelOf(['region', 'territory', 'location']);

      const leadName = valueOf(nameField) || 'Website Inquiry';
      const leadEmail = valueOf(emailField) || 'inquiry@website-form.com';
      const leadPhone = valueOf(phoneField) || 'N/A';
      const leadCompany = valueOf(companyField) || null;
      const leadRegion = valueOf(regionField) || 'Other';

      // Assemble the message from notes + website types + admin fields that
      // aren't already captured as core lead columns (avoids duplication).
      const mappedIds = new Set(
        [nameField, emailField, phoneField, companyField, regionField]
          .filter((f): f is { id: string } => Boolean(f))
          .map((f) => f.id)
      );
      const selectedTypeLabels = selectedTypes
        .map((id) => websiteItems.find((item) => String(item.id) === id)?.label)
        .filter((label): label is string => Boolean(label));
      const websiteTypesLine =
        selectedTypeLabels.length > 0 ? `Website Types Needed: ${selectedTypeLabels.join(', ')}` : '';
      const customFieldLines = customFields
        .filter((field) => !mappedIds.has(field.id))
        .map((field) => {
          const val = (customValues[field.id] || '').trim();
          return val ? `${field.label}: ${val}` : '';
        })
        .filter(Boolean);
      const richMessage = [
        formData.message ? formData.message.trim() : 'Prospective client inquiry.',
        websiteTypesLine,
        ...customFieldLines,
      ]
        .filter(Boolean)
        .join(' | ');

      const customValuesPayload: Record<string, string> = {};
      customFields.forEach((field) => {
        customValuesPayload[field.id] = (customValues[field.id] || '').trim();
      });

      const payload = {
        name: leadName,
        email: leadEmail,
        phone: leadPhone,
        company: leadCompany,
        region: leadRegion,
        priority: 'Medium',
        estimated_value: 25000,
        message: richMessage,
        custom_values: customValuesPayload,
        // Drives website-type routing: which employee(s) build what the
        // client asked for.
        website_type_ids: selectedTypes
          .map((id) => Number(id))
          .filter((n) => Number.isInteger(n) && n > 0),
      };

      const res = await fetch('/api/leads', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const data = await res.json();
      if (res.ok) {
        setSubmittedLeadInfo(data.lead);
        setIsSubmitted(true);
        window.scrollTo({ top: 0, behavior: 'smooth' });
      } else {
        setErrors({ form: data.error || 'Failed to submit form. Please check your information and try again.' });
      }
    } catch (err) {
      setErrors({ form: 'Network connection issue. Please try again.' });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleFillDemo = () => {
    const timestamp = Math.floor(100 + Math.random() * 900);
    const samples: Record<string, string> = {
      name: 'Dr. Evelyn Vance',
      email: `evelyn.vance@vanguardbio${timestamp}.com`,
      phone: '(415) 892-3401',
      company: 'Vanguard Biometrics Global',
      region: 'West',
    };
    const matches = (label: string, keywords: string[]) =>
      keywords.some((k) => label.toLowerCase().includes(k));
    const updated = { ...customValues };
    customFields.forEach((field) => {
      if (matches(field.label, ['name']) && !matches(field.label, ['company', 'organization'])) {
        updated[field.id] = samples.name;
      } else if (matches(field.label, ['email'])) {
        updated[field.id] = samples.email;
      } else if (matches(field.label, ['phone', 'mobile'])) {
        updated[field.id] = samples.phone;
      } else if (matches(field.label, ['company', 'organization'])) {
        updated[field.id] = samples.company;
      } else if (matches(field.label, ['region', 'territory', 'location'])) {
        updated[field.id] = samples.region;
      }
    });
    setCustomValues(updated);
    setFormData({ message: 'We are consolidating our enterprise operations across 3 regional hubs. Evaluating automated pipeline assignment, CRM data synchronization, and support handoff workflows for Q4 rollout.' });
    setErrors({});
  };

  const handleCopyLink = () => {
    const publicUrl = `${window.location.origin}?view=public-form`;
    navigator.clipboard.writeText(publicUrl);
    setCopiedLink(true);
    setTimeout(() => setCopiedLink(false), 2500);
  };

  const handleReset = () => {
    setFormData({ message: '' });
    setErrors({});
    setIsSubmitted(false);
    setSelectedTypes([]);
    setCustomValues({});
    setEmailDupWarning(null);
    setCheckingEmail(false);
    setShowCrmLogin(false);
  };

  // Header + post-submission login: validates email + password via the same
  // endpoint the CRM login page uses, then opens the workspace only on success.
  const handleCrmLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!crmLoginEmail.trim() || !crmLoginPassword) {
      setCrmLoginError('Enter your email and password to continue.');
      return;
    }
    try {
      setCrmLoginSubmitting(true);
      setCrmLoginError(null);
      const result = await login(crmLoginEmail.trim(), crmLoginPassword);
      if (result.success) {
        setCrmLoginEmail('');
        setCrmLoginPassword('');
        setShowCrmLogin(false);
        onGoToPortal?.();
      } else {
        setCrmLoginError(result.error || 'Invalid email or password. Please try again.');
      }
    } finally {
      setCrmLoginSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-800/50 flex flex-col justify-between">
      {/* Top Header */}
      <header className="border-b border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 sticky top-0 z-30 shadow-2xs">
        <div className="mx-auto flex h-16 max-w-5xl items-center justify-between px-4 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-indigo-600 text-white font-bold text-sm shadow-xs">
              LT
            </div>
            <div>
              <span className="text-sm font-bold tracking-tight text-slate-900 dark:text-white block leading-tight">
                LeadTrack Enterprise
              </span>
              <span className="text-[11px] text-slate-500 dark:text-slate-400 block leading-tight">
                Client Inquiry & Solutions Intake
              </span>
            </div>
          </div>

          <div className="relative flex items-center gap-2">
            <button
              type="button"
              onClick={handleCopyLink}
              id="copy-client-form-link-btn"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors shadow-2xs"
              title="Copy shareable link to send to clients"
            >
              {copiedLink ? <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" /> : <Copy className="h-3.5 w-3.5 text-slate-500 dark:text-slate-400" />}
              <span>{copiedLink ? 'Link Copied!' : 'Copy Form Link'}</span>
            </button>

            {/* Single navigation action. Clicking it opens an inline email +
                password login (admin & employee accounts) instead of entering
                the workspace directly, so the CRM is always behind a
                credential check from this page. */}
            <button
              type="button"
              onClick={() => {
                setShowCrmLogin((v) => !v);
                setCrmLoginError(null);
              }}
              id="intake-crm-access-btn"
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white shadow-xs hover:bg-indigo-700 transition-colors"
            >
              <span>{isLoggedIn ? 'Go to CRM' : 'CRM Login'}</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>

            {/* Email + password login panel anchored under the header action. */}
            {showCrmLogin && (
              <div
                id="intake-crm-login-panel"
                className="absolute right-0 top-full z-50 mt-2 w-80 rounded-xl border border-indigo-100 bg-white dark:bg-slate-900 p-4 text-left shadow-xl"
              >
                <div className="flex items-center gap-2">
                  <Lock className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
                  <p className="text-xs font-bold text-slate-900 dark:text-white">
                    CRM Login &middot; Admin &amp; Employees
                  </p>
                </div>
                <p className="mt-1 text-[11px] leading-relaxed text-slate-600 dark:text-slate-300">
                  Enter your email and password to open the CRM workspace.
                </p>
                <form onSubmit={handleCrmLoginSubmit} className="mt-3 space-y-2.5">
                  <input
                    type="email"
                    id="intake-crm-login-email"
                    value={crmLoginEmail}
                    onChange={(e) => {
                      setCrmLoginEmail(e.target.value);
                      setCrmLoginError(null);
                    }}
                    placeholder="Email"
                    autoFocus
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 px-3 py-2 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
                  />
                  <input
                    type="password"
                    id="intake-crm-login-password"
                    value={crmLoginPassword}
                    onChange={(e) => {
                      setCrmLoginPassword(e.target.value);
                      setCrmLoginError(null);
                    }}
                    placeholder="Password"
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 px-3 py-2 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
                  />
                  {crmLoginError && (
                    <p className="text-[11px] font-semibold text-rose-600 dark:text-rose-400">{crmLoginError}</p>
                  )}
                  <div className="flex items-center gap-2">
                    <button
                      type="submit"
                      disabled={crmLoginSubmitting}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white shadow-xs hover:bg-indigo-700 transition-colors disabled:opacity-50"
                    >
                      <span>{crmLoginSubmitting ? 'Signing in...' : 'Log in'}</span>
                      <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setShowCrmLogin(false);
                        setCrmLoginError(null);
                      }}
                      className="rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 px-3 py-2 text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setShowCrmLogin(false);
                        onGoToLogin();
                      }}
                      className="ml-auto text-[11px] font-semibold text-indigo-600 dark:text-indigo-400 hover:text-indigo-700 dark:hover:text-indigo-300"
                    >
                      Full login page
                    </button>
                  </div>
                </form>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Main Form Content */}
      <main className="mx-auto my-8 w-full max-w-3xl px-4 sm:px-6">
        <div className="rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-6 sm:p-10 shadow-xs">
          {isSubmitted ? (
            /* Submission Confirmation Card */
            <div className="text-center py-4 space-y-6 animate-in fade-in duration-300">
              <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-emerald-50 dark:bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-100 shadow-xs">
                <CheckCircle2 className="h-9 w-9" />
              </div>

              <div>
                <h2 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
                  Client Details Received
                </h2>
                <p className="mt-2 text-sm text-slate-600 dark:text-slate-300 max-w-lg mx-auto leading-relaxed">
                  Thank you, <strong className="text-slate-900 dark:text-white">{submittedLeadInfo?.name || 'New Client'}</strong>. Your inquiry has been logged into our CRM and routed to the territory specialist for your region.
                </p>
              </div>

              {/* Receipt / Routing Summary */}
              <div className="rounded-xl bg-slate-50 dark:bg-slate-800/50 p-5 border border-slate-200 dark:border-slate-700 text-left text-xs text-slate-700 dark:text-slate-200 max-w-md mx-auto space-y-2.5">
                <div className="flex justify-between items-center pb-2 border-b border-slate-200 dark:border-slate-700">
                  <span className="font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider text-[10px]">Reference</span>
                  <span className="font-mono font-bold text-indigo-700 dark:text-indigo-300 bg-indigo-50 dark:bg-indigo-500/10 px-2 py-0.5 rounded border border-indigo-100">
                    #LEAD-{submittedLeadInfo?.id || Math.floor(1000 + Math.random() * 9000)}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500 dark:text-slate-400">Client / Contact:</span>
                  <span className="font-medium text-slate-900 dark:text-white">{submittedLeadInfo?.name || 'New Client'} ({submittedLeadInfo?.company || 'N/A'})</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500 dark:text-slate-400">Business Email:</span>
                  <span className="font-medium text-slate-900 dark:text-white">{submittedLeadInfo?.email || '—'}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500 dark:text-slate-400">Territory / Region:</span>
                  <span className="font-medium text-slate-900 dark:text-white">{submittedLeadInfo?.region || 'Other'} Territory</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500 dark:text-slate-400">Assigned Specialist:</span>
                  <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                    {submittedLeadInfo?.assigned_to_name || 'Sarah (West Regional Rep)'}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500 dark:text-slate-400">Expected SLA:</span>
                  <span className="font-medium text-slate-900 dark:text-white">Under 2 business hours</span>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
                <button
                  type="button"
                  onClick={handleReset}
                  id="intake-submit-another-btn"
                  className="rounded-lg bg-indigo-600 px-5 py-2.5 text-xs font-semibold text-white shadow-xs hover:bg-indigo-700 transition-colors"
                >
                  Submit Another Inquiry
                </button>
                {isLoggedIn ? (
                  <button
                    type="button"
                    onClick={onGoToPortal}
                    className="rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 px-5 py-2.5 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors shadow-2xs"
                  >
                    View in CRM Workspace
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setShowCrmLogin((v) => !v)}
                    id="intake-enter-crm-btn"
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 px-5 py-2.5 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors shadow-2xs"
                  >
                    <span>Enter CRM</span>
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>
          ) : (
            /* Intake Form */
            <div>
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-6 pb-5 border-b border-slate-100 dark:border-slate-800/60">
                <div>
                  <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
                    Client Details Intake Form
                  </h1>
                  <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                    Complete the details below. Our automated engine will route your inquiry to a dedicated rep.
                  </p>
                </div>

                <button
                  type="button"
                  onClick={handleFillDemo}
                  id="intake-fill-demo-btn"
                  className="self-start sm:self-center inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 dark:border-indigo-500/30 bg-indigo-50 dark:bg-indigo-500/10 px-3 py-1.5 text-xs font-semibold text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 dark:hover:bg-indigo-500/15 transition-colors shadow-2xs"
                  title="Auto-fill sample client data for testing"
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  <span>Fill Sample Client</span>
                </button>
              </div>

              {errors.form && (
                <div className="mb-5 rounded-lg border border-rose-200 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 p-3 text-xs text-rose-700 dark:text-rose-300">
                  {errors.form}
                </div>
              )}

              <form onSubmit={handleSubmit} className="space-y-6" id="lead-intake-form">
                {/* SECTION 1: CLIENT REQUIREMENTS (ADMIN-MANAGED FIELDS) */}
                <div className="space-y-4">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                    1. Client Requirements
                  </h3>

                  {customFields.length > 0 && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      {customFields.map((field) => {
                        const val = customValues[field.id] || '';
                        const inputClass = `w-full rounded-lg border bg-white dark:bg-slate-900 py-2 px-3 text-xs text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-indigo-600 focus:outline-hidden focus:ring-2 focus:ring-indigo-100 ${
                          errors[field.id] ? 'border-rose-400' : 'border-slate-300'
                        }`;
                        return (
                          <div key={field.id} className={field.type === 'textarea' ? 'sm:col-span-2' : ''}>
                            <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1" htmlFor={`intake-custom-${field.id}`}>
                              {cleanLabel(field.label)} {field.required && <span className="text-rose-500 dark:text-rose-400">*</span>}
                            </label>
                            {field.type === 'textarea' ? (
                              <textarea
                                rows={3}
                                id={`intake-custom-${field.id}`}
                                value={val}
                                onChange={(e) => setCustomValues({ ...customValues, [field.id]: e.target.value })}
                                placeholder={field.placeholder || undefined}
                                className={`${inputClass} leading-relaxed`}
                              />
                            ) : field.type === 'select' ? (
                              <select
                                id={`intake-custom-${field.id}`}
                                value={val}
                                onChange={(e) => setCustomValues({ ...customValues, [field.id]: e.target.value })}
                                className={inputClass}
                              >
                                <option value="">{field.placeholder || 'Select an option'}</option>
                                {parseOptions(field.options).map((opt) => (
                                  <option key={opt} value={opt}>
                                    {opt}
                                  </option>
                                ))}
                              </select>
                            ) : (
                              <input
                                type={field.type === 'email' ? 'email' : field.type === 'tel' ? 'tel' : 'text'}
                                inputMode={field.type === 'number' ? 'numeric' : field.type === 'tel' ? 'tel' : undefined}
                                pattern={
                                  field.type === 'number'
                                    ? '[0-9]*'
                                    : field.type === 'tel'
                                      ? '\\+?[0-9() .-]*'
                                      : undefined
                                }
                                id={`intake-custom-${field.id}`}
                                value={val}
                                onChange={(e) => {
                                  const next = sanitizeInput(field, e.target.value);
                                  setCustomValues({ ...customValues, [field.id]: next });
                                  // Clear stale warning while typing; re-check on blur.
                                  if (emailDupWarning) setEmailDupWarning(null);
                                }}
                                onBlur={(e) => {
                                  if (field.type === 'email' || /email/.test(field.label.toLowerCase())) {
                                    checkEmailDuplicate(e.target.value);
                                  }
                                }}
                                placeholder={field.placeholder || undefined}
                                className={inputClass}
                              />
                            )}
                            {errors[field.id] && (
                              <p className="mt-1 text-[11px] text-rose-600 dark:text-rose-400 font-medium">{errors[field.id]}</p>
                            )}
                            {/* Non-blocking duplicate-email warning (red, but form stays usable) */}
                            {emailField &&
                              field.id === emailField.id &&
                              !errors[field.id] &&
                              emailDupWarning && (
                                <p
                                  id="intake-email-dup-warning"
                                  className="mt-1 text-[11px] text-rose-600 dark:text-rose-400 font-semibold"
                                >
                                  {checkingEmail ? 'Checking email...' : emailDupWarning}
                                </p>
                              )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {customFields.length === 0 && (
                    <p className="text-xs text-slate-400 dark:text-slate-500">
                      No fields configured for this form yet.
                    </p>
                  )}
                </div>

                {/* SECTION 2: WEBSITE TYPE REQUIREMENTS */}
                <div className="space-y-4 pt-4 border-t border-slate-100 dark:border-slate-800/60">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                    2. Website Type Requirements
                  </h3>

                  <div>
                    <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-2">
                      What type of website / solution do you need? (select all that apply)
                    </label>
                    {websiteItems.length > 0 ? (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        {websiteItems.map((item) => {
                          const itemId = String(item.id);
                          const checked = selectedTypes.includes(itemId);
                          return (
                            <button
                              type="button"
                              key={item.id}
                              onClick={() =>
                                setSelectedTypes((prev) =>
                                  checked ? prev.filter((t) => t !== itemId) : [...prev, itemId]
                                )
                              }
                              id={`intake-project-type-${item.id}`}
                              className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-left text-xs font-medium transition-colors ${
                                checked
                                  ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-500/10 text-indigo-700'
                                  : 'border-slate-200 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50'
                              }`}
                            >
                              <span
                                className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                                  checked ? 'border-indigo-600 bg-indigo-600 text-white' : 'border-slate-300 bg-white'
                                }`}
                              >
                                {checked && <Check className="h-3 w-3" />}
                              </span>
                              {item.label}
                            </button>
                          );
                        })}
                      </div>
                    ) : (
                      <p className="text-xs text-slate-400 dark:text-slate-500">
                        No website types configured. Please describe your project below.
                      </p>
                    )}
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1" htmlFor="intake-message-textarea">
                      Additional Notes (optional)
                    </label>
                    <textarea
                      rows={3}
                      id="intake-message-textarea"
                      value={formData.message}
                      onChange={(e) => setFormData({ ...formData, message: e.target.value })}
                      placeholder="Anything else we should know about your project..."
                      className="w-full rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 p-3 text-xs text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-indigo-600 focus:outline-hidden focus:ring-2 focus:ring-indigo-100 leading-relaxed"
                    />
                  </div>
                </div>

                {/* Submit Action */}
                <div className="pt-3 border-t border-slate-100 dark:border-slate-800/60">
                  <button
                    type="submit"
                    disabled={isSubmitting}
                    id="intake-submit-button"
                    className="flex w-full items-center justify-center gap-2 rounded-lg bg-indigo-600 py-3 px-4 text-xs font-semibold text-white shadow-xs hover:bg-indigo-700 focus:outline-hidden focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2 disabled:opacity-50 transition-colors"
                  >
                    {isSubmitting ? (
                      <div className="flex items-center gap-2">
                        <div className="h-4 w-4 animate-spin rounded-full border-2 border-white border-t-transparent" />
                        <span>Submitting Details & Assigning Specialist...</span>
                      </div>
                    ) : (
                      <>
                        <Send className="h-4 w-4" />
                        <span>Submit Client Details</span>
                      </>
                    )}
                  </button>
                  <p className="mt-2 text-center text-[11px] text-slate-400 dark:text-slate-500">
                    Protected by LeadTrack Enterprise Rule Engine. Data encrypted in transit.
                  </p>
                </div>
              </form>
            </div>
          )}
        </div>
      </main>

      {/* Footer */}
      <footer className="border-t border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 py-4 text-center text-xs text-slate-400 dark:text-slate-500">
        LeadTrack Inbound Routing System &copy; 2026. Automated Assignment Rule Engine Active.
      </footer>
    </div>
  );
};
