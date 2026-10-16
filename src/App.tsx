import React, { useState, useEffect } from 'react';
import { AuthProvider, ThemeProvider, useAuth } from './context/AuthContext';
import { Navbar } from './components/Navbar';
import { Sidebar } from './components/Sidebar';
import { PublicIntakeForm } from './pages/PublicIntakeForm';
import { LoginPage } from './pages/LoginPage';
import { AdminDashboard } from './pages/AdminDashboard';
import { EmployeeDashboard } from './pages/EmployeeDashboard';
import { LeadsPage } from './pages/LeadsPage';
import { LeadDetailPage } from './pages/LeadDetailPage';
import { EmployeesPage } from './pages/EmployeesPage';
import { RulesPage } from './pages/RulesPage';
import { EmailWorkflowsPage } from './pages/EmailWorkflowsPage';
import { NotificationsPage } from './pages/NotificationsPage';
import { ProfilePage } from './pages/ProfilePage';
import { CompaniesPage } from './pages/CompaniesPage';
import { ContactsPage } from './pages/ContactsPage';
import { TasksPage } from './pages/TasksPage';
import { HandoffsPage } from './pages/HandoffsPage';
import { ClientDatabasePage } from './pages/ClientDatabasePage';
import { CompanyStandupPage } from './pages/CompanyStandupPage';
import { ProposalsPage } from './pages/ProposalsPage';
import { DealsPage } from './pages/DealsPage';
import { ReportsPage } from './pages/ReportsPage';
import { SettingsPage } from './pages/SettingsPage';
import { ClientFormSettingsPage } from './pages/ClientFormSettingsPage';
import { AgentLeadsPage } from './pages/AgentLeadsPage';
import DeletedLeadsPage from './pages/DeletedLeadsPage';
import { SchedulePage } from './pages/SchedulePage';
import { ScheduleAssistantWidget } from './components/ScheduleAssistantWidget';
import { ArrowLeft, Sparkles, Building2 } from 'lucide-react';
import { ComplaintSystemPage } from './pages/ComplaintSystemPage';
import { ClientComplaintPage } from './pages/ClientComplaintPage';
import { AnalyticsOverviewPage } from './pages/AnalyticsOverview';
import { AnalyticsEmployeesPage } from './pages/AnalyticsEmployeesPage';
import { AnalyticsEmployeeDetailPage } from './pages/AnalyticsEmployeeDetailPage';
import { AnalyticsClientsPage } from './pages/AnalyticsClientsPage';
import { AnalyticsClientDetailPage } from './pages/AnalyticsClientDetailPage';
import { AnalyticsComplaintsPage } from './pages/AnalyticsComplaintsPage';
import { AnalyticsRangeProvider } from './analytics/useAnalytics';

