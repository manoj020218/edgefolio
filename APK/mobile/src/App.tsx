import { useEffect, useState } from 'react';
import { Navigate, Route, Routes, useNavigate } from 'react-router-dom';
import { apiGet, getBaseUrl, getOrgCode, isCloudModeSync } from './lib/api';
import { useAuth } from './lib/auth';
import ServerSetupPage from './pages/ServerSetupPage';
import CreateCompanyPage from './pages/CreateCompanyPage';
import CompanyPage from './pages/admin/CompanyPage';
import AddEmployeePage from './pages/admin/AddEmployeePage';
import ShiftsPage from './pages/admin/ShiftsPage';
import HolidaysPage from './pages/admin/HolidaysPage';
import ApprovalsPage from './pages/admin/ApprovalsPage';
import LeaveTypesPage from './pages/admin/LeaveTypesPage';
import LoginPage from './pages/LoginPage';
import ChangePasswordPage from './pages/ChangePasswordPage';
import AttendancePage from './pages/AttendancePage';
import AdminShell from './pages/admin/AdminShell';
import LiveFeedPage from './pages/admin/LiveFeedPage';
import EmployeesPage from './pages/admin/EmployeesPage';
import AssignmentsPage from './pages/admin/AssignmentsPage';
import AlertsPage from './pages/admin/AlertsPage';
import AnalyticsPage from './pages/admin/AnalyticsPage';
import BroadcastPage from './pages/admin/BroadcastPage';
import PasswordResetsPage from './pages/admin/PasswordResetsPage';
import FaceRequestsPage from './pages/admin/FaceRequestsPage';
import NotificationsPage from './pages/NotificationsPage';
import UpdateBanner from './components/UpdateBanner';
import PayrollPage from './pages/admin/PayrollPage';
import EmployeeShell from './pages/employee/EmployeeShell';
import HomePage from './pages/employee/HomePage';
import WorkPage from './pages/employee/WorkPage';
import NewVisitPage from './pages/employee/NewVisitPage';
import VisitDetailPage from './pages/employee/VisitDetailPage';
import RequestsPage from './pages/employee/RequestsPage';
import NewRequestPage from './pages/employee/NewRequestPage';
import ProfilePage from './pages/employee/ProfilePage';
import DetailProfilePage from './pages/employee/DetailProfilePage';
import PaySettingsPage from './pages/employee/PaySettingsPage';
import AttendanceCardPage from './pages/employee/AttendanceCardPage';
import DocumentsPage from './pages/employee/DocumentsPage';
import HelpSupportPage from './pages/employee/HelpSupportPage';
import FaceEnrollPage from './pages/employee/FaceEnrollPage';
import KioskPhonesPage from './pages/admin/KioskPhonesPage';
import KioskPairPage from './pages/kiosk/KioskPairPage';
import KioskPage from './pages/kiosk/KioskPage';
import { getKiosk, type KioskData } from './lib/kiosk';

function ChangePasswordRoute() {
  const navigate = useNavigate();
  return <ChangePasswordPage onDone={() => navigate('/profile')} />;
}

// AttendancePage needs to know today's workType (tour/wfh) before it can render —
// fetch it here rather than making the page itself route-aware.
function AttendanceRoute() {
  const navigate = useNavigate();
  const [workType, setWorkType] = useState<'tour' | 'wfh' | 'office' | null | 'error'>(null);

  useEffect(() => {
    // Office PC (LAN) mode: office days use the attendance machine, so only tour/wfh may punch
    // from the phone. Cloud mode: the company may have no machine — office punches are allowed
    // (the cloud records/enforces the office location).
    const allowed = (w: string) => w === 'tour' || w === 'wfh' || (w === 'office' && isCloudModeSync());
    apiGet<{ workType: string }>('/today-status')
      .then((s) => setWorkType(allowed(s.workType) ? (s.workType as 'tour' | 'wfh' | 'office') : 'error'))
      .catch(() => setWorkType('error'));
  }, []);

  if (workType === null) {
    return (
      <div className="flex min-h-full items-center justify-center">
        <p className="text-slate-400">Loading…</p>
      </div>
    );
  }
  if (workType === 'error') {
    return <Navigate to="/" replace />;
  }
  return <AttendancePage workType={workType} onBack={() => navigate('/')} />;
}

