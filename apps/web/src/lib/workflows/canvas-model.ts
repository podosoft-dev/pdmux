/**
 * The canvas library's view of a definition: its nodes and edges, with what each card
 * and label shows. Rebuilt from the definition after every change; what the library
 * itself owns (selection, measured size) is carried over by id so a rebuild does not
 * deselect or re-measure anything.
 *
 * A repeat group is a frame (`WorkflowFrameNode`) and the steps in it are its children: the
 * library draws them inside it and moves them with it, at positions relative to its corner. Its
 * "again" edges are not lines (a line back up to the frame would cross the cards it frames):
 * the step each leaves from carries a small return mark (`again`) instead.
 */
import { CLEANUP_ENTRY_TYPE, cleanupNodeIds, edgeConditions, execOutcomeBranches, execOutcomeWarnings, HANDOFF_TYPE, isAgainEdge, isTriggerType, REPEAT_TYPE, repeatPasses, type WorkflowDefinition, type WorkflowEdge, type WorkflowNode } from "@pdmux/core";
import type { Edge, Node } from "@xyflow/svelte";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import type { IssueIndex } from "./graph";
import { NODE_HEIGHT, NODE_WIDTH } from "./graph";
import { inheritedByNode } from "./defaults";
import { frameBox, routeEdges, type EdgeRoute } from "./layout";
import { edgeConditionLabel, nodeSummary, nodeTitle, typeLabel } from "./node-form";

/** The card's mark for a command with outcomes: how many there are and how many of them go nowhere (`nowhere`, by step). */
function outcomeMark(node: WorkflowNode, nowhere: ReadonlyMap<string, number>): { outcomes: { count: number; unconnected: number } } | null {
  if (node.type !== "host.exec") return null;
  const count = execOutcomeBranches(node.config).length;
  return count === 0 ? null : { outcomes: { count, unconnected: nowhere.get(node.id) ?? 0 } };
}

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
  /** It waits for something nobody has to answer (`waitsByItself`). */
  byItself?: boolean;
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
  /** How many outcomes a command declares and how many of them no line leaves: marked on the card, named in its panel. */
  outcomes?: { count: number; unconnected: number };
  /** Its "again" edges back to its repeat group: not drawn, marked on the card. */
  again?: AgainMark[];
};

/** One "again" edge, as the return mark on the step it leaves from shows it. */
export interface AgainMark {
  edgeId: string;
  when: string;
  label: string;
  /** Every condition the step can produce, in words, for the mark's menu. */
  conditions: Array<{ id: string; label: string }>;
}

/** What a repeat group's frame shows: its name, the most passes and, on a run, the pass it is on. */
export type WorkflowFrameData = {
  id: string;
  title: string;
  typeLabel: string;
  /** The most passes, from its settings; null while that setting is not valid. */
  max: number | null;
  problems: number;
  /** On a run: the pass the group is on or ended at, and the most it had. */
  pass?: { pass: number; max: number };
  status?: string;
  /** It waits for something nobody has to answer (`waitsByItself`). */
  byItself?: boolean;
  run?: boolean;
  elapsed?: string;
  changed?: boolean;
  carried?: boolean;
  /** Nothing in it yet: the frame says how to put a step in. */
  empty: boolean;
};

/** What a run says about one node: its step's status and, once it started, its time; and whether a person changed it. */
export interface NodeRunMark {
  status: string | null;
  /** It waits for something nobody has to answer (`waitsByItself`). */
  byItself?: boolean;
  elapsed: string | null;
  changed?: boolean;
  carried?: boolean;
  /** A repeat group's pass and its most passes, from its step's output. */
  pass?: { pass: number; max: number };
}

export type WorkflowEdgeData = {
  when: string;
  label: string;
  /** Every condition the source can produce, in words, for the condition menu. */
  conditions: Array<{ id: string; label: string }>;
  problems: number;
  /** The edge is stated as the main path out of its node (`main: true`): nothing on the canvas draws it, only its menu. */
  main?: boolean;
  /** How the line runs at right angles between the cards where they are; absent, the library's curve. */
  route?: EdgeRoute;
  /** A line inside the clean-up graph: a step put on it is one of the clean-up's kinds. */
  cleanup?: boolean;
  /** A default branch a run took: no line on the editor's canvas, drawn on the run's in its own style. */
  inherited?: boolean;
  /** A line inside a repeat group: a step put on it goes in the group. */
  inside?: boolean;
};