function MainApp() {
  const { user, token, isAuthenticated, loading, logout } = useAuth();
  const [currentView, setCurrentView] = useState<string>('client-form');
  const [selectedLeadId, setSelectedLeadId] = useState<number | undefined>(undefined);
  const [leadEmployeeFilter, setLeadEmployeeFilter] = useState<string>('all');
  const [showAgentLeadsMenu, setShowAgentLeadsMenu] = useState<boolean>(() => {
    return localStorage.getItem('bins_show_agent_leads_menu') === 'true';
  });
  // Bumped whenever the scheduling chatbot changes data, so the calendar
  // (and anything else bound to it) knows to refresh.
  const [scheduleRefreshKey, setScheduleRefreshKey] = useState<number>(0);

  useEffect(() => {
    const handleMeetingsChanged = () => setScheduleRefreshKey((n) => n + 1);
    window.addEventListener('crm:meetings-changed', handleMeetingsChanged);
    return () => window.removeEventListener('crm:meetings-changed', handleMeetingsChanged);
  }, []);

  // Keep showAgentLeadsMenu in sync with server sheets config for admin
  useEffect(() => {
    if (isAuthenticated && user?.role === 'admin') {
      const token = localStorage.getItem('crm_token') || localStorage.getItem('token');
      if (token) {
        fetch('/api/integrations/google-sheets', {
          headers: { Authorization: `Bearer ${token}` },
        })
          .then((res) => (res.ok ? res.json() : null))
          .then((data) => {
            if (data?.config) {
              const isShown = Boolean(data.config.show_agent_leads_menu);
              setShowAgentLeadsMenu(isShown);
              localStorage.setItem('bins_show_agent_leads_menu', String(isShown));
            }
          })
          .catch(() => {});
      }
    }
  }, [isAuthenticated, user]);

  const toggleAgentLeadsMenu = async (show: boolean) => {
    setShowAgentLeadsMenu(show);
    localStorage.setItem('bins_show_agent_leads_menu', String(show));
    const token = localStorage.getItem('crm_token') || localStorage.getItem('token');
    if (token) {
      try {
        await fetch('/api/integrations/google-sheets/toggle-menu', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ show }),
        });
      } catch (err) {
        console.error('Error updating Agent Leads menu on server:', err);
      }
    }
  };

  // Check URL query parameters for direct client form links
  useEffect(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      const viewParam = params.get('view') || params.get('page');
      if (viewParam === 'public-form' || viewParam === 'client-form' || viewParam === 'intake') {
        setCurrentView('public-form');
      }
    } catch (e) {
      // Ignore URL parsing errors
    }
  }, []);

  const navigateTo = (view: string, leadId?: number, filterEmployeeId?: string) => {
    if (leadId) {
      setSelectedLeadId(leadId);
    }
    if (filterEmployeeId) {
      setLeadEmployeeFilter(filterEmployeeId);
    }
    setCurrentView(view);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const clientComplaintToken =
    window.location.pathname.match(/^\/client-complaint\/([A-Za-z0-9_-]{30,})\/?$/)?.[1] || null;

  if (clientComplaintToken) {
    return <ClientComplaintPage token={clientComplaintToken} />;
  }

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 dark:bg-slate-800/50">
        <div className="flex flex-col items-center gap-3">
          <div className="h-8 w-8 animate-spin rounded-full border-3 border-indigo-600 border-t-transparent" />
          <p className="text-xs font-semibold text-slate-500 dark:text-slate-400">Loading Bins CRM...</p>
        </div>
      </div>
    );
  }

  const isAdmin = user?.role === 'admin';

  // If user navigates to public lead intake form, show it even if unauthenticated
  if (currentView === 'public-form' || currentView === 'client-form') {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-slate-800/50">
        {/* Top bar - always visible */}
        <div className="bg-gradient-to-r from-indigo-700 via-indigo-600 to-purple-600 text-white shadow-lg">
          <div className="max-w-7xl mx-auto px-4 py-3 flex items-center justify-between">
            {/* Left: User info when logged in */}
            {isAuthenticated ? (
              <div className="flex items-center gap-3">
                <div className="h-9 w-9 rounded-full bg-white/20 flex items-center justify-center text-sm font-bold">
                  {user?.name?.charAt(0) || 'U'}
                </div>
                <div>
                  <p className="text-sm font-semibold leading-tight">{user?.name}</p>
                  <p className="text-[11px] text-indigo-200 leading-tight capitalize">
                    {user?.role === 'admin' ? 'Administrator' : 'Sales Representative'}
                  </p>
                </div>
                <span className={`ml-2 px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wide ${
                  user?.role === 'admin' ? 'bg-amber-400 text-amber-900' : 'bg-emerald-400 text-emerald-900'
                }`}>
                  {user?.role}
                </span>
              </div>
            ) : (
              <div className="flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-indigo-300" />
                <span className="text-sm font-semibold">Bins CRM</span>
              </div>
            )}
          </div>
        </div>
        <PublicIntakeForm
          onGoToLogin={() => setCurrentView('login')}
          onGoToPortal={() => navigateTo('dashboard')}
          isLoggedIn={isAuthenticated}
        />
      </div>
    );
  }

  // If not authenticated, show Login page
  if (!isAuthenticated) {
    return (
      <LoginPage
          onSuccess={() => setCurrentView('dashboard')}
          onGoToIntake={() => setCurrentView('public-form')}
        />
    );
  }

  // The admin "Dashboard" is its own standalone command center (KPIs, charts,
  // tables and employee main data all in one) — it is NOT the Employees list.
  // Employees keep their personal hub. The Employees directory remains a
  // separate sidebar entry.
  const activeView =
    currentView === 'login' || !currentView
      ? 'dashboard'
      : currentView;

  return (
    <AnalyticsRangeProvider>
      <div className="min-h-screen bg-slate-50 dark:bg-slate-800/50 text-slate-900 dark:text-white flex flex-col">
        {/* Top Navbar */}
        <Navbar currentView={activeView} onNavigate={navigateTo} />

      {/* Main Workspace Layout */}
      <div className="flex flex-1">
        {/* Left Sidebar */}
        <Sidebar
          currentView={activeView}
          onNavigate={navigateTo}
          showAgentLeadsMenu={showAgentLeadsMenu}
        />

        {/* Dynamic Page Content */}
        <main
          key={`${user?.id ?? 'anonymous'}:${token ?? 'no-token'}`}
          className="flex-1 p-6 lg:p-8 max-w-7xl mx-auto w-full space-y-6"
        >
          {activeView === 'dashboard' && (
            user?.role === 'admin'
              ? <AdminDashboard onNavigate={navigateTo} />
              : <EmployeeDashboard onNavigate={navigateTo} />
          )}

          {activeView === 'leads' && (
            <LeadsPage
              onNavigate={navigateTo}
              initialEmployeeFilter={leadEmployeeFilter}
              onToggleAgentLeadsMenu={toggleAgentLeadsMenu}
            />
          )}

          {activeView === 'complaints' && <ComplaintSystemPage />}

          {activeView === 'agent-leads' && isAdmin && (
            <AgentLeadsPage
              onNavigate={navigateTo}
              onToggleMenu={toggleAgentLeadsMenu}
            />
          )}

          {activeView === 'deleted-leads' && isAdmin && (
            <DeletedLeadsPage onNavigate={navigateTo} />
          )}

          {activeView === 'deals' && (
            <DealsPage onNavigate={navigateTo} />
          )}

          {activeView === 'tasks' && (
            <TasksPage onNavigate={navigateTo} />
          )}

          {activeView === 'reports' && (
            <ReportsPage />
          )}

          {/* Schedule / Calendar — available to admins AND employees. */}
          {activeView === 'schedule' && (
            <SchedulePage onNavigate={navigateTo} />
          )}

          {activeView === 'employees' && (
            <EmployeesPage onNavigate={navigateTo} />
          )}

          {/* ------------------------------------------------------------------
              ANALYTICS SUITE (admin only) — main dashboard, employee analytics,
              client analytics, complaints, plus the two drill-down profiles.
              All views share one global date range via AnalyticsRangeProvider. */}
          {activeView === 'analytics-overview' && isAdmin && (
            <AnalyticsOverviewPage onNavigate={navigateTo} />
          )}

          {activeView === 'analytics-employees' && isAdmin && (
            <AnalyticsEmployeesPage onNavigate={navigateTo} />
          )}

          {activeView === 'analytics-employee' && isAdmin && selectedLeadId !== undefined && (
            <AnalyticsEmployeeDetailPage
              employeeId={selectedLeadId}
              onBack={() => navigateTo('analytics-employees')}
              onNavigate={navigateTo}
            />
          )}

          {activeView === 'analytics-clients' && isAdmin && (
            <AnalyticsClientsPage onNavigate={navigateTo} />
          )}

          {activeView === 'analytics-client' && isAdmin && selectedLeadId !== undefined && (
            <AnalyticsClientDetailPage
              clientId={selectedLeadId}
              onBack={() => navigateTo('analytics-clients')}
              onNavigate={navigateTo}
            />
          )}

          {activeView === 'analytics-complaints' && isAdmin && (
            <AnalyticsComplaintsPage onNavigate={navigateTo} />
          )}

          {activeView === 'rules' && isAdmin && (
            <RulesPage />
          )}

          {/* Settings hosts Client Form Settings, Employees & Rules, General,
              and Google Sheets Sync. The admin sidebar also links directly to
              Employees & Rules for easier access. */}
          {activeView === 'settings' && (
            <SettingsPage />
          )}

          {activeView === 'lead-detail' && selectedLeadId && (
            <LeadDetailPage
              leadId={selectedLeadId}
              onBack={() => navigateTo('leads')}
              onNavigate={navigateTo}
            />
          )}

          {activeView === 'proposals' && (
            <ProposalsPage
              onNavigate={navigateTo}
              preselectedLeadId={selectedLeadId}
            />
          )}

          {activeView === 'notifications' && (
            <NotificationsPage onNavigate={navigateTo} />
          )}

          {activeView === 'profile' && <ProfilePage />}
        </main>
      </div>

        {/* Scheduling Assistant: a floating bottom-right widget available on
            every screen, so it never needs its own menu entry. */}
        <ScheduleAssistantWidget onOpenMeeting={() => navigateTo('schedule')} />
      </div>
    </AnalyticsRangeProvider>
  );
}

export default function App() {
  return (
    <ThemeProvider>
      <AuthProvider>
        <MainApp />
      </AuthProvider>
    </ThemeProvider>
  );
}
