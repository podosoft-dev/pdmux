import { applyRunEdit, parseWorkflow, REPEAT_TYPE, type RunEdit, type RunEditNode, type WorkflowDefinition } from "@pdmux/core";
import { APPROVAL_GATE_NOTE } from "@pdmux/mcp";

import { AppException } from "../common/app-exception";
import { savedGraph } from "../workflows/saved-graph";
import type { RunDetail, WorkflowsService } from "../workflows/workflows.service";
import { runNotFinished } from "../workflows/approval-access";
import { assertGateKept, continuePastApproval, nodeRunPastApproval, NO_WORKFLOW, skipsAround, startNotGiven } from "./approval-gate";
import { APPROVAL, approvalsIn } from "./approval-groups";
import { approvalSkipNeedsPerson, branchSkipNeedsPerson, groupSkipNeedsPerson } from "./approval-right";

/**
 * What a credential that may not get past a person's approval is asked before it saves a workflow,
 * edits a run, continues one or skips a step of one.
 *
 * ⚠ ONE PLACE DECIDES, TWO DOORS ASK IT. MCP (`fleet-gateway.ts`) and the REST API
 * (`workflow.http.ts`) call these same functions and refuse with the same code
 * (`APPROVAL_NEEDS_PERSON`). The REST door asked only the key's tier here once, and later only a key
 * without the approval right, and each time a key MCP refused took an approval out of a run over REST.
 * Both doors ask EVERY key on a save, a run edit and a skip, and a key without the approval right
 * (`approval-right.ts`) on a continue; a person signed in is never asked here. Whoever may not answer an approval of the run, a
 * person too, is held to the same functions by the service behind both doors (`WorkflowsService.pastApproval`).
 */

/** What these read of the workflows service: a run, and a workflow's definition. */
type Reader = Pick<WorkflowsService, "getRun" | "definition">;

/** Check the graph the run follows at this revision, including every approval inside a call. */
async function runGraph(service: Reader, organizationId: string, run: RunDetail): Promise<WorkflowDefinition> {
  return run.definition ?? savedGraph(await service.definition(organizationId, run.workflowId, run.version));
}

/** The parts of a run edit both doors take: MCP's tool arguments and the REST body. */
export interface RunEditAsked {
  revision: number;
  action: "update" | "delete" | "insert";
  nodeId: string;
  position?: "before" | "after";
  node?: Record<string, unknown>;
}

/**
 * A new workflow (`workflowId` null) or a new version, checked against what is saved now. A document
 * the parser refuses goes on to the service, which answers with its issues.
 */
export async function assertSaveKeepsGate(service: Reader, organizationId: string, workflowId: string | null, raw: unknown): Promise<void> {
  const parsed = parseWorkflow(raw);
  if (!parsed.ok) return;
  assertGateKept(workflowId === null ? NO_WORKFLOW : savedGraph(await service.definition(organizationId, workflowId)), parsed.definition);
}

/**
 * ⚠ THE EDIT IS TRIED ON THE RUN'S OWN COPY FIRST, read-only, and refused when it would take out,
 * change or route around an approval still ahead. An edit the engine itself refuses (a stale
 * revision, a step already started) goes on to it for its own answer.
 */
export async function assertRunEditKeepsGate(service: Reader, organizationId: string, runId: string, edit: RunEditAsked): Promise<void> {
  const run = await service.getRun(organizationId, runId);
  // ⚠ THE PREVIEW HOLDS ONLY AT THE REVISION IT READ. A run's definition changes only with
  // its revision, and the engine applies an edit only at the revision it is given — so
  // when the two agree here, the definition checked is the one the edit will change.
  assertRevision(run, edit.revision);
  const definition = await runGraph(service, organizationId, run);
  const started = new Set(run.steps.filter((step) => step.started).map((step) => step.nodeId));
  const preview = applyRunEdit(definition, runEditOf(edit), started);
  if (preview.ok) assertGateKept(definition, preview.definition);
}

/**
 * ⚠ CONTINUING PAST AN APPROVAL NOBODY GRANTED IS DECIDING IT. A continue carries the steps before
 * the one it starts from and runs that one and all after it, so from past an approval that was
 * answered the other way or timed out it runs what a person never let run. So does a continue, from any step, of a run whose start
 * approval nobody gave.
 */
