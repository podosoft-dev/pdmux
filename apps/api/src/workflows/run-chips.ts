import { cleanRunText } from "@pdmux/core";
import { In, type DataSource } from "typeorm";

import type { RunChipResolver } from "../automation/session-dispatch.service";
import { Workflow, WorkflowRun } from "./workflow.entity";
import { HOLDING_RUN } from "./workflow-engine";

/**
 * The chip a run shows on the session it holds: the run's subject (an issue key) when it has one,
 * otherwise its workflow's name. Read when the host view is built, never stored, so a subject set
 * after the session was picked shows at once and nothing can outlive the hold.
 *
 * ⚠ ONLY A RUN THAT STILL HOLDS (`HOLDING_RUN`) HAS A CHIP: a lease row the run's end failed to release (it
 * expires later) must not keep saying a finished run works on the session.
 *
 * ⚠ THE TEXT IS FOREIGN (an issue key, a workflow's name). The unsafe set is dropped here as it is when tags are
 * set, and it goes to the screen only: never to a log or the audit trail.
 */
export function runChipResolver(dataSource: DataSource): RunChipResolver {
  return async (runIds) => {
    const out = new Map<string, { label: string; subject: boolean; dryRun?: boolean }>();
    if (runIds.length === 0) return out;
    const runs = await dataSource.getRepository(WorkflowRun).find({ where: { id: In(runIds), status: In([...HOLDING_RUN]) }, select: { id: true, workflowId: true, subjectKey: true, dryRun: true } });
    const workflowIds = [...new Set(runs.filter((run) => !run.subjectKey).map((run) => run.workflowId))];
    const names = new Map<string, string>();
    if (workflowIds.length > 0) {
      for (const row of await dataSource.getRepository(Workflow).find({ where: { id: In(workflowIds) }, select: { id: true, name: true } })) names.set(row.id, row.name);
    }
    for (const run of runs) {
      const dry = run.dryRun ? { dryRun: true } : {};
      const subject = run.subjectKey ? cleanRunText(run.subjectKey).trim() : "";
      if (subject) out.set(run.id, { label: subject, subject: true, ...dry });
      else {
        const name = cleanRunText(names.get(run.workflowId) ?? "").trim();
        if (name) out.set(run.id, { label: name, subject: false, ...dry });
      }
    }
    return out;
  };
}
