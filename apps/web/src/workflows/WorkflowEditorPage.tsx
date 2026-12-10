import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  addEdge,
  ReactFlowProvider,
  useNodesState,
  useEdgesState,
  useReactFlow,
  type Connection,
} from '@xyflow/react';
import {
  type WorkflowDto,
  type WorkflowDraft,
  type WorkflowValidationDto,
  type WorkflowVersionSummaryDto,
  type WorkflowSettings,
  type NodeType,
} from '@flowforge/shared';
import { useAuth } from '../auth/AuthProvider';
import { useOrganization } from '../auth/OrganizationProvider';
import { Alert, Button, Spinner } from '../components/ui';
import { ApiError, errorMessage } from '../lib/api';
import { NodeConfigPanel } from './NodeConfigPanel';
import { NodeLibrary } from './NodeLibrary';
import { WorkflowCanvas } from './WorkflowCanvas';
import { ValidationResults } from './ValidationResults';
import {
  draftToFlowEdges,
  draftToFlowNodes,
  flowToDraft,
  makeFlowEdgeId,
  makeFlowNode,
  type FlowEdge,
  type FlowNode,
} from './model';

export function WorkflowEditorPage() {
  return (
    <ReactFlowProvider>
      <WorkflowEditor />
    </ReactFlowProvider>
  );
}

