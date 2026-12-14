/**
 * Continuing an ended run from one of its steps, as the run view offers it and says it.
 *
 * ⚠ THE API DECIDES; THIS ONLY HIDES A BUTTON IT WOULD REFUSE. The plan is `@pdmux/core`'s
 * `planRunContinue`, the one the engine runs, given the run as this screen has it. The
 * screen is not given the trigger's data (a webhook's body), so references into it are left
 * to the API, which answers a refusal the toast then says.
 */
import { isTriggerType, planRunContinue, type ContinuePlan, type WorkflowDefinition } from "@pdmux/core";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import type { RunSession } from "./run-model";
import type { WorkflowRunDetail } from "./types";

type Copy = Messages["workflows"];

/** The ended runs: only these can be continued. */
const ENDED = new Set(["succeeded", "failed", "cancelled"]);

/** Step names a sentence lists before it says how many more. */
const NAMES_SHOWN = 3;

/**
 * What continuing `run` from `nodeId` would do. Null where the screen offers nothing at all:
 * a run still open, the trigger, a node the run's definition does not have.
 */
export function continueOffer(run: Pick<WorkflowRunDetail, "status" | "steps" | "inputs">, definition: WorkflowDefinition | null, nodeId: string | null): ContinuePlan | null {
  if (!definition || !nodeId || !ENDED.has(run.status)) return null;
  const node = definition.nodes.find((candidate) => candidate.id === nodeId);
  if (!node || isTriggerType(node.type)) return null;
  return planRunContinue(definition, { steps: run.steps, inputs: run.inputs, trigger: null }, nodeId, { checkTrigger: false });
}

/** A few step names, then how many more: a sentence, not a list inside the dialog. */
function names(ids: readonly string[], titleOf: (nodeId: string) => string, copy: Copy): string {
  const shown = ids.slice(0, NAMES_SHOWN).map(titleOf).join(", ");
  const more = ids.length - NAMES_SHOWN;
  return more > 0 ? fmt(copy.runView.continueMore, { steps: shown, count: more }) : shown;
}

/** Why the step in focus cannot be continued from, in a sentence; null when it can. */
export function continueRefusalText(plan: ContinuePlan | null, titleOf: (nodeId: string) => string, copy: Copy): string | null {
  if (!plan || plan.ok) return null;
  if (plan.code === "NODE_NOT_READY") return fmt(copy.runView.continueNotReady, { steps: names(plan.nodeIds ?? [], titleOf, copy) });
  if (plan.code === "BRANCH_OPEN") return fmt(copy.runView.continueBranchOpen, { steps: names(plan.nodeIds ?? [], titleOf, copy) });
  if (plan.code === "REFERENCE_UNRESOLVED") return plan.path === "session" ? copy.runView.continueNoSession : fmt(copy.runView.continueUnresolved, { path: plan.path ?? "" });
  return null;
}

/**
 * What the confirmation says: what is carried over and not run again, what runs again, and
 * the session a step that types is about to type into.
 */
export function continueSummary(
  plan: Extract<ContinuePlan, { ok: true }>,
  titleOf: (nodeId: string) => string,
  session: RunSession | null,
  copy: Copy,
): { carried: string; runs: string; session: string | null } {
  return {
    carried: plan.carried.length === 0 ? copy.runView.continueNothingCarried : fmt(copy.runView.continueCarried, { count: plan.carried.length, steps: names(plan.carried, titleOf, copy) }),
    runs: fmt(copy.runView.continueRuns, { count: plan.runs.length, steps: names(plan.runs, titleOf, copy) }),
    session: plan.confirm && session ? fmt(copy.runView.continueSession, { session: session.sessionName, host: session.hostLabel }) : null,
  };
}
