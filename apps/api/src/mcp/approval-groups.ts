import {
  APPROVAL_TIMEOUT_BRANCH, branchLeaves, edgeConditions, effectiveEdges, hasBranchEdge, REPEAT_TYPE, repeatBody, SESSION_CHECK_BRANCHES, TASK_WAIT_BRANCHES, type WorkflowDefinition, type WorkflowEdge,
  type WorkflowNode,
} from "@pdmux/core";

/**
 * How a run goes into, through and out of a repeat group (docs/WORKFLOWS.md §5.5), as edges from step to step, for the
 * questions about an approval inside one (`approval-gate.ts`): what it guards, and what skipping the group passes over.
 */

export type Graph = Pick<WorkflowDefinition, "nodes" | "edges" | "requireStartApproval" | "defaults">;

/** The approval node, as the engine runs it. */
export const APPROVAL = "approval";

/** A group's end of its own accord, drawn from a step inside that a pass can end at. */
interface GroupEnd {
  group: string;
  edge: WorkflowEdge;
}

/** A graph as a run follows it. */
export interface FollowedGraph extends Graph {
  /** The ends of the groups; `edges` has the other ways, and the group node keeps its drawn ends there for the comparison of an approval's own edges. */
  ends: GroupEnd[];
  /** Every way from step to step but `ends`: what is reached is read from these. */
  steps: WorkflowEdge[];
}

type End = "done" | "exhausted";
/** The edges a group's own ends follow: `done` and `exhausted`, and `success` where the end has none of its own. */
const OWN_ENDS = new Set(["done", "exhausted", "success"]);

/**
 * The graph as a run follows it: its drawn edges, those its default branches give, from each
 * repeat group into the step every pass starts at, and a group's ways out from the steps inside
 * that take them (`groupWays`, `groupEnds`). No edge is drawn into a group, and without it the steps
 * in a group read as reached by nothing: a way past an approval inside one would go unseen.
 */
export function followed(graph: Graph): FollowedGraph {
  const entries = graph.nodes.flatMap((node): WorkflowEdge[] => {
    if (node.type !== REPEAT_TYPE) return [];
    const entry = repeatBody(graph, node.id).entry;
    return entry ? [{ id: `enter-${node.id}`, from: node.id, to: entry, when: "success" }] : [];
  });
  const effective = effectiveEdges(graph);
  const ways = groupWays(graph, effective);
  const groups = new Set(graph.nodes.filter((node) => node.type === REPEAT_TYPE).map((node) => node.id));
  const others = effective.filter((edge) => !ways.moved.has(edge));
  return {
    ...graph,
    edges: [...others, ...ways.edges, ...entries],
    ends: groupEnds(graph, effective, groups),
    steps: [...others.filter((edge) => !groups.has(edge.from) || !OWN_ENDS.has(edge.when)), ...ways.edges.filter((edge) => edge.when !== "success"), ...entries],
  };
}

/** How a group ends on its own, after a pass ran its course; no step inside takes these. */
const GROUP_ENDS = new Set(["done", "exhausted"]);

/**
 * ⚠ A STEP INSIDE A REPEAT LEAVES THROUGH ITS GROUP. A branch it draws no edge for ends the group
 * with that branch when the group has an edge for it, drawn or a default, and a failure it leaves
 * unhandled fails the group (`branchLeaves`, the engine's own answer; docs §5.5). Left on the group
 * node, such a way reads as open to anything that reaches the group: an approval's `timeout` or
 * `failure` way added to its group was no new way out of it, and a step only its answer leads to
 * past the group read as reached around it. So each such way is drawn from every step inside that
 * takes it, as if the step had drawn it; the group keeps only its own ends (`GROUP_ENDS`). Its
 * failure way is then read as reached only from the steps inside, though a group that cannot start
 * fails too: that refuses more, not less.
 */
function groupWays(graph: Graph, effective: readonly WorkflowEdge[]): { edges: WorkflowEdge[]; moved: Set<WorkflowEdge> } {
  const edges: WorkflowEdge[] = [];
  const moved = new Set<WorkflowEdge>();
  for (const node of graph.nodes) {
    if (node.group === undefined || node.type === REPEAT_TYPE) continue;
    for (const branch of edgeConditions(node, graph)) {
      if (hasBranchEdge(graph, node, branch) || !branchLeaves(graph, node, branch)) continue;
      for (const edge of effective) {
        if (edge.from !== node.group || edge.when !== branch) continue;
        edges.push({ id: `${edge.id}-${node.id}`, from: node.id, to: edge.to, when: branch });
        if (!GROUP_ENDS.has(branch)) moved.add(edge);
      }
    }
  }
  return { edges, moved };
}

