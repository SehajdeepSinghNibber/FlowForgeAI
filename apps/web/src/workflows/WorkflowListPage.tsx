import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { WorkflowSummaryDto, WorkspaceDto } from '@flowforge/shared';
import { useAuth } from '../auth/AuthProvider';
import { useOrganization } from '../auth/OrganizationProvider';
import { Alert, Button, PageHeader, Spinner } from '../components/ui';
import { errorMessage } from '../lib/api';

type WorkflowPage = { items: WorkflowSummaryDto[]; nextCursor: string | null };

export function WorkflowListPage() {
  const { request } = useAuth();
  const { organization } = useOrganization();
  const [items, setItems] = useState<WorkflowSummaryDto[]>([]);
  const [workspaces, setWorkspaces] = useState<WorkspaceDto[]>([]);
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState<string | null>(null);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadVersion, setLoadVersion] = useState(0);
  const canEdit = organization?.role !== 'viewer';

  const organizationId = organization?.orgId;
  const requestKey = JSON.stringify([organizationId, query, loadVersion]);
  const loading = loadedKey !== requestKey;

  useEffect(() => {
    if (!organizationId) return;
    let active = true;
    const params = new URLSearchParams({ limit: '30' });
    if (query) params.set('search', query);
    void Promise.all([
      request<WorkflowPage>(`/orgs/${organizationId}/workflows?${params}`),
      request<{ items: WorkspaceDto[] }>(`/orgs/${organizationId}/workspaces`),
    ])
      .then(([page, workspacePage]) => {
        if (!active) return;
        setItems(page.items);
        setCursor(page.nextCursor);
        setWorkspaces(workspacePage.items);
        setError(null);
      })
      .catch((loadError: unknown) => {
        if (active) setError(errorMessage(loadError, 'Could not load workflows.'));
      })
      .finally(() => {
        if (active) setLoadedKey(requestKey);
      });
    return () => {
      active = false;
    };
  }, [organizationId, request, query, requestKey]);

  const fetchMore = useCallback(
    async (pageCursor: string) => {
      if (!organizationId) return;
      try {
        const params = new URLSearchParams({ limit: '30' });
        if (query) params.set('search', query);
        params.set('cursor', pageCursor);
        const page = await request<WorkflowPage>(`/orgs/${organizationId}/workflows?${params}`);
        setItems((current) => [...current, ...page.items]);
        setCursor(page.nextCursor);
        setError(null);
      } catch (loadError) {
        setError(errorMessage(loadError, 'Could not load workflows.'));
      } finally {
        setLoadingMore(false);
      }
    },
    [organizationId, request, query],
  );

  const workspaceNames = new Map(workspaces.map((workspace) => [workspace.id, workspace.name]));
  return (
    <div className="workflow-list-page">
      <PageHeader
        eyebrow="AUTOMATION"
        title="Workflows"
        description="Design, validate, and publish automations for your organization."
        action={
          canEdit ? (
            <Link to="/app/workflows/new" className="button button-primary">
              Create workflow
            </Link>
          ) : undefined
        }
      />
      <form
        className="workflow-list-toolbar"
        onSubmit={(event) => {
          event.preventDefault();
          setError(null);
          setCursor(null);
          setQuery(search.trim());
        }}
      >
        <label className="workflow-search">
          <span className="sr-only">Search workflows</span>
          <input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search workflows"
          />
        </label>
        <Button type="submit" variant="secondary">
          Search
        </Button>
      </form>
      {error && (
        <div className="workflow-list-error">
          <Alert>{error}</Alert>
          <Button
            variant="secondary"
            onClick={() => {
              setError(null);
              setLoadVersion((value) => value + 1);
            }}
          >
            Retry
          </Button>
        </div>
      )}
      {loading ? (
        <div className="workflow-state">
          <Spinner label="Loading workflows" />
        </div>
      ) : !error && items.length === 0 ? (
        <div className="workflow-empty-state">
          <span className="workflow-empty-mark" aria-hidden="true">
            ↗
          </span>
          <h2>{query ? 'No workflows match your search' : 'No workflows yet'}</h2>
          <p>
            {query
              ? 'Try a different name or clear your search.'
              : 'Create your first workflow to map out a process, connect steps, and validate it before publishing.'}
          </p>
          {!query && canEdit && (
            <Link className="button button-primary" to="/app/workflows/new">
              Create your first workflow
            </Link>
          )}
        </div>
      ) : (
        !error && (
          <>
            <div className="workflow-table-wrap">
              <table className="workflow-table">
                <thead>
                  <tr>
                    <th>Workflow</th>
                    <th>Workspace</th>
                    <th>Status</th>
                    <th>Version</th>
                    <th>Updated</th>
                    <th>
                      <span className="sr-only">Open</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((workflow) => (
                    <tr key={workflow.id}>
                      <td>
                        <Link className="workflow-row-name" to={`/app/workflows/${workflow.id}`}>
                          {workflow.name}
                        </Link>
                        <span className="workflow-row-description">
                          {workflow.description || 'No description'}
                        </span>
                      </td>
                      <td>{workspaceNames.get(workflow.workspaceId) ?? 'Workspace'}</td>
                      <td>
                        <span
                          className={`workflow-list-status${workflow.isActive ? ' is-active' : ''}`}
                        >
                          <i />
                          {workflow.isActive ? 'Active' : 'Draft'}
                        </span>
                      </td>
                      <td>
                        {workflow.latestVersion ? `v${workflow.latestVersion}` : 'Not published'}
                      </td>
                      <td>
                        <time dateTime={workflow.updatedAt}>
                          {new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(
                            new Date(workflow.updatedAt),
                          )}
                        </time>
                      </td>
                      <td>
                        <Link
                          className="workflow-open-link"
                          to={`/app/workflows/${workflow.id}`}
                          aria-label={`Open ${workflow.name}`}
                        >
                          Open <span aria-hidden="true">→</span>
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {cursor && (
              <div className="workflow-load-more">
                <Button
                  variant="secondary"
                  disabled={loadingMore}
                  onClick={() => {
                    setLoadingMore(true);
                    void fetchMore(cursor);
                  }}
                >
                  {loadingMore ? 'Loading…' : 'Load more workflows'}
                </Button>
              </div>
            )}
          </>
        )
      )}
    </div>
  );
}