export async function assertContinueKeepsGate(service: Reader, organizationId: string, runId: string, nodeId: string): Promise<void> {
  const run = await service.getRun(organizationId, runId);
  // Its start is still to be answered. Refused here, not left to the engine: the run may end in between.
  if (run.status === "pending") throw runNotFinished(run.status);
  const start = startNotGiven(run.steps);
  if (start) {
    throw new AppException("APPROVAL_NEEDS_PERSON", `Nobody approved the start of this run, and continuing it would start it. ${APPROVAL_GATE_NOTE}`, 403, { approval: start.nodeId });
  }
  const definition = await runGraph(service, organizationId, run);
  const gate = continuePastApproval(definition, run.steps, nodeId);
  if (gate !== null) {
    throw new AppException("APPROVAL_NEEDS_PERSON", `Continuing from ${nodeId} would pass the approval ${gate}, which nobody granted in this run. ${APPROVAL_GATE_NOTE}`, 403, { approval: gate });
  }
}

/**
 * ⚠ A KEY TAKES NOTHING FROM A RUN THAT AN APPROVAL STILL HOLDS BACK. A run of one node asks nobody, so with values of such a run
 * it would put before the AI what a person has not let through: all of a run whose start nobody approved, and what is behind an
 * approval on the way. `reads` are the paths the node takes from the run. EVERY key is asked, as on a save.
 */
export async function assertNodeRunKeepsGate(service: Reader, organizationId: string, runId: string, nodeId: string, reads: readonly (readonly string[])[]): Promise<void> {
  const run = await service.getRun(organizationId, runId);
  // Its graph may be a draft nobody saved, without the approvals of the run its values came from.
  if (run.onlyNodeId) throw new AppException("VALIDATION_ERROR", "fromRunId is a run of one node by itself; an API key names the run its values came from", 400);
  const start = startNotGiven(run.steps);
  if (start || run.status === "pending") {
    throw new AppException("APPROVAL_NEEDS_PERSON", `Nobody approved the start of this run, so nothing is taken from it. ${APPROVAL_GATE_NOTE}`, 403, start ? { approval: start.nodeId } : undefined);
  }
  const gate = reads.length === 0 ? null : nodeRunPastApproval(await runGraph(service, organizationId, run), run.steps, nodeId, reads);
  if (gate !== null) {
    throw new AppException("APPROVAL_NEEDS_PERSON", `The approval ${gate} of this run holds back what ${nodeId} would take from it. ${APPROVAL_GATE_NOTE}`, 403, { approval: gate });
  }
}

/**
 * Why a key may not skip the step `stepId`, or null. An approval is skipped by a person only. A repeat group that holds
 * one, in a group inside it too, goes on past an approval nobody answered: a key needs the approval right for it. So it does to
 * go on by a branch around an approval the run could still have asked (`skipsAround`): by one it names, and by the step's
 * `success` edges, where a skip that names none goes.
 *
 * ⚠ THE ANSWER HOLDS ONLY AT THE REVISION IT READ, as a run edit's does: the engine skips only at the revision it is given, so when
 * the two agree here, the run looked at is the one the skip changes.
 */
export async function skipRefusal(
  service: Reader, organizationId: string, runId: string, skip: { stepId: string; revision: number; branch?: string }, mayApprove: () => boolean | Promise<boolean>,
): Promise<AppException | null> {
  const { stepId, branch } = skip;
  const run = await service.getRun(organizationId, runId);
  const step = run.steps.find((candidate) => candidate.id === stepId);
  if (step?.nodeType === APPROVAL) return approvalSkipNeedsPerson(step.nodeId);
  if (!step || (await mayApprove())) return null;
  assertRevision(run, skip.revision);
  const definition = await runGraph(service, organizationId, run);
  const [approval] = step.nodeType === REPEAT_TYPE ? approvalsIn(definition, step.nodeId) : [];
  if (approval !== undefined) return groupSkipNeedsPerson(step.nodeId, approval);
  const around = skipsAround(definition, step, branch, run.steps);
  return around === null ? null : branchSkipNeedsPerson(step.nodeId, around.way, around.approval);
}

function assertRevision(run: { revision: number }, asked: number): void {
  if (run.revision !== asked) throw new AppException("RUN_REVISION_CHANGED", "The run moved on since it was read; look at it again", 409, { revision: run.revision });
}

/** The engine's edit from what was asked; what the engine does not take is dropped. */
function runEditOf(edit: RunEditAsked): RunEdit {
  // The engine validates the node itself (NODE_TYPE_INVALID, WORKFLOW_INVALID); this is the caller's object, passed on.
  const node = { config: {}, ...(edit.node ?? {}) } as RunEditNode & { type: string };
  if (edit.action === "delete") return { action: "delete", nodeId: edit.nodeId };
  if (edit.action === "insert") return { action: "insert", nodeId: edit.nodeId, position: edit.position ?? "after", node };
  return { action: "update", nodeId: edit.nodeId, node };
}