function WorkflowEditor() {
  const { workflowId = '' } = useParams();
  const { request } = useAuth();
  const { organization } = useOrganization();
  const { screenToFlowPosition } = useReactFlow<FlowNode, FlowEdge>();
  const [workflow, setWorkflow] = useState<WorkflowDto | null>(null);
  const [nodes, setNodes, onNodesChange] = useNodesState<FlowNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<FlowEdge>([]);
  const [settings, setSettings] = useState<WorkflowSettings | null>(null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [loadedWorkflowKey, setLoadedWorkflowKey] = useState<string | null>(null);
  const [busy, setBusy] = useState<
    'save' | 'validate' | 'publish' | 'activate' | 'deactivate' | null
  >(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [validation, setValidation] = useState<WorkflowValidationDto | null>(null);
  const [invalidJson, setInvalidJson] = useState<Record<string, boolean>>({});
  const organizationId = organization?.orgId;
  const workflowKey = JSON.stringify([organizationId, workflowId]);
  const onConnect = useCallback(
    (connection: Connection) =>
      setEdges((current) => {
        const edge: FlowEdge = {
          ...connection,
          id: makeFlowEdgeId(),
          type: 'smoothstep',
          label: connection.sourceHandle ?? undefined,
          markerEnd: { type: 'arrowclosed' },
        };
        return addEdge(edge, current) as FlowEdge[];
      }),
    [setEdges],
  );
  const canEdit = organization?.role !== 'viewer';
  const selectedNode = nodes.find((node) => node.id === selectedNodeId) ?? null;

  const removeNode = useCallback(
    (nodeId: string) => {
      setNodes((current) => current.filter((node) => node.id !== nodeId));
      setEdges((current) =>
        current.filter((edge) => edge.source !== nodeId && edge.target !== nodeId),
      );
      setSelectedNodeId((current) => (current === nodeId ? null : current));
      setInvalidJson((current) =>
        Object.fromEntries(
          Object.entries(current).filter(([key]) => !key.startsWith(`${nodeId}:`)),
        ),
      );
    },
    [setEdges, setNodes],
  );

  const onNodesDelete = useCallback(
    (deleted: FlowNode[]) => {
      const ids = new Set(deleted.map((node) => node.id));
      setEdges((current) =>
        current.filter((edge) => !ids.has(edge.source) && !ids.has(edge.target)),
      );
      setSelectedNodeId((current) => (current && ids.has(current) ? null : current));
      setInvalidJson((current) =>
        Object.fromEntries(
          Object.entries(current).filter(
            ([key]) => ![...ids].some((id) => key.startsWith(`${id}:`)),
          ),
        ),
      );
    },
    [setEdges],
  );

  useEffect(() => {
    if (!organizationId || !workflowId) return;
    let active = true;
    void request<WorkflowDto>(`/orgs/${organizationId}/workflows/${workflowId}`)
      .then((result) => {
        if (!active) return;
        setError(null);
        setNotice(null);
        setValidation(null);
        setWorkflow(result);
        setName(result.name);
        setDescription(result.description);
        setSettings(result.draft.settings);
        setNodes(draftToFlowNodes(result.draft, canEdit ? removeNode : undefined));
        setEdges(draftToFlowEdges(result.draft));
        setSelectedNodeId(null);
        setInvalidJson({});
        setLoadedWorkflowKey(workflowKey);
      })
      .catch((loadError: unknown) => {
        if (active) {
          setWorkflow(null);
          setError(errorMessage(loadError, 'Could not load this workflow.'));
          setLoadedWorkflowKey(workflowKey);
        }
      });
    return () => {
      active = false;
    };
  }, [organizationId, workflowId, workflowKey, request, removeNode, canEdit, setEdges, setNodes]);

  const loading = loadedWorkflowKey !== workflowKey;

  const currentDraft = useMemo(() => {
    if (!settings) return null;
    try {
      return flowToDraft(nodes, edges, settings);
    } catch {
      return null;
    }
  }, [nodes, edges, settings]);
  const dirty = Boolean(
    workflow &&
    (invalidFields(invalidJson) ||
      name !== workflow.name ||
      description !== workflow.description ||
      !currentDraft ||
      JSON.stringify(currentDraft) !== JSON.stringify(workflow.draft)),
  );

  function addNode(type: NodeType, position?: { x: number; y: number }) {
    if (!canEdit || !settings) return;
    const slot = nodes.length;
    const next = makeFlowNode(
      type,
      position ??
        screenToFlowPosition({
          x: window.innerWidth / 2 + ((slot % 3) - 1) * 250,
          y: window.innerHeight / 2 + Math.floor(slot / 3) * 150,
        }),
      slot,
    );
    next.data.onDelete = removeNode;
    setNodes((current) => [...current, next]);
    setSelectedNodeId(next.id);
  }

  const updateNode = useCallback(
    (nodeId: string, patch: Partial<FlowNode['data']>) => {
      setNodes((current) =>
        current.map((node) =>
          node.id === nodeId ? { ...node, data: { ...node.data, ...patch } } : node,
        ),
      );
    },
    [setNodes],
  );

  function updateInvalid(nodeId: string, field: string, invalid: boolean) {
    const key = `${nodeId}:${field}`;
    setInvalidJson((current) => {
      const next = { ...current };
      if (invalid) next[key] = true;
      else delete next[key];
      return next;
    });
  }

  function selectNode(nodeId: string) {
    if (selectedNodeId && selectedNodeId !== nodeId) {
      setInvalidJson((current) =>
        Object.fromEntries(
          Object.entries(current).filter(([key]) => !key.startsWith(`${selectedNodeId}:`)),
        ),
      );
    }
    setSelectedNodeId(nodeId);
  }

  function closeNodeConfig() {
    if (selectedNodeId) {
      setInvalidJson((current) =>
        Object.fromEntries(
          Object.entries(current).filter(([key]) => !key.startsWith(`${selectedNodeId}:`)),
        ),
      );
    }
    setSelectedNodeId(null);
  }

  function serializeDraft(): WorkflowDraft {
    if (invalidFields(invalidJson))
      throw new Error('Fix the JSON fields marked in red before saving or validating.');
    if (!settings) throw new Error('Workflow settings have not loaded.');
    return flowToDraft(nodes, edges, settings);
  }

  async function saveDraft() {
    if (!workflow || !organization) throw new Error('Workflow is not loaded.');
    const draft = serializeDraft();
    let current = workflow;
    if (name !== current.name || description !== current.description) {
      current = await request<WorkflowDto>(`/orgs/${organization.orgId}/workflows/${workflowId}`, {
        method: 'PATCH',
        body: JSON.stringify({ name, description }),
      });
      setWorkflow(current);
    }
    if (JSON.stringify(draft) !== JSON.stringify(current.draft)) {
      current = await request<WorkflowDto>(
        `/orgs/${organization.orgId}/workflows/${workflowId}/draft`,
        {
          method: 'PUT',
          body: JSON.stringify({ draft, expectedRevision: current.revision }),
        },
      );
      setWorkflow(current);
    }
    setNotice('Workflow saved.');
    setError(null);
    return current;
  }

  async function handleSave() {
    setBusy('save');
    setNotice(null);
    setError(null);
    try {
      await saveDraft();
    } catch (saveError) {
      setError(messageForError(saveError));
    } finally {
      setBusy(null);
    }
  }

  async function handleValidate() {
    if (!workflow || !organization) return;
    setBusy('validate');
    setNotice(null);
    setError(null);
    try {
      const draft = serializeDraft();
      const result = await request<WorkflowValidationDto>(
        `/orgs/${organization.orgId}/workflows/${workflowId}/validate`,
        { method: 'POST', body: JSON.stringify({ draft }) },
      );
      setValidation(result);
      setNotice(
        result.valid
          ? `Workflow is valid · ${result.stages?.length ?? 0} execution stages.`
          : 'Validation found issues to resolve.',
      );
    } catch (validateError) {
      setError(errorMessage(validateError, 'Workflow validation failed.'));
    } finally {
      setBusy(null);
    }
  }

  async function handlePublish() {
    if (!workflow || !organization) return;
    setBusy('publish');
    setError(null);
    setNotice(null);
    try {
      const current = await saveDraft();
      const draft = serializeDraft();
      const result = await request<WorkflowValidationDto>(
        `/orgs/${organization.orgId}/workflows/${workflowId}/validate`,
        { method: 'POST', body: JSON.stringify({ draft }) },
      );
      setValidation(result);
      if (!result.valid) {
        setNotice('Resolve validation issues before publishing.');
        return;
      }
      const version = await request<WorkflowVersionSummaryDto>(
        `/orgs/${organization.orgId}/workflows/${workflowId}/publish`,
        { method: 'POST', body: JSON.stringify({ expectedRevision: current.revision }) },
      );
      const fresh = await request<WorkflowDto>(
        `/orgs/${organization.orgId}/workflows/${workflowId}`,
      );
      setWorkflow(fresh);
      setNotice(`Published version ${version.version}. Activate it when you are ready.`);
    } catch (publishError) {
      setError(messageForError(publishError));
    } finally {
      setBusy(null);
    }
  }

  async function handleActivation(activate: boolean) {
    if (!workflow || !organization) return;
    setBusy(activate ? 'activate' : 'deactivate');
    setError(null);
    setNotice(null);
    try {
      if (dirty) await saveDraft();
      const result = await request<WorkflowDto>(
        `/orgs/${organization.orgId}/workflows/${workflowId}/${activate ? 'activate' : 'deactivate'}`,
        { method: 'POST', body: '{}' },
      );
      setWorkflow(result);
      setNotice(
        activate
          ? 'Workflow activated. This records the active version; triggers remain dormant until the execution engine is available.'
          : 'Workflow deactivated.',
      );
    } catch (activationError) {
      setError(messageForError(activationError));
    } finally {
      setBusy(null);
    }
  }

  if (loading)
    return (
      <div className="workflow-state workflow-editor-loading">
        <Spinner label="Loading workflow" />
      </div>
    );
  if (!workflow)
    return (
      <div className="workflow-editor-failure">
        <Link className="workflow-back-link" to="/app/workflows">
          ← All workflows
        </Link>
        <Alert>{error ?? 'This workflow could not be found.'}</Alert>
        <Button variant="secondary" onClick={() => window.location.reload()}>
          Retry
        </Button>
      </div>
    );

  return (
    <div className="workflow-editor-page">
      <header className="workflow-editor-header">
        <div className="workflow-editor-title-row">
          <Link className="workflow-back-link" to="/app/workflows" aria-label="Back to workflows">
            ← Workflows
          </Link>
          <input
            className="workflow-title-input"
            aria-label="Workflow name"
            value={name}
            maxLength={120}
            disabled={!canEdit}
            onChange={(event) => setName(event.target.value)}
          />
          <span className={`workflow-list-status${workflow.isActive ? ' is-active' : ''}`}>
            <i />
            {workflow.isActive
              ? 'Active'
              : workflow.latestVersion
                ? `Published v${workflow.latestVersion}`
                : 'Draft'}
          </span>
        </div>
        <input
          className="workflow-description-input"
          aria-label="Workflow description"
          value={description}
          maxLength={2000}
          disabled={!canEdit}
          placeholder="Add a short description…"
          onChange={(event) => setDescription(event.target.value)}
        />
        <div className="workflow-editor-actions">
          <span className="workflow-save-state">
            {dirty ? 'Unsaved changes' : `Revision ${workflow.revision}`}
          </span>
          <Button
            variant="secondary"
            type="button"
            onClick={() => void handleValidate()}
            disabled={Boolean(busy)}
          >
            {busy === 'validate' ? 'Validating…' : 'Validate'}
          </Button>
          <Button
            variant="secondary"
            type="button"
            onClick={() => void handleSave()}
            disabled={!canEdit || !dirty || Boolean(busy)}
          >
            {busy === 'save' ? 'Saving…' : 'Save'}
          </Button>
          <Button
            type="button"
            onClick={() => void handlePublish()}
            disabled={
              !canEdit ||
              (!dirty && workflow.latestVersion > 0 && !workflow.hasUnpublishedChanges) ||
              Boolean(busy)
            }
          >
            {busy === 'publish'
              ? 'Publishing…'
              : workflow.latestVersion
                ? 'Publish changes'
                : 'Publish'}
          </Button>
          {workflow.isActive ? (
            <Button
              variant="danger"
              type="button"
              onClick={() => void handleActivation(false)}
              disabled={!canEdit || Boolean(busy)}
            >
              {busy === 'deactivate' ? 'Deactivating…' : 'Deactivate'}
            </Button>
          ) : (
            <Button
              variant="secondary"
              type="button"
              onClick={() => void handleActivation(true)}
              disabled={!canEdit || workflow.latestVersion === 0 || dirty || Boolean(busy)}
            >
              {busy === 'activate' ? 'Activating…' : 'Activate'}
            </Button>
          )}
          <button
            className="button button-quiet workflow-run-button"
            type="button"
            disabled
            title="Manual execution will be available when the backend execution API ships"
          >
            Run now
          </button>
        </div>
        {workflow.isActive && workflow.hasUnpublishedChanges && (
          <p className="workflow-active-note">
            The active version is v{workflow.activeVersion}. Your draft contains unpublished
            changes.
          </p>
        )}
      </header>
      {error && (
        <div className="workflow-editor-message">
          <Alert>{error}</Alert>
          {isConflict(error) && (
            <Button variant="secondary" onClick={() => window.location.reload()}>
              Reload latest revision
            </Button>
          )}
        </div>
      )}
      {notice && (
        <div className="workflow-editor-notice" role="status">
          {notice}
        </div>
      )}
      {validation && <ValidationResults result={validation} />}
      {!canEdit && (
        <div className="workflow-editor-message">
          <Alert tone="info">You have viewer access. Workflow settings are read-only.</Alert>
        </div>
      )}
      <div className="workflow-builder-layout">
        <NodeLibrary readOnly={!canEdit} onAdd={(type) => addNode(type)} />
        <WorkflowCanvas
          nodes={nodes}
          edges={edges}
          readOnly={!canEdit}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onNodesDelete={onNodesDelete}
          onConnect={onConnect}
          onNodeClick={selectNode}
          onPaneClick={closeNodeConfig}
          onDropNode={addNode}
        />
        <NodeConfigPanel
          node={selectedNode}
          workflowId={workflowId}
          orgId={organization?.orgId ?? ''}
          canManageWebhook={canEdit}
          canRotateWebhook={organization?.role === 'admin'}
          readOnly={!canEdit}
          onClose={closeNodeConfig}
          onUpdate={updateNode}
          onDelete={removeNode}
          onInvalid={(nodeId, field, invalid) => updateInvalid(nodeId, field, invalid)}
        />
      </div>
      <footer className="workflow-editor-footer">
        Backend validation and execution remain authoritative. Manual execution is unavailable until
        the execution API is implemented.
      </footer>
    </div>
  );
}

function invalidFields(fields: Record<string, boolean>) {
  return Object.values(fields).some(Boolean);
}
function isConflict(message: string) {
  return (
    message.includes('changed since') || message.includes('revision') || message.includes('409')
  );
}
function messageForError(error: unknown) {
  if (error instanceof ApiError && error.status === 409)
    return 'This workflow changed on the server after you loaded it. Reload the latest revision before saving to avoid overwriting another edit.';
  return errorMessage(error);
}
