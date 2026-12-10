import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  createWorkflowBodySchema,
  emptyWorkflowDraft,
  type WorkflowDto,
  type WorkspaceDto,
} from '@flowforge/shared';
import { useAuth } from '../auth/AuthProvider';
import { useOrganization } from '../auth/OrganizationProvider';
import { Alert, Button, PageHeader, Spinner } from '../components/ui';
import { errorMessage } from '../lib/api';

export function WorkflowCreatePage() {
  const { request } = useAuth();
  const { organization } = useOrganization();
  const navigate = useNavigate();
  const [workspaces, setWorkspaces] = useState<WorkspaceDto[]>([]);
  const [workspaceId, setWorkspaceId] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!organization) return;
    let active = true;
    void request<{ items: WorkspaceDto[] }>(`/orgs/${organization.orgId}/workspaces`)
      .then(({ items }) => {
        if (active) {
          setWorkspaces(items);
          setWorkspaceId(items[0]?.id ?? '');
        }
      })
      .catch((loadError: unknown) => {
        if (active) setError(errorMessage(loadError, 'Could not load workspaces.'));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [organization, request]);

  async function createWorkflow(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!organization) return;
    const parsed = createWorkflowBodySchema.safeParse({
      workspaceId,
      name,
      description,
      draft: emptyWorkflowDraft(),
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Check the workflow details.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const workflow = await request<WorkflowDto>(`/orgs/${organization.orgId}/workflows`, {
        method: 'POST',
        body: JSON.stringify(parsed.data),
      });
      navigate(`/app/workflows/${workflow.id}`, { replace: true });
    } catch (createError) {
      setError(errorMessage(createError, 'Could not create this workflow.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="workflow-create-page">
      <Link className="workflow-back-link" to="/app/workflows">
        ← All workflows
      </Link>
      <PageHeader
        eyebrow="NEW WORKFLOW"
        title="Create a workflow"
        description="Choose where this workflow belongs. You can add nodes and configure its behavior next."
      />
      {error && <Alert>{error}</Alert>}
      {loading ? (
        <div className="workflow-state">
          <Spinner label="Loading workspaces" />
        </div>
      ) : workspaces.length === 0 ? (
        <div className="workflow-empty-state compact">
          <h2>No workspace available</h2>
          <p>Create a workspace in organization settings, then return to create a workflow.</p>
          <Link className="button button-secondary" to="/app/settings">
            Open organization settings
          </Link>
        </div>
      ) : (
        <form className="workflow-create-form" onSubmit={(event) => void createWorkflow(event)}>
          <label className="workflow-config-field">
            <span>Workflow name</span>
            <input
              value={name}
              onChange={(event) => setName(event.target.value)}
              required
              maxLength={120}
              placeholder="e.g. Weekly support summary"
              autoFocus
            />
          </label>
          <label className="workflow-config-field">
            <span>
              Description <small>Optional</small>
            </span>
            <textarea
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              rows={4}
              maxLength={2000}
              placeholder="What should this workflow do?"
            />
          </label>
          <label className="workflow-config-field">
            <span>Workspace</span>
            <select value={workspaceId} onChange={(event) => setWorkspaceId(event.target.value)}>
              {workspaces.map((workspace) => (
                <option value={workspace.id} key={workspace.id}>
                  {workspace.name}
                </option>
              ))}
            </select>
          </label>
          <div className="workflow-create-actions">
            <Button type="submit" disabled={busy}>
              {busy ? 'Creating…' : 'Create workflow'}
            </Button>
            <Link className="button button-quiet" to="/app/workflows">
              Cancel
            </Link>
          </div>
        </form>
      )}
    </div>
  );
}
