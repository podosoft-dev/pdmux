import { approvalApprovers, approvalGrants, effectiveEdges, sessionNodeOf, type WorkflowEdge, type WorkflowNode } from "@pdmux/core";
import { APPROVAL_GATE_NOTE } from "@pdmux/mcp";

import { AppException } from "../common/app-exception";
import { APPROVAL, followed, groupsAround, type FollowedGraph, type Graph } from "./approval-groups";

/** Nothing saved yet: what a new workflow is checked against. */
export const NO_WORKFLOW: Graph = { nodes: [], edges: [] };

/**
 * Whether a save would add a permission an approval grants, or send one to another session.
 *
 * ⚠ A GRANT IS A PERSON'S, END TO END. Only a person on the run's page chooses an answer that
 * grants something, so a credential an AI holds may not write one either: not a new approval
 * that grants, not a grant added to an option, and not a grant pointed at another session —
 * by naming another pick, by giving the approval another pick before it, or by changing what
 * the pick it grants to picks. An approval that grants stays exactly as a person saved it,
 * and so does its pick. Taking a grant away is fine: that is less than a person allowed.
 */
export function grantChange(before: Graph, after: Graph): { reason: string; approval: string } | null {
  const was = new Map(before.nodes.map((node) => [node.id, node] as const));
  // ⚠ WHO MAY ANSWER IS A PERSON'S TOO. A key names nobody new: not on a new approval, not added to
  // an existing one. Taking a name away is fine, as taking a grant away is.
  for (const node of after.nodes) {
    if (node.type !== APPROVAL) continue;
    const old = was.get(node.id);
    const had = new Set(old?.type === APPROVAL ? approvalApprovers(old.config) : []);
    if (approvalApprovers(node.config).some((id) => !had.has(id))) return { reason: `It names who may answer the approval ${node.id}`, approval: node.id };
  }
  for (const node of after.nodes) {
    if (node.type !== APPROVAL || approvalGrants(node.config).size === 0) continue;
    const old = was.get(node.id);
    if (!old || old.type !== APPROVAL) return { reason: `It adds the approval ${node.id}, which grants a permission`, approval: node.id };
    if (canonical(grantsOf(old)) !== canonical(grantsOf(node))) return { reason: `It changes what the approval ${node.id} grants`, approval: node.id };
    const pick = sessionNodeOf(after, node);
    const oldPick = sessionNodeOf(before, old);
    if (pick !== oldPick) return { reason: `It sends what the approval ${node.id} grants to another session`, approval: node.id };
    const pickNow = after.nodes.find((candidate) => candidate.id === pick);
    const pickThen = before.nodes.find((candidate) => candidate.id === oldPick);
    if (!pickNow || !pickThen || canonical(settingsOf(pickNow)) !== canonical(settingsOf(pickThen))) {
      return { reason: `It changes which session the approval ${node.id} grants to`, approval: node.id };
    }
  }
  return null;
}