export type WorkflowCardNode = Node<WorkflowNodeData, "workflow">;
export type WorkflowFrameNode = Node<WorkflowFrameData, "repeat">;
export type WorkflowFlowNode = WorkflowCardNode | WorkflowFrameNode;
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
  // Asked once for the whole canvas: it reads the whole graph, and there are as many cards as steps.
  const nowhere = new Map<string, number>();
  for (const { nodeId } of execOutcomeWarnings(definition)) nowhere.set(nodeId, (nowhere.get(nodeId) ?? 0) + 1);
  const frames = new Map(definition.nodes.filter((node) => node.type === REPEAT_TYPE).map((node) => [node.id, frameBox(definition, node)] as const));
  const again = againMarks(definition, copy, locale);
  // The library wants a frame before the cards in it.
  const ordered = [...definition.nodes].sort((left, right) => Number(right.type === REPEAT_TYPE) - Number(left.type === REPEAT_TYPE));
  return ordered.map((node): WorkflowFlowNode => {
    const old = before.get(node.id);
    const mark = statuses?.get(node.id);
    const frame = frames.get(node.id);
    if (frame) return frameNode(node, frame, issues, copy, old, mark, statuses !== undefined, definition);
    const inherited = inherits.get(node.id)?.length ?? 0;
    const parent = node.group === undefined ? undefined : frames.get(node.group);
    const marks = again.get(node.id);
    const block = node.type === "block.call" ? definition.blocks?.find((one) => one.id === node.config.block) : null;
    return {
      id: node.id,
      type: "workflow",
      domAttributes: { "aria-roledescription": copy.editor.canvasWords.nodeRole },
      // A card in a frame sits relative to the frame's corner, and stays inside it.
      position: parent ? { x: node.position.x - parent.x, y: node.position.y - parent.y } : { ...node.position },
      ...(parent ? { parentId: node.group, extent: "parent" as const, expandParent: true } : {}),
      width: NODE_WIDTH,
      height: NODE_HEIGHT,
      // The one trigger is what a workflow is; deleting it is changing its type, in the sheet.
      deletable: !isTriggerType(node.type),
      ...(old?.selected ? { selected: true } : {}),
      ...(old?.measured ? { measured: old.measured } : {}),
      data: {
        id: node.id,
        type: node.type,
        title: node.name || block?.name || block?.id || nodeTitle(node, copy),
        typeLabel: typeLabel(node.type, copy),
        summary: nodeSummary(node, copy, locale),
        trigger: isTriggerType(node.type),
        ...(isTriggerType(node.type) || node.type === CLEANUP_ENTRY_TYPE ? { root: true } : {}),
        ...(cleanup.has(node.id) ? { cleanup: true } : {}),
        ...(node.type === HANDOFF_TYPE ? { end: true } : {}),
        problems: issues.byNode.get(node.id)?.length ?? 0,
        ...(statuses ? { run: true } : {}),
        ...(mark?.status ? { status: mark.status } : {}),
        ...(mark?.byItself ? { byItself: true } : {}),
        ...(mark?.elapsed ? { elapsed: mark.elapsed } : {}),
        ...(mark?.changed ? { changed: true } : {}),
        ...(mark?.carried ? { carried: true } : {}),
        ...(inherited > 0 ? { inherited } : {}),
        ...(outcomeMark(node, nowhere) ?? {}),
        ...(marks ? { again: marks } : {}),
      },
    };
  });
}

function frameNode(
  node: WorkflowNode,
  frame: { x: number; y: number; width: number; height: number },
  issues: IssueIndex,
  copy: Copy,
  old: WorkflowFlowNode | undefined,
  mark: NodeRunMark | undefined,
  run: boolean,
  definition: WorkflowDefinition,
): WorkflowFrameNode {
  return {
    id: node.id,
    type: "repeat",
    domAttributes: { "aria-roledescription": copy.editor.canvasWords.nodeRole },
    position: { x: frame.x, y: frame.y },
    width: frame.width,
    height: frame.height,
    // Under the cards it frames, so a click on a card is the card's.
    zIndex: -1,
    ...(old?.selected ? { selected: true } : {}),
    data: {
      id: node.id,
      title: nodeTitle(node, copy),
      typeLabel: typeLabel(node.type, copy),
      max: repeatPasses(node.config),
      problems: issues.byNode.get(node.id)?.length ?? 0,
      empty: !definition.nodes.some((candidate) => candidate.group === node.id),
      ...(run ? { run: true } : {}),
      ...(mark?.status ? { status: mark.status } : {}),
      ...(mark?.byItself ? { byItself: true } : {}),
      ...(mark?.elapsed ? { elapsed: mark.elapsed } : {}),
      ...(mark?.changed ? { changed: true } : {}),
      ...(mark?.carried ? { carried: true } : {}),
      ...(mark?.pass ? { pass: mark.pass } : {}),
    },
  };
}

