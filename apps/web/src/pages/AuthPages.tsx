import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { GitHubLogoIcon } from '@radix-ui/react-icons';
import {
  forgotPasswordBodySchema,
  loginBodySchema,
  registerBodySchema,
  resetPasswordBodySchema,
  verifyEmailBodySchema,
} from '@flowforge/shared';
import type { OAuthProvidersResponse } from '@flowforge/shared';
import { useAuth, oauthStartUrl } from '../auth/AuthProvider';
import { useOrganization } from '../auth/OrganizationProvider';
import { useTheme } from '../components/ThemeProvider';
import { apiFetch, errorMessage } from '../lib/api';
import { Alert, Button, TextField } from '../components/ui';

function AuthBrand() {
  return (
    <Link to="/" className="brand-lockup auth-brand">
      <span className="brand-mark">F</span>
      <span className="brand-name">
        FlowForge<span>AI</span>
      </span>
    </Link>
  );
}

function AuthFrame({
  title,
  subtitle,
  children,
  footer,
}: {
  title: string;
  subtitle: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
}) {
  const { theme, toggleTheme } = useTheme();
  return (
    <main className="auth-page">
      <div className="auth-side-panel">
        <AuthBrand />
        <div className="auth-side-message">
          <p className="eyebrow">FLOWFORGE AI</p>
          <h2>
            Automation with
            <br />a clear path forward.
          </h2>
          <p>Build dependable workflows with your team, and keep every decision visible.</p>
        </div>
        <div className="auth-side-foot">Teams deserve automation they can understand.</div>
      </div>
      <section className="auth-panel">
        <button
          className="icon-button auth-theme-toggle"
          onClick={toggleTheme}
          aria-label={`Switch to ${theme === 'light' ? 'dark' : 'light'} theme`}
          title="Toggle theme"
        >
          <span aria-hidden="true">{theme === 'light' ? '◐' : '☼'}</span>
        </button>
        <div className="auth-mobile-brand">
          <AuthBrand />
          <button
            className="icon-button auth-mobile-theme"
            onClick={toggleTheme}
            aria-label={`Switch to ${theme === 'light' ? 'dark' : 'light'} theme`}
            title="Toggle theme"
          >
            <span aria-hidden="true">{theme === 'light' ? '◐' : '☼'}</span>
          </button>
        </div>
        <div className="auth-content">
          <div className="auth-heading">
            <h1>{title}</h1>
            <p>{subtitle}</p>
          </div>
          {children}
          {footer && <div className="auth-footer">{footer}</div>}
        </div>
        <div className="auth-legal">
          By continuing, you agree to use FlowForge responsibly and protect your workspace
          credentials.
        </div>
      </section>
    </main>
  );
}

function SocialAuthButtons() {
  const [providers, setProviders] = useState<Set<string> | null>(null);
  const [availabilityError, setAvailabilityError] = useState(false);
  useEffect(() => {
    let mounted = true;
    void apiFetch<OAuthProvidersResponse>('/auth/oauth/providers')
      .then((response) => {
        if (mounted) setProviders(new Set(response.providers));
      })
      .catch(() => {
        if (mounted) setAvailabilityError(true);
      });
    return () => {
      mounted = false;
    };
  }, []);

  const googleDisabled = providers !== null && !providers.has('google');
  const githubDisabled = providers !== null && !providers.has('github');
  const start = (provider: 'google' | 'github') => {
    window.location.assign(oauthStartUrl(provider, '/app/dashboard'));
  };

  return (
    <div className="social-auth">
      <div className="social-divider">
        <span />
        or continue with
        <span />
      </div>
      <div className="social-buttons">
        <Button
          variant="secondary"
          type="button"
          disabled={googleDisabled}
          onClick={() => start('google')}
          leading={
            <span className="google-glyph" aria-hidden="true">
              G
            </span>
          }
        >
          Google
        </Button>
        <Button
          variant="secondary"
          type="button"
          disabled={githubDisabled}
          onClick={() => start('github')}
          leading={<GitHubLogoIcon />}
        >
          GitHub
        </Button>
      </div>
      {providers && googleDisabled && githubDisabled && (
        <p className="provider-note">Social sign-in is not configured for this environment yet.</p>
      )}
      {availabilityError && (
        <p className="provider-note">
          Provider availability could not be checked. Try again when the API is reachable.
        </p>
      )}
    </div>
  );
}

