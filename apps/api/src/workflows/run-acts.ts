import { isTriggerType, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";
import type { WorkflowRun, WorkflowStep } from "./workflow.entity";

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
  // It remembers a value for this workflow's later runs and changes nothing outside pdmux.
  "subject.set": () => true,
  // Reading changes nothing; saving writes files to a host, which a person would want to hear a run did.
  "issue.get": (config) => config.save === undefined,
  // It compares the session's claims with the others and sets nothing.
  "claim.check": () => true,
  // A command its author says only checks (`readOnly`); the engine cannot tell, so the author does.
  "host.exec": (config) => config.readOnly === true,
  // It asks a model for a verdict and changes nothing, unless its author chose the program that is run: then it is a command, and
  // like a command node it acts unless it says `readOnly: true`. Costing model usage is not changing state.
  "agent.judge": (config) => config.command === undefined || config.readOnly === true,
  // It reads what a later session.pick would find, and holds none of it.
  "session.look": () => true,
  // It asks a host what a session did and changes nothing.
  "session.check": () => true,
  // GET is safe by HTTP's own definition; every other method may change the other side.
  "http.request": (config) => config.method === "GET",
  // It changes nothing anywhere: the run's end, which it causes, is announced on its own.
  handoff: () => true,
  // A frame: its steps act or only look, each on its own.
  repeat: () => true,
};

/**
 * Node types that act on purpose: each changes something, holds something or asks somebody, so a run
 * that has one is announced. Every node type is in this list or in `LOOKS` or is a trigger
 * (`[TC-PDFLOW-369]` fails for a type that is in none), so a new type is classed by somebody
 * deciding, not by being forgotten.
 *
 * `notify` is in neither: it acts unless it has a key and an interval (`noticeHoldOf`), and then
 * only when it sent.
 */
export const ACTS_ON_PURPOSE: readonly string[] = [
  "cleanup.start",
  "session.pick",
  "agent.start",
  "agent.run",
  "agent.prompt",
  "agent.answer",
  "agent.wait",
  "agent.task",
  "agent.stop",
  "approval",
  "issue.update",
  "issue.move",
  "claim.set",
  "claim.release",
  "lease.release",
  "session.screen",
  // It sets the tags people see on the session the run holds.
  "session.tag",
];

/** The node types that look, for the test that every type is classed. */
export const LOOKING_TYPES: readonly string[] = Object.keys(LOOKS);

/** A notify node's key and interval, or null when it holds nothing back. */
export function noticeHoldOf(config: Record<string, unknown> | undefined): { key: string; minutes: number } | null {
  if (typeof config?.key !== "string" || typeof config.minIntervalMinutes !== "number") return null;
  return { key: config.key, minutes: config.minIntervalMinutes };
}

/** Whether running `node` does something a person would want to hear a run is doing. */
export function nodeActs(node: Pick<WorkflowNode, "type" | "config">): boolean {
  if (isTriggerType(node.type)) return false;
  // Whether it sends is not known until it has run (`stepActs`).
  if (node.type === "notify" && noticeHoldOf(node.config)) return false;
  const looks = LOOKS[node.type];
  return !looks?.(node.config ?? {});
}

/**
 * Whether a run's step acted. A step a person answered acted, a start approval
 * included; a step whose node the definition no longer has is taken to have acted.
 */
export function stepActs(step: Pick<WorkflowStep, "nodeId" | "decision"> & { output?: Record<string, unknown> | null }, definition: Pick<WorkflowDefinition, "nodes">): boolean {
  if (step.decision) return true;
  const node = definition.nodes.find((candidate) => candidate.id === step.nodeId);
  if (!node) return true;
  // A notify with a key acted when it sent; one that was held, or had not run (or sent nothing, as in a dry run), did not.
  if (node.type === "notify" && noticeHoldOf(node.config)) return step.output?.held === false && step.output.sent !== false;
  return nodeActs(node);
}

/** Whether one of `steps` acted in this run. A step carried over from the run this one continues acted in that run, not in this one. */
export function hasActed(steps: ReadonlyArray<Pick<WorkflowStep, "nodeId" | "decision" | "carriedFromRunId"> & { output?: Record<string, unknown> | null }>, definition: Pick<WorkflowDefinition, "nodes">): boolean {
  return steps.some((step) => !step.carriedFromRunId && stepActs(step, definition));
}

/** What starts a run nobody asked for by hand. A run a person started or continued is not a run that "only checked": they wanted to see it. */
const UNATTENDED: readonly string[] = ["schedule", "webhook", "event"];

/**
 * Whether a run that has just ended only checked, which is stored on it (`WorkflowRun.checkOnly`) so the lists can leave
 * it out and the sweep can keep it for less time.
 *
 * It is the engine's own judgement of a run that is not announced (`stepActs`), and three more conditions that the
 * judgement of a notice did not need:
 *
 * - it SUCCEEDED: a run that failed, was cancelled, was handed over, or is still open is news;
 * - it was NOT STARTED OR CONTINUED BY A PERSON, and is not a dry run: they asked for it and look for it;
 * - no step of its own FAILED, even one a branch handled;
 * - nobody CHANGED IT: a person who edited, retried, skipped or continued a step was there;
 * - it is not ABOUT AN ISSUE (`subjectKey`): an attempt at an issue is counted by the skip rules and must stay as long as they look back.
 *
 * Anything that sent (a notify that went out), changed (issue, claim, a command not marked `readOnly`, a request that is not a GET)
 * or asked a person (an approval, answered or not) acted, so the run is not check-only. A notification held back by its
 * key did not act.
 */
export function runOnlyChecked(
  run: Pick<WorkflowRun, "status" | "trigger" | "dryRun" | "changes"> & { subjectKey?: string | null },
  steps: ReadonlyArray<Pick<WorkflowStep, "nodeId" | "decision" | "carriedFromRunId"> & { status?: string; output?: Record<string, unknown> | null }>,
  definition: Pick<WorkflowDefinition, "nodes">,
): boolean {
  if (run.status !== "succeeded" || run.dryRun || !UNATTENDED.includes(run.trigger)) return false;
  if ((run.changes?.length ?? 0) > 0) return false;
  // A run about an issue is an attempt at it: the skip rules count those (`skip.maxAttempts`), so it is kept like any run and shown.
  if (run.subjectKey) return false;
  // A step that failed and was handled by a branch is still a failure somebody would want to see.
  if (steps.some((step) => !step.carriedFromRunId && step.status === "failed")) return false;
  return !hasActed(steps, definition);
}