/** Each step's "again" edges, for the return marks on its card. */
export function againMarks(definition: WorkflowDefinition, copy: Copy, locale = ""): Map<string, AgainMark[]> {
  const byId = new Map(definition.nodes.map((node) => [node.id, node] as const));
  const out = new Map<string, AgainMark[]>();
  for (const edge of definition.edges) {
    if (!isAgainEdge(definition, edge)) continue;
    const source = byId.get(edge.from);
    const conditions = (source ? edgeConditions(source, definition) : [edge.when]).map((id) => ({ id, label: edgeConditionLabel(source, id, copy, locale, definition) }));
    out.set(edge.from, [...(out.get(edge.from) ?? []), { edgeId: edge.id, when: edge.when, label: edgeConditionLabel(source, edge.when, copy, locale, definition), conditions }]);
  }
  return out;
}

/** How many times the lines were routed, for a test: a change that moves nothing must not route again. */
export const routing = { runs: 0 };

let lastRouting: { key: string; routes: ReturnType<typeof routeEdges> } | undefined;

/**
 * `routeEdges`, once for what it reads: where the cards stand and how they are typed and grouped, the lines, and the words
 * of every branch's chip. A problem found, a step's status or a selection changes none of those, and placing the labels is
 * the work of the canvas that grows with the cards, so it is not repeated for them.
 */
function routesFor(definition: WorkflowDefinition, words: (edge: WorkflowEdge) => string): ReturnType<typeof routeEdges> {
  const key = JSON.stringify([
    definition.nodes.map((node) => [node.id, node.type, node.group ?? null, node.position.x, node.position.y]),
    definition.edges.map((edge) => [edge.id, edge.from, edge.to, edge.when, words(edge)]),
  ]);
  if (lastRouting?.key === key) return lastRouting.routes;
  routing.runs += 1;
  const routes = routeEdges(definition, words);
  lastRouting = { key, routes };
  return routes;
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
  // A repeat group's "again" is a mark on its step, not a line.
  const drawn = definition.edges.filter((edge) => !isAgainEdge(definition, edge));
  const lines = taken.length > 0 ? [...drawn, ...taken] : drawn;
  const routes = routesFor(taken.length > 0 ? { ...definition, edges: lines } : definition, (edge) => edgeConditionLabel(byId.get(edge.from), edge.when, copy, locale, definition));
  const cleanup = cleanupNodeIds(definition);
  return lines.map((edge) => {
    const source = byId.get(edge.from);
    const route = routes.get(edge.id);
    return {
      id: edge.id,
      type: "workflow",
      source: edge.from,
      target: edge.to,
      ariaLabel: fmt(copy.editor.edgeMenu, { from: edge.from, to: edge.to }),
      domAttributes: { "aria-roledescription": copy.editor.canvasWords.edgeRole },
      ...(before.get(edge.id)?.selected ? { selected: true } : {}),
      data: {
        when: edge.when,
        label: edgeConditionLabel(source, edge.when, copy, locale, definition),
        conditions: (source ? edgeConditions(source, definition) : [edge.when]).map((id) => ({ id, label: edgeConditionLabel(source, id, copy, locale, definition) })),
        problems: issues.byEdge.get(edge.id)?.length ?? 0,
        ...(edge.main === true ? { main: true } : {}),
        ...(route ? { route } : {}),
        ...(cleanup.has(edge.from) ? { cleanup: true } : {}),
        ...(inherited.has(edge.id) ? { inherited: true } : {}),
        // A line inside a repeat group's frame: a step put on it is one a group holds.
        ...(source?.group !== undefined && byId.get(edge.to)?.group === source.group ? { inside: true } : {}),
      },
    };
  });
}
