import { useEffect, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  changePasswordBodySchema,
  createInvitationBodySchema,
  createWorkspaceBodySchema,
  updateMemberBodySchema,
  updateOrgBodySchema,
  updateProfileBodySchema,
} from '@flowforge/shared';
import type { InvitationDto, MemberDto, OrgDto, WorkspaceDto } from '@flowforge/shared';
import { useAuth } from '../auth/AuthProvider';
import { useOrganization } from '../auth/OrganizationProvider';
import { Alert, Button, PageHeader, Spinner, TextField } from '../components/ui';
import { errorMessage } from '../lib/api';

function RolePill({ role }: { role: string }) {
  return <span className={`role-pill role-${role}`}>{role}</span>;
}

export function OrganizationSettingsPage() {
  const { request, me } = useAuth();
  const { organization } = useOrganization();
  const organizationId = organization?.orgId;
  const organizationRole = organization?.role;
  const [org, setOrg] = useState<OrgDto | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceDto[]>([]);
  const [members, setMembers] = useState<MemberDto[]>([]);
  const [invitations, setInvitations] = useState<InvitationDto[]>([]);
  const [orgName, setOrgName] = useState('');
  const [workspaceName, setWorkspaceName] = useState('');
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<'developer' | 'viewer'>('developer');
  const [loadedOrgId, setLoadedOrgId] = useState<string | null>(null);
  const [loadFailure, setLoadFailure] = useState<{ orgId: string; message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const isAdmin = organization?.role === 'admin';
  const loading = Boolean(
    organizationId && loadedOrgId !== organizationId && loadFailure?.orgId !== organizationId,
  );
  const displayedError =
    error ?? (loadFailure && loadFailure.orgId === organizationId ? loadFailure.message : null);

  useEffect(() => {
    if (!organizationId || !organizationRole) return;
    let active = true;
    const orgId = organizationId;
    const invitationRequest =
      organizationRole === 'admin'
        ? request<{ items: InvitationDto[] }>(`/orgs/${orgId}/invitations`)
        : Promise.resolve<{ items: InvitationDto[] }>({ items: [] });
    Promise.all([
      request<OrgDto>(`/orgs/${orgId}`),
      request<{ items: WorkspaceDto[] }>(`/orgs/${orgId}/workspaces`),
      request<{ items: MemberDto[] }>(`/orgs/${orgId}/members`),
      invitationRequest,
    ])
      .then(([orgResult, workspaceResult, memberResult, inviteResult]) => {
        if (!active) return;
        setOrg(orgResult);
        setOrgName(orgResult.name);
        setWorkspaces(workspaceResult.items);
        setMembers(memberResult.items);
        setInvitations(inviteResult.items);
        setLoadFailure(null);
        setLoadedOrgId(orgId);
      })
      .catch((requestError: unknown) => {
        if (active)
          setLoadFailure({
            orgId,
            message: errorMessage(requestError, 'Could not load organization settings.'),
          });
      });
    return () => {
      active = false;
    };
  }, [organizationId, organizationRole, request]);

  async function saveOrganization(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!organization) return;
    const parsed = updateOrgBodySchema.safeParse({ name: orgName });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Enter a valid organization name.');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await request<OrgDto>(`/orgs/${organization.orgId}`, {
        method: 'PATCH',
        body: JSON.stringify(parsed.data),
      });
      setOrg(result);
      setNotice('Organization name updated.');
    } catch (requestError) {
      setError(errorMessage(requestError));
    } finally {
      setBusy(false);
    }
  }

  async function createWorkspace(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!organization) return;
    const parsed = createWorkspaceBodySchema.safeParse({ name: workspaceName });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Enter a valid workspace name.');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const workspace = await request<WorkspaceDto>(`/orgs/${organization.orgId}/workspaces`, {
        method: 'POST',
        body: JSON.stringify(parsed.data),
      });
      setWorkspaces((current) => [...current, workspace]);
      setWorkspaceName('');
      setNotice('Workspace created.');
    } catch (requestError) {
      setError(errorMessage(requestError));
    } finally {
      setBusy(false);
    }
  }

  async function sendInvitation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!organization) return;
    const parsed = createInvitationBodySchema.safeParse({ email: inviteEmail, role: inviteRole });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Enter a valid email address.');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const invitation = await request<InvitationDto>(`/orgs/${organization.orgId}/invitations`, {
        method: 'POST',
        body: JSON.stringify(parsed.data),
      });
      setInvitations((current) => [
        invitation,
        ...current.filter((item) => item.email !== invitation.email),
      ]);
      setInviteEmail('');
      setNotice('Invitation sent.');
    } catch (requestError) {
      setError(errorMessage(requestError));
    } finally {
      setBusy(false);
    }
  }

  async function revokeInvitation(invitationId: string) {
    if (!organization) return;
    setBusy(true);
    setError(null);
    try {
      await request<void>(`/orgs/${organization.orgId}/invitations/${invitationId}`, {
        method: 'DELETE',
      });
      setInvitations((current) => current.filter((item) => item.id !== invitationId));
      setNotice('Invitation revoked.');
    } catch (requestError) {
      setError(errorMessage(requestError));
    } finally {
      setBusy(false);
    }
  }

  async function changeMemberRole(userId: string, role: 'admin' | 'developer' | 'viewer') {
    if (!organization) return;
    const parsed = updateMemberBodySchema.safeParse({ role });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Choose a valid organization role.');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await request<void>(`/orgs/${organization.orgId}/members/${userId}`, {
        method: 'PATCH',
        body: JSON.stringify(parsed.data),
      });
      setMembers((current) =>
        current.map((member) => (member.userId === userId ? { ...member, role } : member)),
      );
      setNotice('Member role updated.');
    } catch (requestError) {
      setError(errorMessage(requestError));
    } finally {
      setBusy(false);
    }
  }

  if (!organization)
    return (
      <>
        <PageHeader
          eyebrow="SETTINGS"
          title="Organization settings"
          description="Select or create an organization to manage its workspaces and members."
        />
        <div className="workspace-prompt">
          <div>
            <h2>No organization selected</h2>
            <p>Organization settings are scoped to a real membership.</p>
          </div>
          <Link to="/organizations" className="button button-primary">
            Choose organization
          </Link>
        </div>
      </>
    );

  return (
    <>
      <PageHeader
        eyebrow="SETTINGS"
        title="Organization settings"
        description="Manage workspace details, workspaces, and member access."
        action={<RolePill role={organization.role} />}
      />
      {displayedError && <Alert>{displayedError}</Alert>}
      {notice && <Alert tone="success">{notice}</Alert>}
      {loading ? (
        <div className="settings-loading">
          <Spinner label="Loading organization settings" />
        </div>
      ) : (
        <div className="settings-layout">
          <nav className="settings-nav" aria-label="Settings sections">
            <a className="settings-nav-active" href="#organization">
              Organization
            </a>
            <a href="#workspaces">Workspaces</a>
            <a href="#members">Members</a>
          </nav>
          <div className="settings-sections">
            <section className="settings-section" id="organization">
              <div className="settings-section-heading">
                <div>
                  <h2>Organization details</h2>
                  <p>Basic information for this team space.</p>
                </div>
                <span className="settings-org-slug">{org?.slug}</span>
              </div>
              <form className="settings-form settings-form-inline" onSubmit={saveOrganization}>
                <TextField
                  label="Organization name"
                  name="org-name"
                  value={orgName}
                  onChange={(event) => setOrgName(event.target.value)}
                  disabled={!isAdmin}
                  required
                />
                {isAdmin && (
                  <Button
                    type="submit"
                    variant="secondary"
                    disabled={busy || orgName === org?.name}
                  >
                    Save changes
                  </Button>
                )}
                {!isAdmin && (
                  <span className="field-hint">
                    Only organization admins can rename this space.
                  </span>
                )}
              </form>
            </section>

            <section className="settings-section" id="workspaces">
              <div className="settings-section-heading">
                <div>
                  <h2>Workspaces</h2>
                  <p>Separate projects and teams inside your organization.</p>
                </div>
                <span className="count-label">
                  {workspaces.length} {workspaces.length === 1 ? 'workspace' : 'workspaces'}
                </span>
              </div>
              <div className="settings-table">
                {workspaces.map((workspace) => (
                  <div className="settings-row" key={workspace.id}>
                    <span className="workspace-glyph">⌘</span>
                    <div className="settings-row-main">
                      <strong>{workspace.name}</strong>
                      <small>{workspace.slug}</small>
                    </div>
                    <span className="row-muted">
                      {new Date(workspace.createdAt).toLocaleDateString()}
                    </span>
                  </div>
                ))}
              </div>
              {isAdmin && (
                <form className="inline-create-form" onSubmit={createWorkspace}>
                  <TextField
                    label="New workspace"
                    name="workspace-name"
                    placeholder="e.g. Platform team"
                    value={workspaceName}
                    onChange={(event) => setWorkspaceName(event.target.value)}
                    required
                  />
                  <Button variant="secondary" type="submit" disabled={busy}>
                    Add workspace
                  </Button>
                </form>
              )}
            </section>

            <section className="settings-section" id="members">
              <div className="settings-section-heading">
                <div>
                  <h2>Members</h2>
                  <p>Access follows the role assigned to each person.</p>
                </div>
                <span className="count-label">
                  {members.length} {members.length === 1 ? 'member' : 'members'}
                </span>
              </div>
              <div className="settings-table">
                {members.map((member) => (
                  <div className="member-row" key={member.userId}>
                    <span className="user-avatar member-avatar">
                      {member.name.slice(0, 1).toUpperCase()}
                    </span>
                    <div className="settings-row-main">
                      <strong>
                        {member.name}
                        {member.userId === me?.user.id ? ' (you)' : ''}
                      </strong>
                      <small>{member.email}</small>
                    </div>
                    {isAdmin && member.userId !== me?.user.id ? (
                      <select
                        className="member-role-select"
                        aria-label={`Role for ${member.name}`}
                        value={member.role}
                        onChange={(event) =>
                          void changeMemberRole(
                            member.userId,
                            event.target.value as 'admin' | 'developer' | 'viewer',
                          )
                        }
                        disabled={busy}
                      >
                        <option value="admin">Admin</option>
                        <option value="developer">Developer</option>
                        <option value="viewer">Viewer</option>
                      </select>
                    ) : (
                      <RolePill role={member.role} />
                    )}
                  </div>
                ))}
              </div>
              {isAdmin && (
                <div className="invitation-block">
                  <div className="settings-subheading">
                    <h3>Invite a teammate</h3>
                    <p>They’ll receive a secure, single use invitation link.</p>
                  </div>
                  {!me?.user.emailVerified && (
                    <Alert tone="info">
                      Verify your email before sending organization invitations.
                    </Alert>
                  )}
                  <form className="invite-form" onSubmit={sendInvitation}>
                    <TextField
                      label="Email address"
                      name="invite-email"
                      type="email"
                      autoComplete="email"
                      value={inviteEmail}
                      onChange={(event) => setInviteEmail(event.target.value)}
                      required
                      disabled={!me?.user.emailVerified}
                    />
                    <div className="field">
                      <label htmlFor="invite-role">Role</label>
                      <select
                        id="invite-role"
                        className="text-input"
                        value={inviteRole}
                        onChange={(event) =>
                          setInviteRole(event.target.value as 'developer' | 'viewer')
                        }
                        disabled={!me?.user.emailVerified}
                      >
                        <option value="developer">Developer</option>
                        <option value="viewer">Viewer</option>
                      </select>
                    </div>
                    <Button
                      type="submit"
                      variant="secondary"
                      disabled={busy || !me?.user.emailVerified}
                    >
                      Send invite
                    </Button>
                  </form>
                  {invitations.length > 0 && (
                    <div className="invitation-list">
                      <h4>Pending invitations</h4>
                      {invitations.map((invitation) => (
                        <div className="invitation-row" key={invitation.id}>
                          <span>{invitation.email}</span>
                          <RolePill role={invitation.role} />
                          <span className="row-muted">
                            Expires {new Date(invitation.expiresAt).toLocaleDateString()}
                          </span>
                          <button
                            className="text-button"
                            type="button"
                            onClick={() => void revokeInvitation(invitation.id)}
                            disabled={busy}
                          >
                            Revoke
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </section>
          </div>
        </div>
      )}
    </>
  );
}

export function ProfilePage() {
  const { me, user, request, refreshMe } = useAuth();
  const [search] = useSearchParams();
  const linked = search.get('linked');
  const [name, setName] = useState(user?.name ?? '');
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState(linked ? `${linked} account connected.` : null);
  const identities = me?.identities ?? [];
  const identityFor = (provider: 'google' | 'github') =>
    identities.find((identity) => identity.provider === provider);

  async function saveName(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    const parsed = updateProfileBodySchema.safeParse({ name });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Enter a valid name.');
      return;
    }
    setBusy(true);
    try {
      await request('/me', { method: 'PATCH', body: JSON.stringify(parsed.data) });
      await refreshMe();
      setNotice('Profile updated.');
    } catch (requestError) {
      setError(errorMessage(requestError));
    } finally {
      setBusy(false);
    }
  }

  async function changePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    if (newPassword !== confirmation) {
      setError('Passwords do not match.');
      return;
    }
    const parsed = changePasswordBodySchema.safeParse({
      currentPassword: user?.hasPassword ? currentPassword : undefined,
      newPassword,
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Check your password.');
      return;
    }
    setBusy(true);
    try {
      await request<void>('/me/password', { method: 'POST', body: JSON.stringify(parsed.data) });
      setCurrentPassword('');
      setNewPassword('');
      setConfirmation('');
      setNotice('Password updated.');
    } catch (requestError) {
      setError(errorMessage(requestError));
    } finally {
      setBusy(false);
    }
  }

  async function resendVerification() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await request<void>('/auth/verify-email/resend', { method: 'POST' });
      setNotice('If verification is still needed, a fresh link has been sent.');
    } catch (requestError) {
      setError(errorMessage(requestError));
    } finally {
      setBusy(false);
    }
  }

  async function manageIdentity(provider: 'google' | 'github') {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (identityFor(provider)) {
        await request<void>(`/me/identities/${provider}`, { method: 'DELETE' });
        await refreshMe();
        setNotice(`${provider === 'google' ? 'Google' : 'GitHub'} account disconnected.`);
        setBusy(false);
      } else {
        const result = await request<{ url: string }>(`/auth/oauth/${provider}/link`, {
          method: 'POST',
        });
        window.location.assign(result.url);
      }
    } catch (requestError) {
      setError(errorMessage(requestError));
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader
        eyebrow="ACCOUNT"
        title="Profile & sign-in"
        description="Manage your personal details and the ways you access FlowForge."
      />
      {error && <Alert>{error}</Alert>}
      {notice && <Alert tone="success">{notice}</Alert>}
      <div className="profile-layout">
        <div className="profile-main">
          <section className="settings-section profile-section">
            <div className="profile-summary">
              <span className="profile-avatar">{user?.name.slice(0, 1).toUpperCase() ?? 'U'}</span>
              <div>
                <h2>{user?.name}</h2>
                <p>{user?.email}</p>
              </div>
              <span className={`verification-pill${user?.emailVerified ? ' verified' : ''}`}>
                {user?.emailVerified ? 'Email verified' : 'Email not verified'}
              </span>
            </div>
            {!user?.emailVerified && (
              <div className="verify-inline">
                <p>Verify your email to create organizations and send invitations.</p>
                <Button
                  variant="secondary"
                  onClick={() => void resendVerification()}
                  disabled={busy}
                >
                  Resend verification link
                </Button>
              </div>
            )}
            <form className="settings-form" onSubmit={saveName}>
              <TextField
                label="Full name"
                name="profile-name"
                autoComplete="name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                required
              />
              <div className="profile-email-field">
                <label>Email address</label>
                <div className="read-only-field">
                  {user?.email}
                  <span>Managed by sign-in identity</span>
                </div>
              </div>
              <div>
                <Button type="submit" variant="secondary" disabled={busy || name === user?.name}>
                  Save profile
                </Button>
              </div>
            </form>
          </section>

          <section className="settings-section profile-section">
            <div className="settings-section-heading">
              <div>
                <h2>Connected sign-in methods</h2>
                <p>Link a provider for faster sign-in. Your existing account stays the same.</p>
              </div>
            </div>
            <div className="identity-list">
              {(['google', 'github'] as const).map((provider) => {
                const identity = identityFor(provider);
                return (
                  <div className="identity-row" key={provider}>
                    <span className={`identity-icon identity-${provider}`}>
                      {provider === 'google' ? 'G' : 'GH'}
                    </span>
                    <div className="identity-meta">
                      <strong>{provider === 'google' ? 'Google' : 'GitHub'}</strong>
                      <small>
                        {identity ? (identity.email ?? 'Connected account') : 'Not connected'}
                      </small>
                    </div>
                    <span className={`identity-status${identity ? ' identity-connected' : ''}`}>
                      {identity ? 'Connected' : 'Not connected'}
                    </span>
                    <Button
                      variant="secondary"
                      onClick={() => void manageIdentity(provider)}
                      disabled={busy}
                    >
                      {identity ? 'Disconnect' : 'Connect'}
                    </Button>
                  </div>
                );
              })}
            </div>
            <p className="settings-footnote">
              You must keep at least one sign-in method connected. OAuth availability depends on
              server configuration.
            </p>
          </section>

          <section className="settings-section profile-section">
            <div className="settings-section-heading">
              <div>
                <h2>Password</h2>
                <p>Use a unique password with at least 12 characters.</p>
              </div>
            </div>
            <form className="settings-form password-settings-form" onSubmit={changePassword}>
              {user?.hasPassword && (
                <TextField
                  label="Current password"
                  name="current-password"
                  type="password"
                  autoComplete="current-password"
                  value={currentPassword}
                  onChange={(event) => setCurrentPassword(event.target.value)}
                  required
                />
              )}
              <TextField
                label="New password"
                name="new-password"
                type="password"
                autoComplete="new-password"
                value={newPassword}
                onChange={(event) => setNewPassword(event.target.value)}
                required
              />
              <TextField
                label="Confirm new password"
                name="confirm-password"
                type="password"
                autoComplete="new-password"
                value={confirmation}
                onChange={(event) => setConfirmation(event.target.value)}
                required
              />
              <div>
                <Button type="submit" variant="secondary" disabled={busy}>
                  Update password
                </Button>
              </div>
            </form>
          </section>
        </div>
        <aside className="profile-aside">
          <div className="profile-aside-card">
            <p className="eyebrow">YOUR MEMBERSHIPS</p>
            <h3>Organizations</h3>
            {me?.memberships.length ? (
              me.memberships.map((membership) => (
                <div className="profile-org-row" key={membership.orgId}>
                  <span className="organization-mark">
                    {membership.orgName.slice(0, 1).toUpperCase()}
                  </span>
                  <span>
                    <strong>{membership.orgName}</strong>
                    <small>{membership.role}</small>
                  </span>
                </div>
              ))
            ) : (
              <p className="profile-empty">You haven’t joined an organization yet.</p>
            )}
            <Link to="/organizations" className="text-link">
              Choose organization <span aria-hidden="true">→</span>
            </Link>
          </div>
          <div className="profile-aside-card account-note">
            <strong>Account security</strong>
            <p>
              Access tokens are held only in memory. Provider sessions use secure, httpOnly cookies.
            </p>
          </div>
        </aside>
      </div>
    </>
  );
}