/** An approval's grants by option, as a list the canonical form compares. */
function grantsOf(node: WorkflowNode): Array<[string, string[]]> {
  return [...approvalGrants(node.config)].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Refuses a save that adds or redirects a grant, with the reason and the gate's note. */
export function assertGrantsKept(before: Graph, after: Graph): void {
  const changed = grantChange(before, after);
  if (changed) throw new AppException("APPROVAL_NEEDS_PERSON", `${changed.reason}. ${APPROVAL_GATE_NOTE}`, 403, { approval: changed.approval });
}

/**
 * Whether a change a credential an AI holds is making would let a run past a person's gate
 * without anyone deciding it — and if so, how. `before` is what is there now (the current
 * version, or a run's own copy); `after` is what the change would leave.
 *
 * ⚠ THE GATE CAN BE GONE AROUND WITHOUT DECIDING. Only a key allowed to approve decides one
 * (never on a run it started), but deleting one, editing what it asks or which option leads
 * on, reconnecting its edges, or adding a path that reaches its downstream steps another way
 * all get a run past it just the same, and that holds for an allowed key too.
 * So an existing approval must keep its settings and every edge it had, gain no new way out,
 * and stay the only way from a trigger to whatever it guarded. A start approval must stay
 * on. Adding approvals, and edges into one, is fine: that makes more of the flow pass a gate.
 *
 * Reachability ignores what an edge's `when` says: a branch the run might not take is still
 * a way around. That over-refuses rather than under-refuses, which is the side to err on.
 *
 * ⚠ A DEFAULT BRANCH IS AN EDGE TOO. A default for every step's `failure`, or for an approval's
 * own answer, is a way around or out that no line on the canvas shows. So both sides are compared
 * as a run follows them: with the edges their defaults give (`effectiveEdges`).
 *
 * ⚠ AN APPROVAL INSIDE A REPEAT GROUP GUARDS WHAT FOLLOWS THE GROUP, the groups around that one too
 * (`approval-groups.ts`).
 */
export function approvalWeakening(given: Graph, changed: Graph): { reason: string; approval?: string } | null {
  const before = followed(given);
  const after = followed(changed);
  if (asksBeforeStart(before) && !asksBeforeStart(after)) return { reason: "It stops asking a person before a run starts" };
  const granted = grantChange(before, after);
  if (granted) return granted;
  const kept = new Map(after.nodes.map((node) => [node.id, node] as const));
  for (const gate of before.nodes.filter((node) => node.type === APPROVAL)) {
    const now = kept.get(gate.id);
    if (!now) return { reason: `It takes out the approval ${gate.id}`, approval: gate.id };
    if (canonical(settingsOf(now)) !== canonical(settingsOf(gate))) return { reason: `It changes the approval ${gate.id}`, approval: gate.id };
    const had = new Set(before.edges.filter((edge) => touches(edge, gate.id)).map(edgeKey));
    const has = new Set(after.edges.filter((edge) => touches(edge, gate.id)).map(edgeKey));
    for (const key of had) if (!has.has(key)) return { reason: `It reconnects the approval ${gate.id}`, approval: gate.id };
    for (const edge of after.edges) {
      if (edge.from === gate.id && !had.has(edgeKey(edge))) return { reason: `It adds a way out of the approval ${gate.id}`, approval: gate.id };
    }
    const guarded = reachable(stepsOf(before), [gate.id, ...endsAround(before, gate.id).map((end) => end.edge.to)], null);
    guarded.delete(gate.id);
    for (const steps of [stepsOf, stepsPastGroupsOf(gate.id)]) {
      const aroundBefore = reachable(steps(before), triggersOf(before), gate.id);
      const aroundAfter = reachable(steps(after), triggersOf(after), gate.id);
      for (const node of guarded) {
        if (aroundAfter.has(node) && !aroundBefore.has(node)) {
          return { reason: `It lets ${node} run without passing the approval ${gate.id}`, approval: gate.id };
        }
      }
    }
    // An answer with no edge of its own, and one that asks for another pass at the last one, ends the group. Where that leads is the answer's way out.
    const ledBefore = endedInto(before, gate.id);
    const ledAfter = endedInto(after, gate.id);
    for (const node of guarded) {
      if (ledAfter.has(node) && !ledBefore.has(node)) return { reason: `It gives an answer of the approval ${gate.id} a way to ${node} through its group`, approval: gate.id };
    }
  }
  return null;
}

/** The ends of the groups around `nodeId`. */
function endsAround(graph: FollowedGraph, nodeId: string): FollowedGraph["ends"] {
  const around = groupsAround(graph, nodeId);
  return graph.ends.filter((end) => around.includes(end.group));
}

/** Every way from step to step. */
const stepsOf = (graph: FollowedGraph): readonly WorkflowEdge[] => [...graph.steps, ...graph.ends.map((end) => end.edge)];

/**
 * The same without the ends of the groups around the approval `gate`: an approval in a group guards what follows the
 * group, also when only some of the ways through a pass meet it. A new line there that passes the whole group is a way
 * around it, though the group could already end without it.
 */
const stepsPastGroupsOf = (gate: string) => (graph: FollowedGraph): readonly WorkflowEdge[] => {
  const around = groupsAround(graph, gate);
  return [...graph.steps, ...graph.ends.filter((end) => !around.includes(end.group)).map((end) => end.edge)];
};

/** What follows when a pass ends at the step `nodeId` itself. */
function endedInto(graph: FollowedGraph, nodeId: string): Set<string> {
  return reachable(stepsOf(graph), graph.ends.filter((end) => end.edge.from === nodeId).map((end) => end.edge.to), null);
}

/** Refuses with the reason and the note every tool result shares. */
export function assertGateKept(before: Graph, after: Graph): void {
  const weakened = approvalWeakening(before, after);
  if (weakened) {
    throw new AppException("APPROVAL_NEEDS_PERSON", `${weakened.reason}. ${APPROVAL_GATE_NOTE}`, 403, weakened.approval ? { approval: weakened.approval } : undefined);
  }
}

/** A step of the run being continued, as far as an approval's answer goes. */
interface AnsweredStep {
  nodeId: string;
  status: string;
  branch: string | null;
  decision: unknown;
  pass?: number;
}

/**
 * The approval a continue from `nodeId` would pass without anybody having granted it in the run it
 * continues, or null. An approval the continue runs again asks again; one it carries was granted
 * only when somebody answered it and the answer leads on to the step continued from. Answered the
 * other way, timed out, skipped or never reached: not granted.
 */
export function continuePastApproval(definition: Graph, steps: readonly AnsweredStep[], nodeId: string): string | null {
  const graph = followed(definition);
  const node = graph.nodes.find((candidate) => candidate.id === nodeId);
  // The engine refuses a step that is not there on its own (`NODE_NOT_FOUND`).
  if (!node) return null;
  // Inside a group, the pass starts again at the group: everything in it runs again.
  const from = groupsAround(graph, node.id).at(-1) ?? node.id;
  const ways = stepsOf(graph);
  const again = reachable(ways, [from], null);
  for (const gate of graph.nodes) {
    if (gate.type !== APPROVAL || again.has(gate.id) || !reachable(ways, [gate.id], null).has(from)) continue;
    const step = steps.filter((candidate) => candidate.nodeId === gate.id).sort((a, b) => (b.pass ?? 0) - (a.pass ?? 0))[0];
    if (step?.status === "succeeded" && step.decision) {
      // An answer with no edge of its own ends the pass, and leads on from the end of the group.
      const drawn = graph.edges.filter((edge) => edge.from === gate.id && edge.when === step.branch);
      const answer = (drawn.length > 0 ? drawn : graph.ends.map((end) => end.edge).filter((edge) => edge.from === gate.id)).map((edge) => edge.to);
      if (reachable(ways, answer, null).has(from)) continue;
    }
    return gate.id;
  }
  return null;
}

/**
 * The approval that passing over the step `nodeId` by its branch `branch` goes around, or null.
 *
 * ⚠ THE WAY A STEP CHOOSES CAN BE THE WAY PAST AN APPROVAL. An AI decision, a condition or a command says here whether a person is
 * asked: one branch goes on, another goes through an approval to the same steps. Whoever names the first branch in the step's
 * place has decided that nobody is asked. So it is one that another branch of the step leads to, in this pass, and that guards
 * something the named branch reaches without it. ⚠ NOT ONE THAT ONLY THE NAMED BRANCH LEADS TO: what is drawn beside an approval
 * runs beside it whenever the step ends that way, and the question is still asked.
 */
export function skipAroundApproval(definition: Graph, nodeId: string, branch: string): string | null {
  const graph = followed(definition);
  const ways = stepsOf(graph);
  const around = groupsAround(graph, nodeId);
  const inner = around[0];
  const drawn = effectiveEdges(definition).filter((edge) => edge.from === nodeId);
  const left = inner === undefined ? [] : effectiveEdges(definition).filter((edge) => edge.from === inner && edge.when === branch);
  // As the engine follows a branch: the step's own edge, its group's, and its `success` edge where neither is drawn.
  const named = drawn.filter((edge) => edge.when === branch);
  const takes = named.length > 0 ? named : left.length > 0 ? left : drawn.filter((edge) => edge.when === "success");
  const taken = takes.map((edge) => edge.to);
  // The pass may end here, and then the run goes on from where the group ends.
  const ends = inner !== undefined && (taken.length === 0 || taken.includes(inner)) ? graph.ends.filter((end) => end.edge.from === nodeId).map((end) => end.edge.to) : [];
  const own = (edge: Pick<WorkflowEdge, "from" | "to">): boolean => edge.from === nodeId && taken.includes(edge.to) && !drawn.some((other) => other.to === edge.to && !takes.includes(other));
  // Another pass asks again: an approval met only in it is not one this step leads to now.
  const ahead = reachable(ways.filter((edge) => !around.includes(edge.to) && !own(edge)), [nodeId], null);
  for (const gate of graph.nodes) {
    if (gate.type !== APPROVAL || gate.id === nodeId || !ahead.has(gate.id)) continue;
    const guarded = reachable(ways, [gate.id, ...endsAround(graph, gate.id).map((end) => end.edge.to)], null);
    guarded.delete(gate.id);
    const reached = reachable(ways, [...taken, ...ends], gate.id);
    if ([...guarded].some((id) => reached.has(id))) return gate.id;
  }
  return null;
}

/** As the engine decides it when it makes a run: asked for, or a webhook by default. */
function asksBeforeStart(definition: Graph): boolean {
  const trigger = definition.nodes.find((node) => node.type.startsWith("trigger."));
  return definition.requireStartApproval ?? trigger?.type === "trigger.webhook";
}

/** Everything about a node that changes what it does; its name and place on the canvas do not. */
function settingsOf(node: WorkflowNode): unknown {
  return { type: node.type, config: node.config, timeoutMs: node.timeoutMs ?? null, retry: node.retry ?? null, onError: node.onError ?? null };
}

function touches(edge: WorkflowEdge, nodeId: string): boolean {
  return edge.from === nodeId || edge.to === nodeId;
}

/** An edge by what it connects; its id is a name. */
function edgeKey(edge: WorkflowEdge): string {
  return `${edge.from}\u0000${edge.to}\u0000${edge.when}`;
}

function triggersOf(definition: Pick<Graph, "nodes">): string[] {
  return definition.nodes.filter((node) => node.type.startsWith("trigger.")).map((node) => node.id);
}

/** The nodes reachable from `from` along `edges`, never entering `avoid`. */
function reachable(edges: readonly WorkflowEdge[], from: readonly string[], avoid: string | null): Set<string> {
  const next = new Map<string, string[]>();
  for (const edge of edges) next.set(edge.from, [...(next.get(edge.from) ?? []), edge.to]);
  const seen = new Set<string>();
  const queue = from.filter((id) => id !== avoid);
  while (queue.length > 0) {
    const id = queue.shift() as string;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const to of next.get(id) ?? []) if (to !== avoid && !seen.has(to)) queue.push(to);
  }
  return seen;
}

/** JSON with object keys sorted, so the same settings written in another order compare equal. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
