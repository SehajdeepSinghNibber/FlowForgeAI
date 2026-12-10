import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { createOrgBodySchema } from '@flowforge/shared';
import { useAuth } from '../auth/AuthProvider';
import { useOrganization } from '../auth/OrganizationProvider';
import { Button, TextField, Alert } from '../components/ui';
import { errorMessage } from '../lib/api';

export function OrganizationPage() {
  const { me, request, refreshMe } = useAuth();
  const { selectOrganization } = useOrganization();
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function createOrganization(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = createOrgBodySchema.safeParse({ name });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Enter an organization name.');
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const created = await request<{ id: string }>('/orgs', {
        method: 'POST',
        body: JSON.stringify(parsed.data),
      });
      await refreshMe();
      selectOrganization(created.id);
      navigate('/app/dashboard', { replace: true });
    } catch (requestError) {
      setError(errorMessage(requestError, 'Could not create this organization.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="onboarding-page">
      <header className="onboarding-header">
        <a href="/" className="brand-lockup">
          <span className="brand-mark">F</span>
          <span className="brand-name">
            FlowForge<span>AI</span>
          </span>
        </a>
        <span className="onboarding-email">
          Signed in as <strong>{me?.user.email}</strong>
        </span>
      </header>
      <section className="onboarding-content">
        <p className="eyebrow">YOUR TEAM SPACE</p>
        <h1>Choose an organization</h1>
        <p className="onboarding-description">
          Organizations keep your workflows, teammates, and integrations in one secure place.
        </p>

        {me?.memberships.length ? (
          <div className="organization-list">
            <h2>Your organizations</h2>
            {me.memberships.map((membership) => (
              <button
                key={membership.orgId}
                className="organization-option"
                onClick={() => {
                  selectOrganization(membership.orgId);
                  navigate('/app/dashboard');
                }}
              >
                <span className="organization-mark">
                  {membership.orgName.slice(0, 1).toUpperCase()}
                </span>
                <span className="organization-meta">
                  <strong>{membership.orgName}</strong>
                  <small>
                    {membership.orgSlug} · {membership.role}
                  </small>
                </span>
                <span className="organization-arrow" aria-hidden="true">
                  →
                </span>
              </button>
            ))}
          </div>
        ) : (
          <div className="first-org-note">
            <span className="first-org-count">01</span>
            <div>
              <strong>Create your first organization</strong>
              <p>You’ll become its admin and get a default workspace automatically.</p>
            </div>
          </div>
        )}

        {me?.user.emailVerified ? (
          <form className="organization-form" onSubmit={createOrganization}>
            {error && <Alert>{error}</Alert>}
            <TextField
              label="Organization name"
              name="organization"
              placeholder="e.g. Northstar Engineering"
              hint="Choose a name your team will recognize."
              value={name}
              onChange={(event) => setName(event.target.value)}
              required
            />
            <Button type="submit" disabled={busy}>
              {busy ? 'Creating…' : 'Create organization'}
            </Button>
          </form>
        ) : (
          <div className="verification-callout">
            <strong>Verify your email to create an organization</strong>
            <p>
              We need a verified address before creating team workspaces. You can resend the link
              from your profile after signing in.
            </p>
            <Button variant="secondary" onClick={() => navigate('/app/profile')}>
              Go to profile
            </Button>
          </div>
        )}
      </section>
      <footer className="onboarding-footer">
        Your organization is protected by role based access controls.
      </footer>
    </main>
  );
}
