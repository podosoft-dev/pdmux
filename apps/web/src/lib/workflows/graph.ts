/**
 * What the canvas does to a definition: add, connect, insert, move, remove, lay out.
 *
 * ⚠ THE DEFINITION IS THE ONLY STATE. The canvas library keeps its own node and edge
 * arrays for dragging and selection; every change that means something goes through a
 * function here and comes back as a new `WorkflowDefinition`, which `parseWorkflow`
 * then judges exactly as the API will. Nothing here decides whether a graph is valid —
 * an edge the source cannot produce is drawn and then flagged, not silently refused.
 *
 * Every function is pure: same definition in, new definition out, so each is tested
 * without a browser.
 */
import { CLEANUP_ENTRY_TYPE, CLEANUP_STEP_TYPES, cleanupEntryOf, cleanupNodeIds, edgeConditions, isTriggerType, WORKFLOW_NODE_TYPES, type WorkflowDefinition, type WorkflowEdge, type WorkflowIssue, type WorkflowNode } from "@pdmux/core";
import { COLUMN_GAP, layoutPositions, NODE_HEIGHT, NODE_WIDTH, ROW_GAP } from "./layout";
import { storedScheduleConfig } from "./time";

export type Point = { x: number; y: number };

export { NODE_HEIGHT, NODE_WIDTH };
/** Insertion keeps the tidy-up's spacing, so a new card lands where the tidy-up would put it. */
const RANK_GAP = ROW_GAP;
const SIBLING_GAP = COLUMN_GAP;

/** Node types in the order the palette lists them, triggers first. */
export const NODE_TYPE_ORDER: readonly string[] = Object.keys(WORKFLOW_NODE_TYPES).sort((left, right) => {
  const rank = (type: string): number => (isTriggerType(type) ? 0 : 1);
  return rank(left) - rank(right);
});

/** A short, readable id stem per type: `pick`, `prompt`, `exec`. */
function stem(type: string): string {
  const last = type.split(".").pop() ?? "node";
  return /^[A-Za-z]/.test(last) ? last : "node";
}

