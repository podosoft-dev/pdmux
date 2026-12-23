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
import {
  CHECK_SHELL_TOOL,
  CLEANUP_ENTRY_TYPE,
  CLEANUP_STEP_TYPES,
  cleanupEntryOf,
  cleanupNodeIds,
  edgeConditions,
  isAgainEdge,
  ISSUE_SKIP_DEFAULT,
  isTriggerType,
  QUESTIONS_NEW,
  REPEAT_TYPE,
  TASK_TYPE,
  WORKFLOW_LAYOUT_AUTO,
  WORKFLOW_NODE_TYPES,
  type WorkflowDefinition,
  type WorkflowBlock,
  type WorkflowEdge,
  type WorkflowIssue,
  type WorkflowNode,
} from "@pdmux/core";
import { boxesOf, COLUMN_GAP, FRAME_HEADER, FRAME_PAD, frameBox, layoutPositions, NODE_HEIGHT, NODE_WIDTH, ROW_GAP } from "./layout";
import { storedScheduleConfig } from "./time";
import { BLOCK_CALL, callConfig } from "./local-blocks";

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

/** What a step inside a repeat group may be: anything but a trigger, the clean-up's entry or another group. */
export const REPEAT_STEP_TYPES: readonly string[] = NODE_TYPE_ORDER.filter((type) => !isTriggerType(type) && type !== CLEANUP_ENTRY_TYPE && type !== REPEAT_TYPE);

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
/** The words a new node starts with in the editor's language: an approval's two answers, a judge's, and a task's reminder and outcomes. */
export interface NodeWords {
  approve: string;
  reject: string;
  yes: string;
  no: string;
  taskNudge?: string;
  taskOutcomes?: Record<"done" | "blocked", { labels?: Record<string, string> }>;
}

