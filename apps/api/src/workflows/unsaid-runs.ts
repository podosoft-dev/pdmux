import { In } from "typeorm";

import type { WorkflowDefinition } from "@pdmux/core";

import { failureForReadKey, judgesOfHosts, type Unsaid } from "./run-redaction";
import { Workflow } from "./workflow.entity";
import type { WorkflowRepositories } from "./workflows.service";

/** Said in the place of such a sentence. */
const WITHHELD = "What it said is not shown through a team share";

/**
 * Which of `runIds` failed with words that a member through a team share is not given: an AI's that was asked about the owner's hosts
 * (`choicesFrom`). A run's own page leaves them out by its steps (`runForSharedReader`). A list of runs and a workflow that a run
 * switched off repeat the sentence and have no steps, so the steps are read here, of the runs alone whose sentence quotes a CLI.
 */
export async function unsaidRuns({ runs, steps, versions }: WorkflowRepositories, runIds: readonly string[]): Promise<Unsaid> {
  if (runIds.length === 0) return new Map();
  const rows = await runs.find({ where: { id: In([...runIds]) }, select: { id: true, code: true, message: true, definition: true } });
  const unsaid = new Map<string, string>();
  const quoting = rows.filter(({ code, message }) => message !== null && failureForReadKey({ code, message }).message === null);
  const judges = quoting.length === 0 ? [] : await steps.find({ where: { runId: In(quoting.map((run) => run.id)), nodeType: "agent.judge" }, select: { id: true, runId: true, nodeId: true, output: true } });
  for (const { id, code, message, definition } of quoting) {
    const run = { definition: definition ? (JSON.parse(definition) as WorkflowDefinition) : null, steps: judges.filter((step) => step.runId === id) };
    if (judgesOfHosts(run).size === 0) continue;
    // A run's sentence begins with the step that ended it.
    const step = /^([^\s:]+): /.exec(message ?? "")?.[1];
    unsaid.set(id, `${step ? `${step}: ` : ""}${WITHHELD} (${code})`);
  }
  const gone = runIds.filter((id) => !rows.some((row) => row.id === id));
  if (gone.length === 0) return unsaid;
  // ⚠ A RUN IS SWEPT BEFORE THE WORKFLOW IT SWITCHED OFF FORGETS WHY. Whom it had asked can no longer be read, only whether the workflow ever asked about hosts.
  const asking = await versions.createQueryBuilder("version")
    .innerJoin(Workflow, "workflow", "workflow.id = version.workflowId")
    .select("workflow.pausedByRunId", "runId").distinct(true)
    .where("workflow.pausedByRunId IN (:...gone)", { gone })
    .andWhere("version.definition LIKE :asks", { asks: '%"choicesFrom"%' })
    .getRawMany<{ runId: string }>();
  for (const { runId } of asking) unsaid.set(runId, WITHHELD);
  return unsaid;
}
