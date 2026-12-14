import { approvalGrants, effectiveEdges, REPEAT_TYPE, repeatBody, sessionNodeOf, type WorkflowDefinition, type WorkflowEdge, type WorkflowNode } from "@pdmux/core";
import { APPROVAL_GATE_NOTE } from "@pdmux/mcp";

import { AppException } from "../common/app-exception";

/** The approval node, as the engine runs it. */
const APPROVAL = "approval";

type Graph = Pick<WorkflowDefinition, "nodes" | "edges" | "requireStartApproval" | "defaults">;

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
    const guarded = reachable(before, [gate.id], null);
    guarded.delete(gate.id);
    const aroundBefore = reachable(before, triggersOf(before), gate.id);
    const aroundAfter = reachable(after, triggersOf(after), gate.id);
    for (const node of guarded) {
      if (aroundAfter.has(node) && !aroundBefore.has(node)) {
        return { reason: `It lets ${node} run without passing the approval ${gate.id}`, approval: gate.id };
      }
    }
  }
  return null;
}

/**
 * The graph as a run follows it: its drawn edges, those its default branches give, and from each
 * repeat group into the step every pass starts at. No edge is drawn there, and without it the
 * steps in a group read as reached by nothing: a way past an approval inside one would go unseen.
 */
function followed(graph: Graph): Graph {
  const entries = graph.nodes.flatMap((node): WorkflowEdge[] => {
    if (node.type !== REPEAT_TYPE) return [];
    const entry = repeatBody(graph, node.id).entry;
    return entry ? [{ id: `enter-${node.id}`, from: node.id, to: entry, when: "success" }] : [];
  });
  return { ...graph, edges: [...effectiveEdges(graph), ...entries] };
}

/** Refuses with the reason and the note every tool result shares. */
export function assertGateKept(before: Graph, after: Graph): void {
  const weakened = approvalWeakening(before, after);
  if (weakened) {
    throw new AppException("APPROVAL_NEEDS_PERSON", `${weakened.reason}. ${APPROVAL_GATE_NOTE}`, 403, weakened.approval ? { approval: weakened.approval } : undefined);
  }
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

function triggersOf(definition: Graph): string[] {
  return definition.nodes.filter((node) => node.type.startsWith("trigger.")).map((node) => node.id);
}

/** The nodes reachable from `from` along edges, never entering `avoid`. */
function reachable(definition: Graph, from: readonly string[], avoid: string | null): Set<string> {
  const next = new Map<string, string[]>();
  for (const edge of definition.edges) next.set(edge.from, [...(next.get(edge.from) ?? []), edge.to]);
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
