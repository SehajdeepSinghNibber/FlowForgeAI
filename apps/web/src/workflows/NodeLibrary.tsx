import type { NodeType } from '@flowforge/shared';
import { NODE_META } from './model';

const categories = ['Triggers', 'Actions', 'Logic', 'Human review', 'Finish'];
const icons: Record<NodeType, string> = {
  'trigger.manual': '▶',
  'trigger.schedule': '◷',
  'trigger.webhook': '↗',
  'action.http': '↔',
  'ai.agent': '✳',
  'logic.condition': '◇',
  'logic.delay': 'Ⅱ',
  'human.approval': '✓',
  output: '↘',
};

export function NodeLibrary({
  onAdd,
  readOnly = false,
}: {
  onAdd: (type: NodeType) => void;
  readOnly?: boolean;
}) {
  return (
    <aside className="workflow-library" aria-label="Node library">
      <div className="workflow-panel-heading">
        <div>
          <span className="eyebrow">BUILD</span>
          <h2>Node library</h2>
        </div>
      </div>
      <p className="workflow-library-hint">
        {readOnly
          ? 'Viewer access · node types are read-only.'
          : 'Select a node to add it, or drag it onto the canvas.'}
      </p>
      {categories.map((category) => {
        const entries = (Object.keys(NODE_META) as NodeType[]).filter(
          (type) => NODE_META[type].group === category,
        );
        if (!entries.length) return null;
        return (
          <section className="workflow-library-group" key={category}>
            <h3>{category}</h3>
            {entries.map((type) => (
              <button
                className="workflow-library-item"
                key={type}
                type="button"
                draggable={!readOnly}
                disabled={readOnly}
                onClick={() => onAdd(type)}
                onDragStart={(event) => {
                  event.dataTransfer.setData('application/flowforge-node', type);
                  event.dataTransfer.effectAllowed = 'move';
                }}
                title={NODE_META[type].description}
              >
                <span className="workflow-library-icon" aria-hidden="true">
                  {icons[type]}
                </span>
                <span>{NODE_META[type].title}</span>
                <span className="workflow-library-plus" aria-hidden="true">
                  +
                </span>
              </button>
            ))}
          </section>
        );
      })}
      <div className="workflow-library-note">
        Connect nodes by dragging from an output handle to an input.
      </div>
      <NodeStatusLegend />
    </aside>
  );
}

export function NodeStatusLegend() {
  const statuses = [
    ['pending', 'Pending'],
    ['running', 'Running'],
    ['completed', 'Completed'],
    ['failed', 'Failed'],
    ['skipped', 'Skipped'],
    ['waiting_approval', 'Waiting for approval'],
  ];
  return (
    <section className="workflow-status-legend" aria-label="Node execution statuses">
      <h3>Execution status</h3>
      <p>Statuses appear here when run data is available.</p>
      {statuses.map(([status, label]) => (
        <span className={`workflow-legend-status status-${status}`} key={status}>
          <i aria-hidden="true" />
          {label}
        </span>
      ))}
    </section>
  );
}

export function nodeTypeFromTransfer(value: string): NodeType | null {
  return Object.prototype.hasOwnProperty.call(NODE_META, value) ? (value as NodeType) : null;
}
