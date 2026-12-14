/**
 * The canvas library's view of a definition: its nodes and edges, with what each card
 * and label shows. Rebuilt from the definition after every change; what the library
 * itself owns (selection, measured size) is carried over by id so a rebuild does not
 * deselect or re-measure anything.
 */
import { CLEANUP_ENTRY_TYPE, cleanupNodeIds, edgeConditions, HANDOFF_TYPE, isTriggerType, type WorkflowDefinition, type WorkflowEdge } from "@pdmux/core";
import type { Edge, Node } from "@xyflow/svelte";
import type { Messages } from "#lib/i18n/messages.js";
import type { IssueIndex } from "./graph";
import { NODE_HEIGHT, NODE_WIDTH } from "./graph";
import { inheritedByNode } from "./defaults";
import { routeEdges, type EdgeRoute } from "./layout";
import { edgeConditionLabel, nodeSummary, nodeTitle, typeLabel } from "./node-form";

export type WorkflowNodeData = {
  id: string;
  type: string;
  title: string;
  typeLabel: string;
  summary: string;
  trigger: boolean;
  /** Nothing leads into it: the trigger, or the clean-up's entry. */
  root?: boolean;
  /** A node of the clean-up graph, which runs after the run ended. */
  cleanup?: boolean;
  /** Nothing follows it: a hand-over ends the run. */
  end?: boolean;
  problems: number;
  /** A run's step status, when the canvas shows a run; absent while editing. */
  status?: string;
  /** The canvas shows a run; a node without a `status` is one the run has not reached. */
  run?: boolean;
  /** How long the step took or has been taking, in words. */
  elapsed?: string;
  /** A person changed this node in the run: edited, inserted, retried or skipped it. */
  changed?: boolean;
  /** Carried over, not run, from the run this one continues. */
  carried?: boolean;
  /** How many branches it takes from the workflow's defaults: not drawn, marked on the card. */
  inherited?: number;
};

/** What a run says about one node: its step's status and, once it started, its time; and whether a person changed it. */
export interface NodeRunMark {
  status: string | null;
  elapsed: string | null;
  changed?: boolean;
  carried?: boolean;
}

export type WorkflowEdgeData = {
  when: string;
  label: string;
  /** Every condition the source can produce, in words, for the condition menu. */
  conditions: Array<{ id: string; label: string }>;
  problems: number;
  /** How the line runs at right angles between the cards where they are; absent, the library's curve. */
  route?: EdgeRoute;
  /** A line inside the clean-up graph: a step put on it is one of the clean-up's kinds. */
  cleanup?: boolean;
  /** A default branch a run took: no line on the editor's canvas, drawn on the run's in its own style. */
  inherited?: boolean;
};

export type WorkflowFlowNode = Node<WorkflowNodeData, "workflow">;
export type WorkflowFlowEdge = Edge<WorkflowEdgeData, "workflow">;

type Copy = Messages["workflows"];

export function toFlowNodes(
  definition: WorkflowDefinition,
  issues: IssueIndex,
  copy: Copy,
  previous: readonly WorkflowFlowNode[] = [],
  statuses?: ReadonlyMap<string, NodeRunMark>,
  locale = "en",
): WorkflowFlowNode[] {
  const before = new Map(previous.map((node) => [node.id, node] as const));
  const cleanup = cleanupNodeIds(definition);
  const inherits = inheritedByNode(definition);
  return definition.nodes.map((node) => {
    const old = before.get(node.id);
    const mark = statuses?.get(node.id);
    const inherited = inherits.get(node.id)?.length ?? 0;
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
        summary: nodeSummary(node, copy, locale),
        trigger: isTriggerType(node.type),
        ...(isTriggerType(node.type) || node.type === CLEANUP_ENTRY_TYPE ? { root: true } : {}),
        ...(cleanup.has(node.id) ? { cleanup: true } : {}),
        ...(node.type === HANDOFF_TYPE ? { end: true } : {}),
        problems: issues.byNode.get(node.id)?.length ?? 0,
        ...(statuses ? { run: true } : {}),
        ...(mark?.status ? { status: mark.status } : {}),
        ...(mark?.elapsed ? { elapsed: mark.elapsed } : {}),
        ...(mark?.changed ? { changed: true } : {}),
        ...(mark?.carried ? { carried: true } : {}),
        ...(inherited > 0 ? { inherited } : {}),
      },
    };
  });
}

/**
 * The canvas's lines: the drawn edges and, on a run's canvas, the default branches the run
 * took (`taken`, from `takenDefaults`). Those are routed around the cards like the rest and
 * marked `inherited`, so the line reads apart from one somebody drew.
 */
export function toFlowEdges(
  definition: WorkflowDefinition,
  issues: IssueIndex,
  copy: Copy,
  previous: readonly WorkflowFlowEdge[] = [],
  locale = "",
  taken: readonly WorkflowEdge[] = [],
): WorkflowFlowEdge[] {
  const before = new Map(previous.map((edge) => [edge.id, edge] as const));
  const byId = new Map(definition.nodes.map((node) => [node.id, node] as const));
  const inherited = new Set(taken.map((edge) => edge.id));
  const lines = taken.length > 0 ? [...definition.edges, ...taken] : definition.edges;
  const routes = routeEdges(taken.length > 0 ? { ...definition, edges: lines } : definition);
  const cleanup = cleanupNodeIds(definition);
  return lines.map((edge) => {
    const source = byId.get(edge.from);
    const route = routes.get(edge.id);
    return {
      id: edge.id,
      type: "workflow",
      source: edge.from,
      target: edge.to,
      ...(before.get(edge.id)?.selected ? { selected: true } : {}),
      data: {
        when: edge.when,
        label: edgeConditionLabel(source, edge.when, copy, locale),
        conditions: (source ? edgeConditions(source) : [edge.when]).map((id) => ({ id, label: edgeConditionLabel(source, id, copy, locale) })),
        problems: issues.byEdge.get(edge.id)?.length ?? 0,
        ...(route ? { route } : {}),
        ...(cleanup.has(edge.from) ? { cleanup: true } : {}),
        ...(inherited.has(edge.id) ? { inherited: true } : {}),
      },
    };
  });
}