function oauthErrorText(code: string | null) {
  const errors: Record<string, string> = {
    oauth_cancelled: 'Sign-in was cancelled. You can try again whenever you are ready.',
    oauth_failed: 'The provider could not complete sign-in. Please try again.',
    oauth_state_invalid: 'This sign-in link expired or could not be verified. Start again.',
    oauth_provider_unavailable: 'This provider is not configured for this environment.',
    oauth_email_unverified: 'Verify your email with the provider before using it to sign in.',
    account_link_required:
      'An account already uses this email. Sign in with your existing method, then link the provider from your profile.',
    identity_in_use: 'That provider account is already linked to another FlowForge account.',
    account_disabled:
      'This account is currently disabled. Contact your organization administrator.',
  };
  return code ? (errors[code] ?? 'Sign-in could not be completed.') : null;
}

function destinationAfterSignIn(memberships: number, requestedPath?: unknown) {
  if (typeof requestedPath === 'string' && requestedPath.startsWith('/invitations/accept?token='))
    return requestedPath;
  if (memberships === 0) return '/organizations';
  if (typeof requestedPath === 'string' && requestedPath.startsWith('/app/')) return requestedPath;
  return memberships > 1 ? '/organizations' : '/app/dashboard';
}

export function LoginPage() {
  const { signIn, status, me } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [search, setSearch] = useSearchParams();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(oauthErrorText(search.get('error')));
  const [busy, setBusy] = useState(false);
  const returnLocation = (
    location.state as { from?: { pathname?: string; search?: string } } | null
  )?.from;
  const returnTo = returnLocation
    ? `${returnLocation.pathname ?? ''}${returnLocation.search ?? ''}`
    : undefined;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    const parsed = loginBodySchema.safeParse({ email, password });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Check your email and password.');
      return;
    }
    setBusy(true);
    try {
      const current = await signIn(parsed.data);
      navigate(destinationAfterSignIn(current.memberships.length, returnTo), { replace: true });
    } catch (requestError) {
      setError(errorMessage(requestError, 'Unable to sign in. Please try again.'));
    } finally {
      setBusy(false);
    }
  }

  const clearOAuthError = () => {
    if (search.has('error')) {
      search.delete('error');
      setSearch(search, { replace: true });
    }
  };

  if (status === 'loading')
    return (
      <AuthFrame title="Welcome back" subtitle="Restoring your secure FlowForge session.">
        <div className="auth-loading">
          <span className="spinner" />
          Checking your session…
        </div>
      </AuthFrame>
    );
  if (status === 'authenticated')
    return <Navigate to={destinationAfterSignIn(me?.memberships.length ?? 0)} replace />;

  return (
    <AuthFrame
      title="Welcome back"
      subtitle="Sign in to your FlowForge workspace."
      footer={
        <>
          New to FlowForge? <Link to="/signup">Create an account</Link>
        </>
      }
    >
      <SocialAuthButtons />
      <form className="auth-form" onSubmit={submit} onChange={clearOAuthError}>
        {error && <Alert>{error}</Alert>}
        <TextField
          label="Email address"
          name="email"
          type="email"
          autoComplete="email"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          required
        />
        <div className="password-label-row">
          <label htmlFor="login-password">Password</label>
          <Link to="/forgot-password">Forgot password?</Link>
        </div>
        <input
          id="login-password"
          className="text-input"
          name="password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          required
        />
        <Button type="submit" fullWidth disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in'}
        </Button>
      </form>
    </AuthFrame>
  );
}