function unique(stemText: string, taken: ReadonlySet<string>): string {
  if (!taken.has(stemText)) return stemText;
  for (let n = 2; ; n++) {
    const candidate = `${stemText}${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

export function newNodeId(definition: Pick<WorkflowDefinition, "nodes">, type: string): string {
  return unique(stem(type), new Set(definition.nodes.map((node) => node.id)));
}

export function newEdgeId(definition: Pick<WorkflowDefinition, "edges">): string {
  const taken = new Set(definition.edges.map((edge) => edge.id));
  for (let n = definition.edges.length + 1; ; n++) {
    const candidate = `e${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * A new node's settings: the required choices that have an obvious first answer, and
 * nothing else. A required text stays absent so the node shows "required" until a
 * person fills it in — a placeholder value would save and then do the wrong thing.
 */
/** The words a new node starts with in the editor's language: an approval's two answers, and a judge's. */
export interface NodeWords {
  approve: string;
  reject: string;
  yes: string;
  no: string;
}

export function defaultConfig(type: string, words?: NodeWords): Record<string, unknown> {
  switch (type) {
    case "session.pick":
      return { want: "shell" };
    case "approval":
      // Without the editor's words (a test, a script) an answer reads as its id, which is still true.
      return { options: [{ id: "approve", label: words?.approve ?? "approve" }, { id: "reject", label: words?.reject ?? "reject" }] };
    case "agent.judge":
      // Two answers to describe; a description left empty is the problem a person is shown. The
      // ids are what the model answers with, the labels what a person reads on the branches.
      return { choices: [{ id: "yes", ...(words ? { label: words.yes } : {}), description: "" }, { id: "no", ...(words ? { label: words.no } : {}), description: "" }] };
    case "condition":
      return { op: "eq" };
    case "delay":
      return { ms: 60_000 };
    case "trigger.event":
      return { event: "session.waiting" };
    case "http.request":
      return { method: "GET" };
    case "trigger.schedule":
      // Weekday mornings where the person is; stored in UTC like every schedule the editor writes.
      return { ...storedScheduleConfig({ kind: "weekdays", hour: 9, minute: 0 }) };
    default:
      return {};
  }
}

/**
 * The condition a new edge from `from` takes: the first branch the node has that no
 * edge uses yet, else `success`. A condition node's first edge is `true`, its second
 * `false`; a plain step's is `success`.
 */
export function nextCondition(definition: Pick<WorkflowDefinition, "edges">, from: WorkflowNode): string {
  const used = new Set(definition.edges.filter((edge) => edge.from === from.id).map((edge) => edge.when));
  const conditions = edgeConditions(from);
  const branches = conditions.filter((when) => when !== "success" && when !== "failure");
  return branches.find((when) => !used.has(when)) ?? (conditions.includes("success") ? "success" : (conditions[0] ?? "success"));
}

export interface AddNodeOptions {
  position: Point;
  /** Connect the new node after this one. */
  after?: string;
  /** The words a new node starts with, in the editor's language. */
  words?: NodeWords;
}

export function addNode(definition: WorkflowDefinition, type: string, options: AddNodeOptions): { definition: WorkflowDefinition; id: string } {
  const id = newNodeId(definition, type);
  const node: WorkflowNode = { id, type, config: defaultConfig(type, options.words), position: { x: Math.round(options.position.x), y: Math.round(options.position.y) } };
  let next: WorkflowDefinition = { ...definition, nodes: [...definition.nodes, node] };
  const parent = options.after ? definition.nodes.find((candidate) => candidate.id === options.after) : undefined;
  // Nothing leads into a trigger or into the clean-up's entry.
  if (parent && !isTriggerType(type) && type !== CLEANUP_ENTRY_TYPE) next = connect(next, parent.id, id);
  return { definition: next, id };
}

/** Where a new clean-up entry goes: at the top, two column gaps right of every card, as the tidy-up puts it. */
export function cleanupEntryPosition(definition: Pick<WorkflowDefinition, "nodes">): Point {
  if (definition.nodes.length === 0) return { x: 0, y: 0 };
  const right = Math.max(...definition.nodes.map((node) => node.position.x + NODE_WIDTH));
  const top = Math.min(...definition.nodes.map((node) => node.position.y));
  return { x: right + COLUMN_GAP * 2, y: top };
}

/** A workflow has at most one clean-up entry: the palette offers it until there is one. */
export function canAddCleanup(definition: Pick<WorkflowDefinition, "nodes">): boolean {
  return cleanupEntryOf(definition) === null;
}

/**
 * The kinds a step added after `nodeId` may be: after a clean-up node, only the few a
 * clean-up runs (the API refuses the rest); anywhere else, any (null).
 */
export function kindsAfter(definition: Pick<WorkflowDefinition, "nodes" | "edges">, nodeId: string | null | undefined): readonly string[] | null {
  return nodeId && cleanupNodeIds(definition).has(nodeId) ? CLEANUP_STEP_TYPES : null;
}

/** Where a node added after `parent` goes: one rank below, beside any children it has. */
export function positionAfter(definition: Pick<WorkflowDefinition, "nodes" | "edges">, parentId: string): Point {
  const parent = definition.nodes.find((node) => node.id === parentId);
  if (!parent) return { x: 0, y: 0 };
  const children = definition.edges.filter((edge) => edge.from === parentId).length;
  return { x: parent.position.x + children * (NODE_WIDTH + SIBLING_GAP), y: parent.position.y + NODE_HEIGHT + RANK_GAP };
}

export function connect(definition: WorkflowDefinition, from: string, to: string, when?: string): WorkflowDefinition {
  const source = definition.nodes.find((node) => node.id === from);
  if (!source || from === to) return definition;
  const condition = when ?? nextCondition(definition, source);
  if (definition.edges.some((edge) => edge.from === from && edge.to === to && edge.when === condition)) return definition;
  const edge: WorkflowEdge = { id: newEdgeId(definition), from, to, when: condition };
  return { ...definition, edges: [...definition.edges, edge] };
}

/**
 * Puts a new node on an edge: `from -(when)-> new -(success)-> to`. The edge keeps its
 * condition on the first half, so an approval's "reject" branch still leads where it did.
 */
export function insertBetween(definition: WorkflowDefinition, edgeId: string, type: string, words?: NodeWords): { definition: WorkflowDefinition; id: string } | null {
  const edge = definition.edges.find((candidate) => candidate.id === edgeId);
  if (!edge || isTriggerType(type) || type === CLEANUP_ENTRY_TYPE) return null;
  const from = definition.nodes.find((node) => node.id === edge.from);
  const to = definition.nodes.find((node) => node.id === edge.to);
  if (!from || !to) return null;
  const id = newNodeId(definition, type);
  // The new node takes the target's place and everything from the target on moves down
  // a rank, so a layout somebody arranged by hand stays as they left it.
  const node: WorkflowNode = { id, type, config: defaultConfig(type, words), position: { ...to.position } };
  const shifted = shiftDown(definition, to.id, NODE_HEIGHT + RANK_GAP);
  const kept = shifted.edges.filter((candidate) => candidate.id !== edgeId);
  const first: WorkflowEdge = { id: edge.id, from: edge.from, to: id, when: edge.when };
  const withFirst: WorkflowDefinition = { ...shifted, nodes: [...shifted.nodes, node], edges: [...kept, first] };
  const second: WorkflowEdge = { id: newEdgeId(withFirst), from: id, to: edge.to, when: nextCondition(withFirst, node) };
  return { definition: { ...withFirst, edges: [...withFirst.edges, second] }, id };
}

/** Moves `start` and every node reachable from it down by `dy`. */
function shiftDown(definition: WorkflowDefinition, start: string, dy: number): WorkflowDefinition {
  const moved = new Set<string>([start]);
  const stack = [start];
  while (stack.length > 0) {
    const at = stack.pop();
    for (const edge of definition.edges) {
      if (edge.from === at && !moved.has(edge.to)) {
        moved.add(edge.to);
        stack.push(edge.to);
      }
    }
  }
  return { ...definition, nodes: definition.nodes.map((node) => (moved.has(node.id) ? { ...node, position: { x: node.position.x, y: node.position.y + dy } } : node)) };
}

export function removeNodes(definition: WorkflowDefinition, ids: readonly string[]): WorkflowDefinition {
  if (ids.length === 0) return definition;
  const gone = new Set(ids);
  return {
    ...definition,
    nodes: definition.nodes.filter((node) => !gone.has(node.id)),
    edges: definition.edges.filter((edge) => !gone.has(edge.from) && !gone.has(edge.to)),
  };
}

export function removeEdges(definition: WorkflowDefinition, ids: readonly string[]): WorkflowDefinition {
  if (ids.length === 0) return definition;
  const gone = new Set(ids);
  return { ...definition, edges: definition.edges.filter((edge) => !gone.has(edge.id)) };
}

export function setEdgeCondition(definition: WorkflowDefinition, edgeId: string, when: string): WorkflowDefinition {
  return { ...definition, edges: definition.edges.map((edge) => (edge.id === edgeId ? { ...edge, when } : edge)) };
}

export function moveNodes(definition: WorkflowDefinition, positions: ReadonlyMap<string, Point>): WorkflowDefinition {
  if (positions.size === 0) return definition;
  return {
    ...definition,
    nodes: definition.nodes.map((node) => {
      const at = positions.get(node.id);
      return at ? { ...node, position: { x: Math.round(at.x), y: Math.round(at.y) } } : node;
    }),
  };
}

export function replaceNode(definition: WorkflowDefinition, id: string, node: WorkflowNode): WorkflowDefinition {
  return { ...definition, nodes: definition.nodes.map((candidate) => (candidate.id === id ? node : candidate)) };
}

/**
 * Changes the trigger's type in place. The id, position and edges stay; the settings
 * start again, since a schedule's cron means nothing to a webhook.
 */
export function changeTrigger(definition: WorkflowDefinition, id: string, type: string): WorkflowDefinition {
  if (!isTriggerType(type)) return definition;
  return {
    ...definition,
    nodes: definition.nodes.map((node) => (node.id === id && isTriggerType(node.type) ? { id: node.id, type, config: defaultConfig(type), position: node.position, ...(node.name ? { name: node.name } : {}) } : node)),
  };
}

/**
 * The tidy-up: the main path straight down, branches to the right (layout.ts). Returns
 * the definition with every position replaced.
 */
export function autoLayout(definition: WorkflowDefinition): WorkflowDefinition {
  return moveNodes(definition, layoutPositions(definition));
}

/** Two cards closer than a card's size overlap on screen. */
function overlaps(left: WorkflowNode, right: WorkflowNode): boolean {
  return Math.abs(left.position.x - right.position.x) < NODE_WIDTH && Math.abs(left.position.y - right.position.y) < NODE_HEIGHT;
}

/** Lays the graph out again only when a card now covers another. */
export function layoutIfCrowded(definition: WorkflowDefinition): WorkflowDefinition {
  const { nodes } = definition;
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const left = nodes[i];
      const right = nodes[j];
      if (left && right && overlaps(left, right)) return autoLayout(definition);
    }
  }
  return definition;
}

export interface IssueIndex {
  byNode: Map<string, WorkflowIssue[]>;
  byEdge: Map<string, WorkflowIssue[]>;
  /** Issues about the workflow as a whole: its name, inputs, the missing trigger. */
  general: WorkflowIssue[];
}

/** `parseWorkflow`'s issues, filed under the node or edge each one names. */
export function indexIssues(issues: readonly WorkflowIssue[]): IssueIndex {
  const byNode = new Map<string, WorkflowIssue[]>();
  const byEdge = new Map<string, WorkflowIssue[]>();
  const general: WorkflowIssue[] = [];
  for (const issue of issues) {
    if (issue.nodeId) byNode.set(issue.nodeId, [...(byNode.get(issue.nodeId) ?? []), issue]);
    if (issue.edgeId) byEdge.set(issue.edgeId, [...(byEdge.get(issue.edgeId) ?? []), issue]);
    if (!issue.nodeId && !issue.edgeId) general.push(issue);
  }
  return { byNode, byEdge, general };
}

/**
 * The config field an issue is about, from its path: `nodes[3].config.text` → `text`,
 * `nodes[3].config.options[1].id` → `options`. Null for an issue on the node itself.
 */
export function issueField(issue: Pick<WorkflowIssue, "path">): string | null {
  const match = /\.config\.([A-Za-z]+)/.exec(issue.path);
  if (match?.[1]) return match[1];
  const own = /^nodes\[\d+\]\.(name|timeoutMs|retry|onError)\b/.exec(issue.path);
  return own?.[1] ?? null;
}
