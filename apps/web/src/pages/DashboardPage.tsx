import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowRightIcon,
  BarChartIcon,
  CheckCircledIcon,
  ClockIcon,
  LayersIcon,
  TokensIcon,
} from '@radix-ui/react-icons';
import type { OrgDto, WorkspaceDto } from '@flowforge/shared';
import { useAuth } from '../auth/AuthProvider';
import { useOrganization } from '../auth/OrganizationProvider';
import { Alert, PageHeader, Spinner } from '../components/ui';
import { errorMessage } from '../lib/api';

export function DashboardPage() {
  const { request } = useAuth();
  const { organization } = useOrganization();
  const organizationId = organization?.orgId;
  const [loaded, setLoaded] = useState<{
    orgId: string;
    organization: OrgDto;
    workspaces: WorkspaceDto[];
  } | null>(null);
  const [loadFailure, setLoadFailure] = useState<{ orgId: string; message: string } | null>(null);
  const current = loaded?.orgId === organizationId ? loaded : null;
  const loading = Boolean(organizationId && !current && loadFailure?.orgId !== organizationId);
  const error = loadFailure && loadFailure.orgId === organizationId ? loadFailure.message : null;

  useEffect(() => {
    if (!organizationId) return;
    let active = true;
    const orgId = organizationId;
    Promise.all([
      request<OrgDto>(`/orgs/${orgId}`),
      request<{ items: WorkspaceDto[] }>(`/orgs/${orgId}/workspaces`),
    ])
      .then(([organizationData, workspaceData]) => {
        if (active)
          setLoaded({ orgId, organization: organizationData, workspaces: workspaceData.items });
      })
      .catch((requestError: unknown) => {
        if (active)
          setLoadFailure({
            orgId,
            message: errorMessage(requestError, 'Could not load your organization.'),
          });
      });
    return () => {
      active = false;
    };
  }, [organizationId, request]);

  return (
    <>
      <PageHeader
        eyebrow="OVERVIEW"
        title="Good work starts with a clear flow."
        description="Your team workspace, organized in one place."
        action={
          <Link to="/app/settings" className="text-link">
            Manage organization <ArrowRightIcon />
          </Link>
        }
      />
      {!organization && (
        <div className="workspace-prompt">
          <div>
            <h2>Set up your organization</h2>
            <p>Create or choose an organization to start working with your team.</p>
          </div>
          <Link className="button button-primary" to="/organizations">
            Choose organization <ArrowRightIcon />
          </Link>
        </div>
      )}
      {error && <Alert>{error}</Alert>}
      {organization && (
        <>
          <section className="dashboard-welcome">
            <div className="welcome-copy">
              <p className="eyebrow">{current?.organization.slug ?? organization.orgSlug}</p>
              <h2>{current?.organization.name ?? organization.orgName}</h2>
              <p>
                {loading
                  ? 'Loading organization details…'
                  : 'Your workspace is ready. Add teammates and begin shaping your first workflow.'}
              </p>
            </div>
            <div className="welcome-workspace">
              <span className="welcome-workspace-label">YOUR ROLE</span>
              <strong>{organization.role}</strong>
              <span className="welcome-workspace-note">Access is scoped to this organization</span>
            </div>
          </section>

          <section className="dashboard-section">
            <div className="dashboard-section-heading">
              <div>
                <p className="eyebrow">GETTING STARTED</p>
                <h2>Build your foundation</h2>
              </div>
              <span className="section-caption">A few useful next steps</span>
            </div>
            <div className="getting-started-list">
              <div className="getting-started-row">
                <span className="step-number step-done">
                  <CheckCircledIcon />
                </span>
                <div>
                  <strong>Set up your organization</strong>
                  <p>Organization membership is active and scoped.</p>
                </div>
                <span className="step-status">Complete</span>
              </div>
              <div className="getting-started-row">
                <span className="step-number">02</span>
                <div>
                  <strong>Invite your teammates</strong>
                  <p>Bring collaborators into your workspace with role based access.</p>
                </div>
                <Link to="/app/settings" className="inline-action">
                  Manage members <ArrowRightIcon />
                </Link>
              </div>
              <div className="getting-started-row">
                <span className="step-number">03</span>
                <div>
                  <strong>Design a workflow</strong>
                  <p>Workflow creation will open here when the workflow API is ready.</p>
                </div>
                <span className="step-status status-planned">In development</span>
              </div>
            </div>
          </section>

          <section className="dashboard-bottom-grid">
            <div className="dashboard-card workspace-card">
              <div className="card-heading">
                <div className="feature-icon">
                  <LayersIcon />
                </div>
                <div>
                  <h3>Workspaces</h3>
                  <p>Focused spaces inside your organization.</p>
                </div>
              </div>
              {loading ? (
                <Spinner label="Loading workspaces" />
              ) : (
                <div className="workspace-list">
                  {(current?.workspaces ?? []).map((workspace) => (
                    <div className="workspace-row" key={workspace.id}>
                      <span className="workspace-glyph">⌘</span>
                      <span>
                        <strong>{workspace.name}</strong>
                        <small>{workspace.slug}</small>
                      </span>
                      <span className="workspace-access">Available</span>
                    </div>
                  ))}
                </div>
              )}
              <Link to="/app/settings" className="card-link">
                Workspace settings <ArrowRightIcon />
              </Link>
            </div>
            <div className="dashboard-card modules-card">
              <div className="card-heading">
                <div className="feature-icon feature-icon-dark">
                  <TokensIcon />
                </div>
                <div>
                  <h3>Product areas</h3>
                  <p>One workspace for your automation stack.</p>
                </div>
              </div>
              <div className="module-link-list">
                <Link to="/app/workflows">
                  <LayersIcon />
                  <span>
                    <strong>Workflows</strong>
                    <small>Design, publish, and run</small>
                  </span>
                  <ArrowRightIcon />
                </Link>
                <Link to="/app/agents">
                  <TokensIcon />
                  <span>
                    <strong>Agents</strong>
                    <small>Configure AI behavior</small>
                  </span>
                  <ArrowRightIcon />
                </Link>
                <Link to="/app/usage">
                  <BarChartIcon />
                  <span>
                    <strong>Usage & billing</strong>
                    <small>Understand your consumption</small>
                  </span>
                  <ArrowRightIcon />
                </Link>
              </div>
            </div>
          </section>
          <p className="dashboard-note">
            <ClockIcon /> Workflow, agent, execution, and usage APIs are being delivered in upcoming
            development phases. This overview only shows organization data returned by the current
            API.
          </p>
        </>
      )}
    </>
  );
}
