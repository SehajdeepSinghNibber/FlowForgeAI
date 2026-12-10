import { lazy, Suspense } from 'react';
import { Navigate, Outlet, Route, Routes, useLocation } from 'react-router-dom';
import { useAuth } from './auth/AuthProvider';
import { useOrganization } from './auth/OrganizationProvider';
import { Spinner } from './components/ui';

const AppShell = lazy(() =>
  import('./components/AppShell').then((module) => ({ default: module.AppShell })),
);
const {
  LoginPage,
  SignupPage,
  ForgotPasswordPage,
  ResetPasswordPage,
  VerifyEmailPage,
  OAuthCallbackPage,
  AcceptInvitationPage,
} = {
  LoginPage: lazy(() =>
    import('./pages/AuthPages').then((module) => ({ default: module.LoginPage })),
  ),
  SignupPage: lazy(() =>
    import('./pages/AuthPages').then((module) => ({ default: module.SignupPage })),
  ),
  ForgotPasswordPage: lazy(() =>
    import('./pages/AuthPages').then((module) => ({ default: module.ForgotPasswordPage })),
  ),
  ResetPasswordPage: lazy(() =>
    import('./pages/AuthPages').then((module) => ({ default: module.ResetPasswordPage })),
  ),
  VerifyEmailPage: lazy(() =>
    import('./pages/AuthPages').then((module) => ({ default: module.VerifyEmailPage })),
  ),
  OAuthCallbackPage: lazy(() =>
    import('./pages/AuthPages').then((module) => ({ default: module.OAuthCallbackPage })),
  ),
  AcceptInvitationPage: lazy(() =>
    import('./pages/AuthPages').then((module) => ({ default: module.AcceptInvitationPage })),
  ),
};
const MarketingPage = lazy(() =>
  import('./pages/MarketingPage').then((module) => ({ default: module.MarketingPage })),
);
const DashboardPage = lazy(() =>
  import('./pages/DashboardPage').then((module) => ({ default: module.DashboardPage })),
);
const ModulePage = lazy(() =>
  import('./pages/ModulePages').then((module) => ({ default: module.ModulePage })),
);
const WorkflowListPage = lazy(() =>
  import('./workflows/WorkflowListPage').then((module) => ({ default: module.WorkflowListPage })),
);
const WorkflowCreatePage = lazy(() =>
  import('./workflows/WorkflowCreatePage').then((module) => ({
    default: module.WorkflowCreatePage,
  })),
);
const WorkflowEditorPage = lazy(() =>
  import('./workflows/WorkflowEditorPage').then((module) => ({
    default: module.WorkflowEditorPage,
  })),
);
const OrganizationPage = lazy(() =>
  import('./pages/OrganizationPage').then((module) => ({ default: module.OrganizationPage })),
);
const OrganizationSettingsPage = lazy(() =>
  import('./pages/SettingsPages').then((module) => ({ default: module.OrganizationSettingsPage })),
);
const ProfilePage = lazy(() =>
  import('./pages/SettingsPages').then((module) => ({ default: module.ProfilePage })),
);

function AuthGate() {
  const { status } = useAuth();
  const location = useLocation();
  if (status === 'loading')
    return (
      <div className="full-page-loading">
        <Spinner label="Restoring your session" />
      </div>
    );
  if (status === 'anonymous')
    return (
      <Navigate
        to="/login"
        replace
        state={{ from: { pathname: location.pathname, search: location.search } }}
      />
    );
  return <Outlet />;
}

function AccountSettingsRedirect() {
  const location = useLocation();
  return <Navigate to={`/app/profile${location.search}`} replace />;
}

function OrganizationGate() {
  const { organization } = useOrganization();
  return organization ? <Outlet /> : <Navigate to="/organizations" replace />;
}

function NotFoundPage() {
  return (
    <main className="not-found-page">
      <span className="not-found-code">404</span>
      <h1>Page not found</h1>
      <p>The page you’re looking for may have moved.</p>
      <a className="button button-primary" href="/">
        Return to FlowForge
      </a>
    </main>
  );
}

export function App() {
  return (
    <Suspense
      fallback={
        <div className="full-page-loading">
          <Spinner label="Loading FlowForge" />
        </div>
      }
    >
      <Routes>
        <Route path="/" element={<MarketingPage />} />
        <Route path="/signup" element={<SignupPage />} />
        <Route path="/login" element={<LoginPage />} />
        <Route path="/forgot-password" element={<ForgotPasswordPage />} />
        <Route path="/reset-password" element={<ResetPasswordPage />} />
        <Route path="/verify-email" element={<VerifyEmailPage />} />
        <Route path="/auth/callback" element={<OAuthCallbackPage />} />
        <Route path="/invitations/accept" element={<AcceptInvitationPage />} />

        <Route element={<AuthGate />}>
          <Route path="/organizations" element={<OrganizationPage />} />
          <Route path="/settings/account" element={<AccountSettingsRedirect />} />
          <Route path="/app" element={<AppShell />}>
            <Route index element={<Navigate to="dashboard" replace />} />
            <Route path="dashboard" element={<DashboardPage />} />
            <Route path="profile" element={<ProfilePage />} />
            <Route element={<OrganizationGate />}>
              <Route path="workflows" element={<WorkflowListPage />} />
              <Route path="workflows/new" element={<WorkflowCreatePage />} />
              <Route path="workflows/:workflowId" element={<WorkflowEditorPage />} />
              <Route path="agents" element={<ModulePage module="agents" />} />
              <Route path="integrations" element={<ModulePage module="integrations" />} />
              <Route path="executions" element={<ModulePage module="executions" />} />
              <Route path="usage" element={<ModulePage module="usage" />} />
              <Route path="settings" element={<OrganizationSettingsPage />} />
            </Route>
          </Route>
        </Route>

        <Route path="*" element={<NotFoundPage />} />
      </Routes>
    </Suspense>
  );
}