export function SignupPage() {
  const { signUp } = useAuth();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [complete, setComplete] = useState(false);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    const parsed = registerBodySchema.safeParse({ name, email, password });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Check your details and try again.');
      return;
    }
    setBusy(true);
    try {
      await signUp(parsed.data);
      setComplete(true);
    } catch (requestError) {
      setError(errorMessage(requestError, 'Unable to create your account.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthFrame
      title={complete ? 'Check your inbox' : 'Create your account'}
      subtitle={
        complete
          ? 'We sent a verification link if this address can be registered.'
          : 'Start with your work email. You can invite your team after setup.'
      }
      footer={
        !complete && (
          <>
            Already have an account? <Link to="/login">Sign in</Link>
          </>
        )
      }
    >
      {complete ? (
        <div className="auth-complete">
          <span className="complete-mark">✓</span>
          <h2>Verify your email</h2>
          <p>
            Open the message we sent to <strong>{email}</strong> and follow its link to continue.
            This confirmation keeps account creation private.
          </p>
          <Link to="/login" className="button button-primary button-full">
            Return to sign in
          </Link>
        </div>
      ) : (
        <>
          <SocialAuthButtons />
          <form className="auth-form" onSubmit={submit}>
            {error && <Alert>{error}</Alert>}
            <TextField
              label="Your name"
              name="name"
              autoComplete="name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              required
            />
            <TextField
              label="Work email"
              name="email"
              type="email"
              autoComplete="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              required
            />
            <TextField
              label="Password"
              name="password"
              type="password"
              autoComplete="new-password"
              hint="Use at least 12 characters."
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              required
            />
            <Button type="submit" fullWidth disabled={busy}>
              {busy ? 'Creating account…' : 'Create account'}
            </Button>
          </form>
        </>
      )}
    </AuthFrame>
  );
}

export function ForgotPasswordPage() {
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = forgotPasswordBodySchema.safeParse({ email });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Enter a valid email.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await apiFetch<void>('/auth/password/forgot', {
        method: 'POST',
        body: JSON.stringify(parsed.data),
      });
      setSent(true);
    } catch (requestError) {
      setError(errorMessage(requestError));
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthFrame
      title="Reset your password"
      subtitle="Enter the email address associated with your account."
      footer={<Link to="/login">Back to sign in</Link>}
    >
      {sent ? (
        <div className="auth-complete">
          <span className="complete-mark">✓</span>
          <h2>Check your inbox</h2>
          <p>
            If an active account uses <strong>{email}</strong>, a password reset link is on its way.
          </p>
        </div>
      ) : (
        <form className="auth-form" onSubmit={submit}>
          {error && <Alert>{error}</Alert>}
          <TextField
            label="Email address"
            name="email"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            required
          />
          <Button type="submit" fullWidth disabled={busy}>
            {busy ? 'Sending…' : 'Send reset link'}
          </Button>
        </form>
      )}
    </AuthFrame>
  );
}

