import { edgeConditions, effectiveEdges, failureTaken, nodeTemplateTexts, REPEAT_TYPE, takenEdges, templatePaths, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";

import { nodeActs } from "./run-acts";

/**
 * What a server does with a run while its automated input is turned off (`flags.automation`): which steps it refuses, and whether a
 * `session.look` leads to nothing but them.
 */

/**
 * The session steps that go on without it. `agent.judge` runs a command, `agent.run` a job, `session.check` asks the host a question,
 * `session.look` only reads, `session.tag` names what the run holds and `lease.release` gives a session back: none sends input to one.
 */
const WITHOUT_INPUT: ReadonlySet<string> = new Set(["lease.release", "session.look", "agent.judge", "agent.run", "session.check", "session.tag"]);

/** Whether a server whose automated input is turned off refuses this kind of step (`AUTOMATION_DISABLED`). */
export function needsInput(type: string): boolean {
  return (type.startsWith("session.") || type.startsWith("agent.")) && !WITHOUT_INPUT.has(type);
}

/** The kinds that always end on one of their named branches, so their `success` edge is taken by a branch without an edge and by nothing else. */
const ALWAYS_NAMED: ReadonlySet<string> = new Set(["agent.judge", "approval", "condition", "session.look"]);

/**
 * Whether a run that goes on from `look` by `branch` can only fail while automated input is off, and loses nothing when the look says so
 * now: every way on comes to a step that is refused, and nothing on it is of use for anything but the choice of a session.
 *
 * ⚠ NOTHING THAT WOULD HAVE WORKED IS REFUSED. The run goes on as ever where one way on
 * - ends, or hands the run to a person, before such a step;
 * - has a step that does something of its own (a notice, a job, a command not marked `readOnly`). One whose output the pick's `prefer`
 *   reads, also through another step, is there for the choice, whatever its kind;
 * - comes to a refused step whose failure the workflow follows (`failureTaken`): its author drew what happens then;
 * - goes into a repeat group or back to its own, whose passes are not followed here.
 *
 * Where a step of the choice leads when it fails itself is not counted: it is asked in order to answer.
 */
export function onlyLeadsToInput(definition: WorkflowDefinition, look: WorkflowNode, branch: string, pass = 0): boolean {
  const byId = new Map(definition.nodes.map((node) => [node.id, node] as const));
  const edges = new Map(effectiveEdges(definition).map((edge) => [edge.id, edge.to] as const));
  const choosing = readFor(byId, look.config.pick);
  const known = new Map<string, boolean>();

  const next = (node: WorkflowNode, taken: string | null): boolean => {
    const to = takenEdges(definition, node, { phase: "succeeded", branch: taken }).edges.map((id) => edges.get(id) ?? "");
    return to.length > 0 && to.every(refused);
  };
  const refused = (id: string): boolean => {
    const before = known.get(id);
    if (before !== undefined) return before;
    // A way that comes back to itself ends nowhere near a pick: it is none of those this is about.
    known.set(id, false);
    const node = byId.get(id);
    const answer = node !== undefined && node.type !== REPEAT_TYPE && leadsThere(node);
    known.set(id, answer);
    return answer;
  };
  const leadsThere = (node: WorkflowNode): boolean => {
    if (needsInput(node.type)) return !failureTaken(definition, node, node.group !== undefined && node.group === look.group ? pass : 0);
    if (nodeActs(node) && !choosing.has(node.id)) return false;
    const named = edgeConditions(node, definition).filter((when) => when !== "success" && when !== "failure");
    const ways = named.length > 0 && ALWAYS_NAMED.has(node.type) ? named : [null, ...named];
    return ways.every((way) => next(node, way));
  };

  return next(look, branch);
}

/** The steps whose output the pick `id` goes by, and those that one was made from. */
function readFor(byId: ReadonlyMap<string, WorkflowNode>, id: unknown): Set<string> {
  const read = new Set<string>();
  const stack = [byId.get(String(id))];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    const names = nodeTemplateTexts(node).flatMap(({ text }) => {
      const parsed = templatePaths(text);
      return parsed.ok ? parsed.paths.flatMap((path) => (path[0] === "nodes" && path[1] !== undefined ? [path[1]] : [])) : [];
    });
    if (typeof node.config.choicesFrom === "string") names.push(node.config.choicesFrom);
    for (const name of names) {
      if (read.has(name)) continue;
      read.add(name);
      stack.push(byId.get(name));
    }
  }
  return read;
}