/**
 * The groups' own ends, each drawn from the steps inside that a pass can end at. ⚠ LEFT ON THE GROUP NODE, they read as open
 * to anything that reaches the group, and what follows the group as reached around an approval in it: no approval inside a
 * group guarded a step after it.
 */
function groupEnds(graph: Graph, effective: readonly WorkflowEdge[], groups: ReadonlySet<string>): GroupEnd[] {
  return [...groups].flatMap((group) => {
    const last = lastSteps(graph, effective, group, new Set());
    return (["done", "exhausted"] as const).flatMap((end) =>
      [...last[end]].flatMap((from) => endEdges(effective, group, end).map((edge) => ({ group, edge: { ...edge, id: `${edge.id}-${end}-${from}`, from } }))));
  });
}

/** The edges a run takes out of `group` when it ends `end`. */
function endEdges(effective: readonly WorkflowEdge[], group: string, end: End): WorkflowEdge[] {
  const named = effective.filter((edge) => edge.from === group && edge.when === end);
  return named.length > 0 ? named : effective.filter((edge) => edge.from === group && edge.when === "success");
}

/** The steps a pass of `group` can end at: `exhausted` after one that asks for another pass, `done` after one nothing follows. A group inside ends at its own last steps. */
function lastSteps(graph: Graph, effective: readonly WorkflowEdge[], group: string, within: ReadonlySet<string>): Record<End, Set<string>> {
  const last = { done: new Set<string>(), exhausted: new Set<string>() };
  if (within.has(group)) return last;
  for (const node of graph.nodes) {
    if (node.group !== group) continue;
    if (node.type !== REPEAT_TYPE) {
      if (effective.some((edge) => edge.from === node.id && edge.to === group)) last.exhausted.add(node.id);
      if (endsQuietly(graph, node)) last.done.add(node.id);
      continue;
    }
    const inner = lastSteps(graph, effective, node.id, new Set([...within, group]));
    for (const end of ["done", "exhausted"] as const) {
      const edges = endEdges(effective, node.id, end);
      for (const step of inner[end]) {
        if (edges.length === 0) last.done.add(step);
        if (edges.some((edge) => edge.to === group)) last.exhausted.add(step);
      }
    }
  }
  return last;
}

/** Whether `node`, a step in a group, can finish with nothing after it in the pass, as `repeatFrontier` follows it. */
function endsQuietly(graph: Graph, node: WorkflowNode): boolean {
  const conditions = edgeConditions(node, graph);
  // A hand-over ends the run, not the pass. A step with a `success` edge follows it on any branch it draws no edge for.
  if (conditions.length === 0 || hasBranchEdge(graph, node, "success")) return false;
  if (node.onError === "continue" && !hasBranchEdge(graph, node, "failure")) return true;
  const taken = alwaysTaken(node, conditions);
  return taken.length === 0 || taken.some((branch) => !branchLeaves(graph, node, branch));
}

/** The branches `node` ends with whether or not an edge leaves them. The others the engine takes only where one does, and fails or goes on as before without. */
function alwaysTaken(node: WorkflowNode, conditions: readonly string[]): string[] {
  const named = conditions.filter((branch) => branch !== "success" && branch !== "failure");
  const onlyDrawn: Record<string, readonly string[]> = {
    "host.exec": named,
    "agent.wait": TASK_WAIT_BRANCHES,
    "agent.task": TASK_WAIT_BRANCHES,
    "session.check": SESSION_CHECK_BRANCHES.filter((branch) => branch !== "pass"),
    [APPROVAL]: [APPROVAL_TIMEOUT_BRANCH],
  };
  const not = onlyDrawn[node.type] ?? [];
  return named.filter((branch) => !not.includes(branch));
}

/** The repeat groups around the step `nodeId`, the nearest first. */
export function groupsAround(graph: Pick<Graph, "nodes">, nodeId: string): string[] {
  const around: string[] = [];
  let at = graph.nodes.find((node) => node.id === nodeId)?.group;
  while (at !== undefined && !around.includes(at)) {
    around.push(at);
    const group = at;
    at = graph.nodes.find((node) => node.id === group)?.group;
  }
  return around;
}

/** The approvals the repeat group `groupId` holds, those of a group inside it too. */
export function approvalsIn(graph: Pick<Graph, "nodes">, groupId: string): string[] {
  return graph.nodes.filter((node) => node.type === APPROVAL && groupsAround(graph, node.id).includes(groupId)).map((node) => node.id);
}
