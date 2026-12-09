/**
 * The canvas library's view of a definition: its nodes and edges, with what each card
 * and label shows. Rebuilt from the definition after every change; what the library
 * itself owns (selection, measured size) is carried over by id so a rebuild does not
 * deselect or re-measure anything.
 */
import { edgeConditions, isTriggerType, type WorkflowDefinition } from "@pdmux/core";
import type { Edge, Node } from "@xyflow/svelte";
import type { Messages } from "#lib/i18n/messages.js";
import type { IssueIndex } from "./graph";
import { NODE_HEIGHT, NODE_WIDTH } from "./graph";
import { edgeConditionLabel, nodeSummary, nodeTitle, typeLabel } from "./node-form";

export type WorkflowNodeData = {
  id: string;
  type: string;
  title: string;
  typeLabel: string;
  summary: string;
  trigger: boolean;
  problems: number;
  /** A run's step status, when the canvas shows a run; absent while editing. */
  status?: string;
};

export type WorkflowEdgeData = {
  when: string;
  label: string;
  /** Every condition the source can produce, in words, for the condition menu. */
  conditions: Array<{ id: string; label: string }>;
  problems: number;
};

export type WorkflowFlowNode = Node<WorkflowNodeData, "workflow">;
export type WorkflowFlowEdge = Edge<WorkflowEdgeData, "workflow">;

type Copy = Messages["workflows"];

export function toFlowNodes(
  definition: WorkflowDefinition,
  issues: IssueIndex,
  copy: Copy,
  previous: readonly WorkflowFlowNode[] = [],
  statuses?: ReadonlyMap<string, string>,
): WorkflowFlowNode[] {
  const before = new Map(previous.map((node) => [node.id, node] as const));
  return definition.nodes.map((node) => {
    const old = before.get(node.id);
    const status = statuses?.get(node.id);
    return {
      id: node.id,
      type: "workflow",
      position: { ...node.position },
      width: NODE_WIDTH,
      height: NODE_HEIGHT,
      // The one trigger is what a workflow is; deleting it is changing its type, in the sheet.
      deletable: !isTriggerType(node.type),
      ...(old?.selected ? { selected: true } : {}),
      ...(old?.measured ? { measured: old.measured } : {}),
      data: {
        id: node.id,
        type: node.type,
        title: nodeTitle(node, copy),
        typeLabel: typeLabel(node.type, copy),
        summary: nodeSummary(node, copy),
        trigger: isTriggerType(node.type),
        problems: issues.byNode.get(node.id)?.length ?? 0,
        ...(status ? { status } : {}),
      },
    };
  });
}

export function toFlowEdges(definition: WorkflowDefinition, issues: IssueIndex, copy: Copy, previous: readonly WorkflowFlowEdge[] = []): WorkflowFlowEdge[] {
  const before = new Map(previous.map((edge) => [edge.id, edge] as const));
  const byId = new Map(definition.nodes.map((node) => [node.id, node] as const));
  return definition.edges.map((edge) => {
    const source = byId.get(edge.from);
    return {
      id: edge.id,
      type: "workflow",
      source: edge.from,
      target: edge.to,
      ...(before.get(edge.id)?.selected ? { selected: true } : {}),
      data: {
        when: edge.when,
        label: edgeConditionLabel(source, edge.when, copy),
        conditions: (source ? edgeConditions(source) : [edge.when]).map((id) => ({ id, label: edgeConditionLabel(source, id, copy) })),
        problems: issues.byEdge.get(edge.id)?.length ?? 0,
      },
    };
  });
}
