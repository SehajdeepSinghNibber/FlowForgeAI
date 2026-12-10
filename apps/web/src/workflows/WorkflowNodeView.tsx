import { Handle, Position, type NodeProps } from '@xyflow/react';
import { NODE_CONTRACTS } from '@flowforge/shared';
import { NODE_META, type FlowNode, type NodeExecutionStatus } from './model';

const statusLabels: Record<NodeExecutionStatus, string> = {
  pending: 'Pending',
  running: 'Running',
  completed: 'Completed',
  failed: 'Failed',
  skipped: 'Skipped',
  waiting_approval: 'Waiting for approval',
};

export function WorkflowNodeView({ id, data, selected }: NodeProps<FlowNode>) {
  const contract = NODE_CONTRACTS[data.nodeType];
  const meta = NODE_META[data.nodeType];
  return (
    <article className={`workflow-node${selected ? ' is-selected' : ''}`}>
      {contract.kind === 'step' && <Handle type="target" position={Position.Left} />}
      <header className="workflow-node-head">
        <span
          className={`workflow-node-mark mark-${meta.group.toLowerCase().replaceAll(' ', '-')}`}
        >
          {data.nodeType === 'action.http'
            ? 'HTTP'
            : (data.nodeType.split('.')[0] ?? 'WF').slice(0, 2).toUpperCase()}
        </span>
        <span className="workflow-node-kind">{meta.title}</span>
        {data.onDelete && (
          <button
            className="workflow-node-delete nodrag"
            type="button"
            aria-label={`Delete ${data.name}`}
            title="Delete node"
            onClick={(event) => {
              event.stopPropagation();
              data.onDelete?.(id);
            }}
          >
            ×
          </button>
        )}
      </header>
      <strong className="workflow-node-name">{data.name}</strong>
      <p className="workflow-node-summary">{nodeSummary(data.nodeType, data.config)}</p>
      {data.executionStatus && (
        <span className={`workflow-status status-${data.executionStatus}`}>
          <i aria-hidden="true" /> {statusLabels[data.executionStatus]}
        </span>
      )}
      {contract.handles === null && <Handle type="source" position={Position.Right} />}
      {contract.handles?.map((handle, index) => (
        <div className={`workflow-handle-row handle-${index}`} key={handle}>
          <span>{handle === 'true' ? 'True' : handle === 'false' ? 'False' : handle}</span>
          <Handle id={handle} type="source" position={Position.Right} />
        </div>
      ))}
    </article>
  );
}

function nodeSummary(type: FlowNode['data']['nodeType'], config: Record<string, unknown>) {
  if (type === 'action.http')
    return `${String(config.method ?? 'GET')} · ${String(config.url || 'Set request URL')}`;
  if (type === 'ai.agent') return String(config.prompt || 'Choose an agent and add a prompt');
  if (type === 'trigger.schedule') return String(config.cron || 'Set a schedule');
  if (type === 'logic.delay') return `${Math.round(Number(config.durationMs ?? 0) / 1000)} sec`;
  if (type === 'human.approval') return String(config.title || 'Set approval title');
  if (type === 'logic.condition')
    return `${Array.isArray(config.rules) ? config.rules.length : 0} rules · ${String(config.match ?? 'all')}`;
  return NODE_META[type].description;
}
