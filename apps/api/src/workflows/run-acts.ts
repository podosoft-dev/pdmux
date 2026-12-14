import { isTriggerType, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";
import type { WorkflowStep } from "./workflow.entity";

/**
 * Node types that only look: they read, wait or pick a branch. They change nothing
 * anywhere and ask nobody.
 *
 * A run made only of these found nothing to do. The case that asked for this: a schedule
 * polls an empty issue queue every 30 minutes, and each run sent "started" and
 * "succeeded" to a chat, 96 notices a day about nothing. Such a run is quiet: no
 * started notice and no succeeded notice. A failure is still announced, because a check
 * that cannot look is news.
 *
 * ⚠ A TYPE MISSING HERE ACTS. A new node type is announced until somebody decides it only
 * looks, so forgetting it costs a notice, never a silence.
 */
const LOOKS: Readonly<Record<string, (config: Record<string, unknown>) => boolean>> = {
  condition: () => true,
  delay: () => true,
  "issue.find": () => true,
  // Reading changes nothing; saving writes files to a host, which a person would want to hear a run did.
  "issue.get": (config) => config.save === undefined,
  // It compares the session's claims with the others and sets nothing.
  "claim.check": () => true,
  // A command its author says only checks (`readOnly`); the engine cannot tell, so the author does.
  "host.exec": (config) => config.readOnly === true,
  // It asks a model for a verdict and changes nothing; it costs model usage, not state.
  "agent.judge": () => true,
  // It asks a host what a session did and changes nothing.
  "session.check": () => true,
  // GET is safe by HTTP's own definition; every other method may change the other side.
  "http.request": (config) => config.method === "GET",
  // It changes nothing anywhere: the run's end, which it causes, is announced on its own.
  handoff: () => true,
  // A frame: its steps act or only look, each on its own.
  repeat: () => true,
};

/** Whether running `node` does something a person would want to hear a run is doing. */
export function nodeActs(node: Pick<WorkflowNode, "type" | "config">): boolean {
  if (isTriggerType(node.type)) return false;
  const looks = LOOKS[node.type];
  return !looks?.(node.config ?? {});
}

/**
 * Whether a run's step acted. A step a person answered acted, a start approval
 * included; a step whose node the definition no longer has is taken to have acted.
 */
export function stepActs(step: Pick<WorkflowStep, "nodeId" | "decision">, definition: Pick<WorkflowDefinition, "nodes">): boolean {
  if (step.decision) return true;
  const node = definition.nodes.find((candidate) => candidate.id === step.nodeId);
  return !node || nodeActs(node);
}