export default function App() {
  const { user, loading } = useAuth();
  const [baseUrl, setBaseUrlState] = useState<string | null | 'loading'>('loading');
  // An hr-admin/owner account is also frequently a working employee (small-company
  // HR/owner who needs to check in/out too) — viewMode lets them flip between the
  // Admin dashboard and the normal employee Home/Attendance/Profile screens on the
  // same login, rather than the two being permanently mutually exclusive. Session-only
  // (not persisted) — a fresh launch always lands back on Admin for an admin account,
  // matching the previous default. Declared here, before any conditional return below,
  // because React hooks must run in the same order on every render — placing this
  // after an early return (as an earlier version of this file did) intermittently
  // throws "Rendered fewer hooks than expected" the moment a render takes a different
  // branch than the previous one.
  const [viewMode, setViewMode] = useState<'admin' | 'employee'>('admin');
  const [creatingCompany, setCreatingCompany] = useState(false);
  // Kiosk phone: paired data stored on this phone opens kiosk mode before any login screen.
  const [kiosk, setKiosk] = useState<KioskData | null | 'loading'>('loading');
  const [pairingKiosk, setPairingKiosk] = useState(false);

  useEffect(() => {
    // Load the company code too, so isCloudModeSync() is valid for every render after this.
    Promise.all([getBaseUrl(), getOrgCode()]).then(([base]) => setBaseUrlState(base));
    void getKiosk().then(setKiosk).catch(() => setKiosk(null));
  }, []);

  if (loading || baseUrl === 'loading' || kiosk === 'loading') {
    return (
      <div className="flex min-h-full items-center justify-center">
        <p className="text-slate-400">Loading…</p>
      </div>
    );
  }

  if (kiosk) {
    return <KioskPage kiosk={kiosk} onExit={() => { setKiosk(null); setPairingKiosk(false); }} />;
  }

  if (pairingKiosk) {
    return <KioskPairPage onPaired={setKiosk} onBack={() => setPairingKiosk(false)} />;
  }

  if (!baseUrl) {
    if (creatingCompany) return <CreateCompanyPage onDone={setBaseUrlState} onBack={() => setCreatingCompany(false)} />;
    return <ServerSetupPage onDone={setBaseUrlState} onCreateCompany={() => setCreatingCompany(true)} onKioskSetup={() => setPairingKiosk(true)} />;
  }

  // Forced gate — intercepts every route until the temp password is replaced.
  // Applies regardless of role/path; ChangePasswordPage clears this via
  // markPasswordChanged() on success, which re-renders past this check.
  if (user?.passwordMustChange) {
    return <ChangePasswordPage />;
  }

  const isAdmin = user?.role === 'hr-admin' || user?.role === 'owner';
  const showEmployeeShell = !isAdmin || viewMode === 'employee';

  return (
    <>
    <UpdateBanner />
    <Routes>
      <Route path="/login" element={user ? <Navigate to="/" replace /> : <LoginPage />} />

      <Route
        path="/"
        element={
          !user ? (
            <Navigate to="/login" replace />
          ) : showEmployeeShell ? (
            <EmployeeShell isAdmin={isAdmin} onSwitchToAdmin={() => setViewMode('admin')} />
          ) : (
            <Navigate to="/admin" replace />
          )
        }
      >
        <Route index element={<HomePage />} />
        <Route path="work" element={<WorkPage />} />
        <Route path="requests" element={<RequestsPage />} />
        <Route path="profile" element={<ProfilePage />} />
      </Route>

      {/* Full-screen employee sub-flows — outside EmployeeShell, no bottom nav.
          Reachable by any authenticated user (including an admin currently in
          employee view) — these used to be gated to !isAdmin, which was the actual
          bug blocking an HR-admin/owner from ever marking their own attendance. */}
      <Route path="/attendance" element={user ? <AttendanceRoute /> : <Navigate to="/login" replace />} />
      <Route path="/change-password" element={user ? <ChangePasswordRoute /> : <Navigate to="/login" replace />} />
      <Route path="/requests/new/:type" element={user ? <NewRequestPage /> : <Navigate to="/" replace />} />
      <Route path="/work/new-visit" element={user ? <NewVisitPage /> : <Navigate to="/" replace />} />
      <Route path="/work/visits/:id" element={user ? <VisitDetailPage /> : <Navigate to="/" replace />} />
      <Route path="/profile/detail" element={user ? <DetailProfilePage /> : <Navigate to="/" replace />} />
      <Route path="/notifications" element={user ? <NotificationsPage /> : <Navigate to="/" replace />} />
      <Route path="/profile/face-id" element={user ? <FaceEnrollPage /> : <Navigate to="/" replace />} />
      <Route path="/profile/pay" element={user ? <PaySettingsPage /> : <Navigate to="/" replace />} />
      <Route path="/profile/attendance-card" element={user ? <AttendanceCardPage /> : <Navigate to="/" replace />} />
      <Route path="/profile/documents" element={user ? <DocumentsPage /> : <Navigate to="/" replace />} />
      <Route path="/profile/help" element={user ? <HelpSupportPage /> : <Navigate to="/" replace />} />

      <Route
        path="/admin"
        element={
          // Must mirror the "/" route's showEmployeeShell check, not just isAdmin —
          // checking isAdmin alone meant switching viewMode to 'employee' from deep
          // inside /admin/* (e.g. /admin/analytics) changed the flag but nothing ever
          // actually navigated away, since this route didn't read viewMode at all.
          user && isAdmin && !showEmployeeShell ? (
            <AdminShell onSwitchToEmployee={() => setViewMode('employee')} />
          ) : (
            <Navigate to="/" replace />
          )
        }
      >
        <Route index element={<LiveFeedPage />} />
        <Route path="employees" element={<EmployeesPage />} />
        <Route path="assignments" element={<AssignmentsPage />} />
        <Route path="alerts" element={<AlertsPage />} />
        <Route path="analytics" element={<AnalyticsPage />} />
        <Route path="broadcast" element={<BroadcastPage />} />
        <Route path="password-resets" element={<PasswordResetsPage />} />
        <Route path="face-requests" element={<FaceRequestsPage />} />
        <Route path="payroll" element={<PayrollPage />} />
        <Route path="company" element={<CompanyPage />} />
        <Route path="employees/new" element={<AddEmployeePage />} />
        <Route path="shifts" element={<ShiftsPage />} />
        <Route path="holidays" element={<HolidaysPage />} />
        <Route path="approvals" element={<ApprovalsPage />} />
        <Route path="leave-types" element={<LeaveTypesPage />} />
        <Route path="kiosks" element={<KioskPhonesPage />} />
      </Route>

      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
    </>
  );
}