export function ResetPasswordPage() {
  const [search] = useSearchParams();
  const token = search.get('token') ?? '';
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [complete, setComplete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (password !== confirmation) {
      setError('Passwords do not match.');
      return;
    }
    const parsed = resetPasswordBodySchema.safeParse({ token, password });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'This reset link is invalid.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await apiFetch<void>('/auth/password/reset', {
        method: 'POST',
        body: JSON.stringify(parsed.data),
      });
      setComplete(true);
    } catch (requestError) {
      setError(errorMessage(requestError, 'This reset link is invalid or expired.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthFrame
      title={complete ? 'Password updated' : 'Choose a new password'}
      subtitle={
        complete
          ? 'Your account is ready to use again.'
          : 'Use a long, unique password to protect your account.'
      }
      footer={<Link to="/login">Back to sign in</Link>}
    >
      {complete ? (
        <div className="auth-complete">
          <span className="complete-mark">✓</span>
          <p>Your password has been changed. Sign in with the new password to continue.</p>
          <Link className="button button-primary button-full" to="/login">
            Sign in
          </Link>
        </div>
      ) : !token ? (
        <Alert>This reset link is missing its token. Request a new one to continue.</Alert>
      ) : (
        <form className="auth-form" onSubmit={submit}>
          {error && <Alert>{error}</Alert>}
          <TextField
            label="New password"
            name="password"
            type="password"
            autoComplete="new-password"
            hint="At least 12 characters."
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            required
          />
          <TextField
            label="Confirm new password"
            name="confirmation"
            type="password"
            autoComplete="new-password"
            value={confirmation}
            onChange={(event) => setConfirmation(event.target.value)}
            required
          />
          <Button type="submit" fullWidth disabled={busy}>
            {busy ? 'Updating…' : 'Set new password'}
          </Button>
        </form>
      )}
    </AuthFrame>
  );
}

export function VerifyEmailPage() {
  const [search] = useSearchParams();
  const token = search.get('token') ?? '';
  const parsed = useMemo(() => verifyEmailBodySchema.safeParse({ token }), [token]);
  const [result, setResult] = useState<{
    token: string;
    status: 'success' | 'error';
    message: string;
  } | null>(null);
  const status =
    !token || !parsed.success ? 'error' : result?.token === token ? result.status : 'loading';
  const message = !token
    ? 'This verification link is missing its token.'
    : !parsed.success
      ? 'This verification link is invalid.'
      : result?.token === token
        ? result.message
        : 'Verifying your email…';

  useEffect(() => {
    if (!token || !parsed.success) return;
    let active = true;
    void apiFetch<void>('/auth/verify-email', { method: 'POST', body: JSON.stringify(parsed.data) })
      .then(() => {
        if (active)
          setResult({
            token,
            status: 'success',
            message:
              'Your email is verified. You can now create an organization and invite your team.',
          });
      })
      .catch((requestError: unknown) => {
        if (active)
          setResult({
            token,
            status: 'error',
            message: errorMessage(requestError, 'This verification link is invalid or expired.'),
          });
      });
    return () => {
      active = false;
    };
  }, [token, parsed]);

  return (
    <AuthFrame
      title={status === 'success' ? 'Email verified' : 'Verify your email'}
      subtitle={message}
      footer={<Link to="/login">Continue to sign in</Link>}
    >
      {status === 'loading' ? (
        <div className="auth-loading">
          <span className="spinner" />
          Checking your link…
        </div>
      ) : status === 'success' ? (
        <Alert tone="success">Verification complete. Your organization is ready to set up.</Alert>
      ) : (
        <Alert>{message}</Alert>
      )}
    </AuthFrame>
  );
}

export function OAuthCallbackPage() {
  const { status, me } = useAuth();
  const [search] = useSearchParams();
  const returnTo = search.get('returnTo');
  if (status === 'loading')
    return (
      <AuthFrame
        title="Finishing sign-in"
        subtitle="We are securely reconnecting your FlowForge session."
      >
        <div className="auth-loading">
          <span className="spinner" />
          Checking your session…
        </div>
      </AuthFrame>
    );
  if (status === 'authenticated')
    return <Navigate to={destinationAfterSignIn(me?.memberships.length ?? 0, returnTo)} replace />;
  return (
    <AuthFrame
      title="Sign-in was not completed"
      subtitle="The provider did not return an active FlowForge session."
      footer={<Link to="/signup">Create an account</Link>}
    >
      <Alert>
        Try again with the provider you originally linked to this account. If you cancelled the
        sign-in, you can safely return to the login page.
      </Alert>
      <Link className="button button-primary button-full" to="/login">
        Return to sign in
      </Link>
    </AuthFrame>
  );
}

export function AcceptInvitationPage() {
  const { status, request, refreshMe } = useAuth();
  const { selectOrganization } = useOrganization();
  const [search] = useSearchParams();
  const token = search.get('token') ?? '';
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function accept() {
    if (!token) {
      setError('This invitation link is missing its token.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await request<{ orgId: string; role: string }>('/invitations/accept', {
        method: 'POST',
        body: JSON.stringify({ token }),
      });
      await refreshMe();
      selectOrganization(result.orgId);
      navigate('/app/dashboard', { replace: true });
    } catch (requestError) {
      setError(errorMessage(requestError, 'The invitation could not be accepted.'));
    } finally {
      setBusy(false);
    }
  }

  if (status === 'loading')
    return (
      <AuthFrame title="Checking invitation" subtitle="Loading your account session.">
        <div className="auth-loading">
          <span className="spinner" />
          Please wait…
        </div>
      </AuthFrame>
    );
  if (status === 'anonymous')
    return (
      <AuthFrame
        title="Accept an invitation"
        subtitle="Sign in with the email address that received the invitation."
        footer={<Link to="/signup">Create an account</Link>}
      >
        <Alert tone="info">After you sign in, return to this invitation link to accept it.</Alert>
        <Link
          className="button button-primary button-full"
          to="/login"
          state={{ from: { pathname: `/invitations/accept?token=${encodeURIComponent(token)}` } }}
        >
          Sign in to continue
        </Link>
      </AuthFrame>
    );
  return (
    <AuthFrame
      title="Join your team"
      subtitle="Accept the organization invitation linked to this email address."
    >
      {error && <Alert>{error}</Alert>}
      <Button fullWidth disabled={busy} onClick={() => void accept()}>
        {busy ? 'Accepting invitation…' : 'Accept invitation'}
      </Button>
    </AuthFrame>
  );
}