export function defaultConfig(type: string, words?: NodeWords): Record<string, unknown> {
  switch (type) {
    case "session.pick":
      return { want: "shell" };
    case "approval":
      // Without the editor's words (a test, a script) an answer reads as its id, which is still true.
      return { options: [{ id: "approve", label: words?.approve ?? "approve" }, { id: "reject", label: words?.reject ?? "reject" }] };
    case "agent.run":
      // It has no default in the engine: how long Claude may work unseen is the author's to say, and this is where most start.
      return { timeLimitMinutes: 60 };
    case "agent.judge":
      // Two answers to describe; a description left empty is the problem a person is shown. The
      // ids are what the model answers with, the labels what a person reads on the branches.
      return { choices: [{ id: "yes", ...(words ? { label: words.yes } : {}), description: "" }, { id: "no", ...(words ? { label: words.no } : {}), description: "" }] };
    case TASK_TYPE:
      // The prompt stays absent: it is the task, and only its author knows it. The result is read
      // from the first line, with the two outcomes most tasks start from; the reminder is in the
      // editor's language, where the engine's own default is English.
      return {
        questions: { ...QUESTIONS_NEW },
        result: "line",
        outcomes: [{ name: "done", pattern: "^DONE\\b", ...words?.taskOutcomes?.done }, { name: "blocked", pattern: "^BLOCKED\\b", ...words?.taskOutcomes?.blocked }],
        ...(words?.taskNudge ? { nudge: words.taskNudge } : {}),
      };
    case "agent.wait":
      // A step that waits answers what the CLI asks by itself, unless its author hands that to a person.
      return { questions: { ...QUESTIONS_NEW } };
    case "session.check":
      // One rule to fill in: a shell command that ran and succeeded, the check's usual question.
      return { rules: [{ id: "rule1", kind: "ran", tool: CHECK_SHELL_TOOL }] };
    case "condition":
      return { op: "eq" };
    case "delay":
      return { ms: 60_000 };
    case REPEAT_TYPE:
      // Three passes: enough to try twice more, few enough that a loop someone forgot ends soon.
      return { max: 3 };
    case "trigger.event":
      return { event: "session.waiting" };
    case "http.request":
      return { method: "GET" };
    case "issue.find":
      // A queue should not hand the same issue to two runs, or to a run again and again: the default passes those over.
      return { skip: { ...ISSUE_SKIP_DEFAULT, remember: "always" } };
    case "claim.set":
      // The issue the run is about, when it has one (a queue's run, or one started on an issue); empty otherwise.
      return { issue: "{{ subject.key }}", stage: "implement" };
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
export function nextCondition(definition: Pick<WorkflowDefinition, "edges"> & Partial<Pick<WorkflowDefinition, "nodes" | "blocks">>, from: WorkflowNode): string {
  const used = new Set(definition.edges.filter((edge) => edge.from === from.id).map((edge) => edge.when));
  const conditions = edgeConditions(from, from.type === BLOCK_CALL ? { nodes: definition.nodes ?? [], blocks: definition.blocks } : undefined);
  const branches = conditions.filter((when) => when !== "success" && when !== "failure");
  return branches.find((when) => !used.has(when)) ?? (conditions.includes("success") ? "success" : (conditions[0] ?? "success"));
}

export interface AddNodeOptions {
  position: Point;
  /**
   * Connect the new node after this one. After a step inside a repeat group the new node goes
   * in that group too; after an empty group it becomes the group's first step, joined to nothing.
   */
  after?: string;
  /** The words a new node starts with, in the editor's language. */
  words?: NodeWords;
  block?: WorkflowBlock;
}

export function addNode(definition: WorkflowDefinition, type: string, options: AddNodeOptions): { definition: WorkflowDefinition; id: string } {
  const id = newNodeId(definition, type);
  const parent = options.after ? definition.nodes.find((candidate) => candidate.id === options.after) : undefined;
  const into = parent && isEmptyGroup(definition, parent) ? parent : undefined;
  const group = into?.id ?? parent?.group;
  // A group holds no trigger, clean-up entry or group: such a node goes on its own, outside.
  const inside = group !== undefined && (REPEAT_STEP_TYPES.includes(type) || options.block !== undefined);
  const node: WorkflowNode = {
    id,
    type,
    config: options.block ? callConfig(options.block) : defaultConfig(type, options.words),
    position: { x: Math.round(options.position.x), y: Math.round(options.position.y) },
    ...(inside ? { group } : {}),
  };
  let next: WorkflowDefinition = { ...definition, nodes: [...definition.nodes, node] };
  // Nothing leads into a trigger or into the clean-up's entry, and nothing into a group's first step.
  if (parent && !into && (inside || parent.group === undefined) && !isTriggerType(type) && type !== CLEANUP_ENTRY_TYPE) next = connect(next, parent.id, id);
  return { definition: withNearestPick(next, id), id };
}

/** The first session pick a run reaches after the look: what a look that has just been added looks for. Null when none runs after it. */
export function nearestPick(definition: Pick<WorkflowDefinition, "nodes" | "edges">, lookId: string): string | null {
  const types = new Map(definition.nodes.map((node) => [node.id, node.type] as const));
  const seen = new Set([lookId]);
  let rank = [lookId];
  while (rank.length > 0) {
    const next = definition.edges.filter((edge) => rank.includes(edge.from) && !seen.has(edge.to)).map((edge) => edge.to);
    const pick = next.find((id) => types.get(id) === "session.pick");
    if (pick !== undefined) return pick;
    for (const id of next) seen.add(id);
    rank = [...new Set(next)];
  }
  return null;
}

/** A look that has just been added looks for the session pick that runs next after it. With none there yet, the save asks for one. */
function withNearestPick(definition: WorkflowDefinition, id: string): WorkflowDefinition {
  const node = definition.nodes.find((candidate) => candidate.id === id);
  const pick = node?.type === "session.look" ? nearestPick(definition, id) : null;
  return node && pick !== null ? replaceNode(definition, id, { ...node, config: { ...node.config, pick } }) : definition;
}

/** A repeat group with no step in it yet: a step added after it goes inside, as its first. */
export function isEmptyGroup(definition: Pick<WorkflowDefinition, "nodes">, node: WorkflowNode): boolean {
  return node.type === REPEAT_TYPE && !definition.nodes.some((candidate) => candidate.group === node.id);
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
  if (!nodeId) return null;
  if (cleanupNodeIds(definition).has(nodeId)) return CLEANUP_STEP_TYPES;
  const node = definition.nodes.find((candidate) => candidate.id === nodeId);
  return node && (node.group !== undefined || isEmptyGroup(definition, node)) ? REPEAT_STEP_TYPES : null;
}

/** Where a node added after `parent` goes: one rank below, beside any children it has. */
export function positionAfter(definition: Pick<WorkflowDefinition, "nodes" | "edges">, parentId: string): Point {
  const parent = definition.nodes.find((node) => node.id === parentId);
  if (!parent) return { x: 0, y: 0 };
  // An empty group's first step goes under its header.
  if (isEmptyGroup(definition, parent)) return { x: parent.position.x + FRAME_PAD, y: parent.position.y + FRAME_HEADER };
  const children = definition.edges.filter((edge) => edge.from === parentId && !isAgainEdge(definition, edge)).length;
  // Below a group's frame, not below the group's own position at its top.
  const bottom = parent.type === REPEAT_TYPE ? frameBox(definition, parent).y + frameBox(definition, parent).height : parent.position.y + NODE_HEIGHT;
  return { x: parent.position.x + children * (NODE_WIDTH + SIBLING_GAP), y: bottom + RANK_GAP };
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
export function insertBetween(definition: WorkflowDefinition, edgeId: string, type: string, words?: NodeWords, block?: WorkflowBlock): { definition: WorkflowDefinition; id: string } | null {
  const edge = definition.edges.find((candidate) => candidate.id === edgeId);
  if (!edge || isTriggerType(type) || type === CLEANUP_ENTRY_TYPE) return null;
  const from = definition.nodes.find((node) => node.id === edge.from);
  const to = definition.nodes.find((node) => node.id === edge.to);
  if (!from || !to) return null;
  // An edge inside a repeat group takes only what a group holds; the new node goes in it.
  const inside = from.group !== undefined && from.group === to.group;
  if (inside && !block && !REPEAT_STEP_TYPES.includes(type)) return null;
  const id = newNodeId(definition, type);
  // The new node takes the target's place and everything from the target on moves down
  // a rank, so a layout somebody arranged by hand stays as they left it.
  const node: WorkflowNode = { id, type, config: block ? callConfig(block) : defaultConfig(type, words), position: { ...to.position }, ...(inside ? { group: from.group } : {}) };
  const shifted = shiftDown(definition, to.id, NODE_HEIGHT + RANK_GAP);
  const kept = shifted.edges.filter((candidate) => candidate.id !== edgeId);
  // The mark stays on the half that leaves the original source; the new step's own edge is not marked.
  const first: WorkflowEdge = { id: edge.id, from: edge.from, to: id, when: edge.when, ...(edge.main ? { main: true as const } : {}) };
  const withFirst: WorkflowDefinition = { ...shifted, nodes: [...shifted.nodes, node], edges: [...kept, first] };
  const second: WorkflowEdge = { id: newEdgeId(withFirst), from: id, to: edge.to, when: nextCondition(withFirst, node) };
  return { definition: withNearestPick({ ...withFirst, edges: [...withFirst.edges, second] }, id), id };
}

/**
 * Moves `start` and every node reachable from it down by `dy`. A repeat group's "again" is not
 * followed (it leads back up); a group whose steps moved grew by `dy`, so what follows the
 * group moves too, and the group's own place at its top stays.
 */
function shiftDown(definition: WorkflowDefinition, start: string, dy: number): WorkflowDefinition {
  const moved = new Set<string>([start]);
  const stack = [start];
  const byId = new Map(definition.nodes.map((node) => [node.id, node] as const));
  const grown = new Set<string>();
  const follow = (to: string): void => {
    if (moved.has(to)) return;
    moved.add(to);
    stack.push(to);
  };
  while (stack.length > 0) {
    const at = stack.pop();
    if (at === undefined) break;
    const group = byId.get(at)?.group;
    if (group !== undefined && !grown.has(group)) {
      grown.add(group);
      for (const edge of definition.edges) if (edge.from === group && !isAgainEdge(definition, edge)) follow(edge.to);
    }
    for (const edge of definition.edges) if (edge.from === at && !isAgainEdge(definition, edge)) follow(edge.to);
  }
  return { ...definition, nodes: definition.nodes.map((node) => (moved.has(node.id) ? { ...node, position: { x: node.position.x, y: node.position.y + dy } } : node)) };
}

/** Removing a repeat group removes the steps in its frame with it. */
export function removeNodes(definition: WorkflowDefinition, ids: readonly string[]): WorkflowDefinition {
  if (ids.length === 0) return definition;
  const gone = new Set(ids);
  for (const node of definition.nodes) if (node.group !== undefined && gone.has(node.group)) gone.add(node.id);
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
  // A failure edge cannot be a node's main path, so the mark goes when the edge becomes one.
  return {
    ...definition,
    edges: definition.edges.map((edge) => {
      if (edge.id !== edgeId) return edge;
      const { main: _main, ...rest } = edge;
      return when === "failure" || !edge.main ? { ...rest, when } : { ...rest, when, main: true as const };
    }),
  };
}

/**
 * Puts nodes where they were dropped. A repeat group's position is its frame's corner: moving
 * the frame moves the steps in it by as much, unless they were dropped somewhere themselves.
 */
export function moveNodes(definition: WorkflowDefinition, positions: ReadonlyMap<string, Point>): WorkflowDefinition {
  if (positions.size === 0) return definition;
  const shift = new Map<string, Point>();
  for (const node of definition.nodes) {
    const at = positions.get(node.id);
    if (!at || node.type !== REPEAT_TYPE) continue;
    const frame = frameBox(definition, node);
    shift.set(node.id, { x: at.x - frame.x, y: at.y - frame.y });
  }
  return {
    ...definition,
    nodes: definition.nodes.map((node) => {
      const at = positions.get(node.id);
      if (at) return { ...node, position: { x: Math.round(at.x), y: Math.round(at.y) } };
      const by = node.group === undefined ? undefined : shift.get(node.group);
      return by ? { ...node, position: { x: Math.round(node.position.x + by.x), y: Math.round(node.position.y + by.y) } } : node;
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

/**
 * A workflow that arranges itself (`layout: "auto"`) is placed again after every change, by the
 * same rule the server runs when it saves one. Any other workflow is returned as it is.
 */
export function withAutoLayout(definition: WorkflowDefinition): WorkflowDefinition {
  return definition.layout === WORKFLOW_LAYOUT_AUTO ? autoLayout(definition) : definition;
}

/** Turns "arrange automatically" on, placing every card at once, or off, which keeps the cards where they are. */
export function setAutoLayout(definition: WorkflowDefinition, on: boolean): WorkflowDefinition {
  if (!on) {
    const { layout: _layout, ...rest } = definition;
    return rest;
  }
  return autoLayout({ ...definition, layout: WORKFLOW_LAYOUT_AUTO });
}

/** Marks an edge as the main path out of its node, which clears the mark on the node's other edges; `on` false clears it. */
export function setEdgeMain(definition: WorkflowDefinition, edgeId: string, on: boolean): WorkflowDefinition {
  const target = definition.edges.find((edge) => edge.id === edgeId);
  if (!target || (on && target.when === "failure")) return definition;
  return {
    ...definition,
    edges: definition.edges.map((edge) => {
      if (edge.from !== target.from) return edge;
      const { main: _main, ...rest } = edge;
      return edge.id === edgeId && on ? { ...rest, main: true as const } : rest;
    }),
  };
}

/** Two boxes overlap on screen. */
function overlaps(left: { x: number; y: number; width: number; height: number }, right: { x: number; y: number; width: number; height: number }): boolean {
  return left.x < right.x + right.width && right.x < left.x + left.width && left.y < right.y + right.height && right.y < left.y + left.height;
}

/** Lays the graph out again only when a card now covers another. */
export function layoutIfCrowded(definition: WorkflowDefinition): WorkflowDefinition {
  // A card covering another of its own graph: a frame and the cards it frames are not crowded.
  const { nodes } = definition;
  const boxes = boxesOf(definition);
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const left = nodes[i];
      const right = nodes[j];
      if (!left || !right || left.group !== right.group) continue;
      const a = boxes.get(left.id);
      const b = boxes.get(right.id);
      if (a && b && overlaps(a, b)) return autoLayout(definition);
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
