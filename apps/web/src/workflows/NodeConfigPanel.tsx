import { Cross2Icon, TrashIcon } from '@radix-ui/react-icons';
import { Button } from '../components/ui';
import { NODE_META, type FlowNode } from './model';
import { NodeTypeConfig } from './NodeTypeConfig';
import { NumberInput, TextInput } from './configFields';

type Props = {
  node: FlowNode | null;
  workflowId: string;
  orgId: string;
  canManageWebhook: boolean;
  canRotateWebhook: boolean;
  readOnly: boolean;
  onClose: () => void;
  onUpdate: (nodeId: string, patch: Partial<FlowNode['data']>) => void;
  onDelete: (nodeId: string) => void;
  onInvalid: (nodeId: string, field: string, invalid: boolean) => void;
};

export function NodeConfigPanel({
  node,
  workflowId,
  orgId,
  canManageWebhook,
  canRotateWebhook,
  readOnly,
  onClose,
  onUpdate,
  onDelete,
  onInvalid,
}: Props) {
  if (!node)
    return (
      <aside className="workflow-config-panel workflow-config-empty">
        <span className="workflow-config-empty-icon">⌘</span>
        <h2>Configure a node</h2>
        <p>Select a node on the canvas to edit its properties.</p>
      </aside>
    );
  const { data } = node;
  const retryable = data.nodeType === 'action.http' || data.nodeType === 'ai.agent';
  return (
    <aside className="workflow-config-panel" aria-label={`${data.name} configuration`}>
      <div className="workflow-config-panel-head">
        <div>
          <span className="eyebrow">NODE SETTINGS</span>
          <h2>{NODE_META[data.nodeType].title}</h2>
        </div>
        <button
          className="workflow-icon-button"
          type="button"
          onClick={onClose}
          aria-label="Close configuration"
        >
          <Cross2Icon />
        </button>
      </div>
      <div className="workflow-config-scroll">
        <fieldset className="workflow-config-fields" disabled={readOnly}>
          <TextInput
            label="Node name"
            value={data.name}
            onChange={(value) => onUpdate(node.id, { name: value })}
          />
          <NodeTypeConfig
            key={node.id}
            node={node}
            workflowId={workflowId}
            orgId={orgId}
            canManageWebhook={canManageWebhook}
            canRotateWebhook={canRotateWebhook}
            onChange={(config) => onUpdate(node.id, { config })}
            onInvalid={(field, invalid) => onInvalid(node.id, field, invalid)}
          />
          {retryable && (
            <section className="workflow-config-repeat">
              <header>
                <h3>Reliability</h3>
              </header>
              <NumberInput
                label="Maximum attempts"
                value={data.retry?.maxAttempts ?? 3}
                min={1}
                max={5}
                onChange={(maxAttempts) =>
                  onUpdate(node.id, {
                    retry: { maxAttempts, backoffMs: data.retry?.backoffMs ?? 2000 },
                  })
                }
              />
              <NumberInput
                label="Initial retry delay (ms)"
                value={data.retry?.backoffMs ?? 2000}
                min={100}
                max={600_000}
                step={100}
                onChange={(backoffMs) =>
                  onUpdate(node.id, {
                    retry: { maxAttempts: data.retry?.maxAttempts ?? 3, backoffMs },
                  })
                }
              />
              <NumberInput
                label="Timeout (ms)"
                value={data.timeoutMs ?? (data.nodeType === 'ai.agent' ? 120_000 : 30_000)}
                min={1000}
                max={data.nodeType === 'ai.agent' ? 900_000 : 120_000}
                step={1000}
                onChange={(timeoutMs) => onUpdate(node.id, { timeoutMs })}
              />
            </section>
          )}
        </fieldset>
      </div>
      {!readOnly && (
        <footer className="workflow-config-footer">
          <Button
            variant="danger"
            type="button"
            leading={<TrashIcon />}
            onClick={() => onDelete(node.id)}
          >
            Delete node
          </Button>
        </footer>
      )}
    </aside>
  );
}
