import { useCallback } from 'react';
import {
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  ReactFlow,
  type Connection,
  type OnEdgesChange,
  type OnNodesChange,
  type OnNodesDelete,
  useReactFlow,
} from '@xyflow/react';
import { NODE_CONTRACTS } from '@flowforge/shared';
import type { SourceHandle } from '@flowforge/shared';
import type { NodeType } from '@flowforge/shared';
import type { FlowEdge, FlowNode } from './model';
import { nodeTypeFromTransfer } from './NodeLibrary';
import { WorkflowNodeView } from './WorkflowNodeView';

const nodeTypes = { workflowNode: WorkflowNodeView };

type Props = {
  nodes: FlowNode[];
  edges: FlowEdge[];
  readOnly: boolean;
  onNodesChange: OnNodesChange<FlowNode>;
  onEdgesChange: OnEdgesChange<FlowEdge>;
  onNodesDelete: OnNodesDelete<FlowNode>;
  onConnect: (connection: Connection) => void;
  onNodeClick: (nodeId: string) => void;
  onPaneClick: () => void;
  onDropNode: (type: NodeType, position: { x: number; y: number }) => void;
};

export function WorkflowCanvas(props: Props) {
  const { screenToFlowPosition } = useReactFlow<FlowNode, FlowEdge>();
  const isValidConnection = useCallback(
    (connection: FlowEdge | Connection) => {
      const source = props.nodes.find((node) => node.id === connection.source);
      const target = props.nodes.find((node) => node.id === connection.target);
      if (!source || !target || source.id === target.id) return false;
      const sourceContract = NODE_CONTRACTS[source.data.nodeType];
      const targetContract = NODE_CONTRACTS[target.data.nodeType];
      if (sourceContract.handles?.length === 0 || targetContract.kind === 'trigger') return false;
      if (
        sourceContract.handles &&
        (!connection.sourceHandle ||
          !sourceContract.handles.includes(connection.sourceHandle as SourceHandle))
      )
        return false;
      if (!sourceContract.handles && connection.sourceHandle) return false;
      return true;
    },
    [props.nodes],
  );

  function onDrop(event: React.DragEvent) {
    event.preventDefault();
    if (props.readOnly) return;
    const type = nodeTypeFromTransfer(event.dataTransfer.getData('application/flowforge-node'));
    if (!type) return;
    props.onDropNode(type, screenToFlowPosition({ x: event.clientX, y: event.clientY }));
  }

  return (
    <div className="workflow-canvas" onDrop={onDrop} onDragOver={(event) => event.preventDefault()}>
      {props.nodes.length === 0 && (
        <div className="workflow-canvas-empty" aria-hidden="true">
          <span>↗</span>
          <strong>Start with a trigger</strong>
          <small>Choose a node from the library or drag it here.</small>
        </div>
      )}
      <ReactFlow
        nodes={props.nodes}
        edges={props.edges}
        nodeTypes={nodeTypes}
        onNodesChange={(changes) => props.onNodesChange(changes)}
        onEdgesChange={(changes) => props.onEdgesChange(changes)}
        onNodesDelete={props.onNodesDelete}
        onConnect={props.onConnect}
        onNodeClick={(_event, node) => props.onNodeClick(node.id)}
        onPaneClick={props.onPaneClick}
        isValidConnection={isValidConnection}
        nodesDraggable={!props.readOnly}
        nodesConnectable={!props.readOnly}
        elementsSelectable
        deleteKeyCode={props.readOnly ? null : ['Backspace', 'Delete']}
        fitView
        fitViewOptions={{ padding: 0.25 }}
        proOptions={{ hideAttribution: true }}
        defaultEdgeOptions={{ type: 'smoothstep', animated: false, style: { strokeWidth: 1.7 } }}
      >
        <Background color="var(--line-strong)" gap={20} size={1} variant={BackgroundVariant.Dots} />
        <Controls position="bottom-left" showInteractive={false} />
        <MiniMap position="bottom-right" pannable zoomable maskColor="var(--canvas)" />
      </ReactFlow>
      {!props.readOnly && (
        <span className="workflow-canvas-hint">Drag to move · Connect handles to build a path</span>
      )}
    </div>
  );
}
