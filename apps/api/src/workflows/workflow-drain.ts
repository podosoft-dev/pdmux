import type { Repository } from "typeorm";

import { REPEAT_TYPE } from "@pdmux/core";

import type { DrainSwitch } from "./drain-switch";
import { WITH_JOB } from "./run-places";
import type { WorkflowEngine } from "./workflow-engine";
import { LINE_LEFT } from "./workflow-pause";
import type { WorkflowRun } from "./workflow.entity";

/**
 * Draining the server before an upgrade: no run starts, new ones wait in the queue, and what is under way goes on to
 * its end, clean-up steps included. When nothing is left it is `ready`.
 *
 * ⚠ RUNS ONLY. A prompt an API key or MCP sends into a session, a lease and a note that wakes one are no workflow runs.
 * They are not held back and not counted.
 */

/**
 * `off`; `draining` while runs or clean-ups are under way; `ready` when none is. A run that waits for a person does not
 * keep it from being ready: nobody knows when that person answers, and the run goes on after a restart of the server.
 */
export type DrainStage = "off" | "draining" | "ready";

export interface DrainView {
  state: DrainStage;
  /** When it was turned on, and by whom; null while it is off. */
  since: string | null;
  by: string | null;
  /** Runs under way. */
  running: number;
  /** Ended runs whose clean-up still runs, or whose job on a host is still being stopped. */
  cleanups: number;
  /** Open runs that only a person moves on: an approval, a paused run, a step that needs a decision. */
  waitingForPerson: number;
  /** Runs that wait to start, whatever holds them back. */
  queued: number;
  /** Of `running` and `cleanups`: those that stand still because their organization's automation is paused. */
  standing: number;
  /** Workflows are switched off on the server, so nothing that is under way can end. */
  workflowsOff: boolean;
}

type Kind = "running" | "cleanup" | "person" | "queued";

/** True of a step of `run` that an approval holds. */
const APPROVAL = `"s"."status" = 'waiting' AND "s"."wakeKind" = 'approval'`;
/** A run under way with an approval open and nothing else to do. A repeat group only waits for its own steps. */
const ONLY_APPROVALS = `EXISTS (SELECT 1 FROM "workflow_steps" "s" WHERE "s"."runId" = "run"."id" AND ${APPROVAL})
  AND NOT EXISTS (SELECT 1 FROM "workflow_steps" "s" WHERE "s"."runId" = "run"."id" AND "s"."status" IN ('queued', 'running', 'waiting') AND "s"."nodeType" <> '${REPEAT_TYPE}' AND NOT (${APPROVAL}))`;
/**
 * Something this paused or stopped run sent is still going: a command, a job, a request. ⚠ NOT PAST ITS TIME LIMIT. A run
 * that needs attention does not look at its other steps, so one of them keeps saying it waits long after its command ended.
 */
const STILL_SENT = `EXISTS (SELECT 1 FROM "workflow_steps" "s" WHERE "s"."runId" = "run"."id" AND ("s"."status" = 'running'
  OR ("s"."status" = 'waiting' AND "s"."dispatchId" IS NOT NULL AND "s"."wakeKind" IN ('exec', 'job', 'http') AND ("s"."deadlineAt" IS NULL OR "s"."deadlineAt" > :now))))`;

const KIND = `CASE
  WHEN "run"."cleanupStatus" = 'running' THEN 'cleanup'
  WHEN "run"."status" = 'queued' THEN 'queued'
  WHEN "run"."status" = 'pending' THEN 'person'
  WHEN "run"."status" = 'running' THEN CASE WHEN ${ONLY_APPROVALS} THEN 'person' ELSE 'running' END
  WHEN "run"."status" IN ('paused', 'needs-attention') THEN CASE WHEN ${STILL_SENT} THEN 'running' ELSE 'person' END
  ELSE 'cleanup' END`;

/** Every open run of the server by what it does, in each organization. */
async function countRuns(runs: Repository<WorkflowRun>, now: Date): Promise<Array<{ organizationId: string; kind: Kind; count: number }>> {
  const rows = await runs.createQueryBuilder("run").select("run.organizationId", "organizationId").addSelect(KIND, "kind").addSelect("COUNT(*)", "count")
    .where(`"run"."status" IN ('pending', 'queued', 'running', 'paused', 'needs-attention') OR "run"."cleanupStatus" = 'running' OR "run"."id" IN (${WITH_JOB})`)
    .groupBy("run.organizationId").addGroupBy(KIND).setParameters({ now }).getRawMany<{ organizationId: string; kind: Kind; count: number | string }>();
  return rows.map((row) => ({ ...row, count: Number(row.count) }));
}

/**
 * Takes every run out of its lock group's line while the server drains: none of them can start, so none is to run out
 * of time there. Each keeps its place (`lockWaitSince`) for when it gets back in, and its wait is counted from then.
 */
export async function leaveLines(runs: Repository<WorkflowRun>): Promise<void> {
  await runs.createQueryBuilder().update().set(LINE_LEFT).where(`"status" = 'queued' AND "lockWaiting"`).execute();
}

/** What the audit row of a turn keeps: how much was under way and how much waited. */
export type DrainAudit = Pick<DrainView, "running" | "cleanups" | "waitingForPerson" | "queued">;

function drainAudit(view: DrainView): DrainAudit {
  return { running: view.running, cleanups: view.cleanups, waitingForPerson: view.waitingForPerson, queued: view.queued };
}

export interface DrainDependencies {
  switch: Pick<DrainSwitch, "read" | "turn">;
  runs: Repository<WorkflowRun>;
  engine: Pick<WorkflowEngine, "drainTurned">;
  /** The `workflowsEnabled` switch. */
  workflows: () => Promise<boolean>;
  settings: { resolve(organizationId: string): Promise<{ automationPaused: boolean }> };
  now?: () => number;
}

/** The drain as the page, the API and MCP show and turn it. Who may is the caller's to check: a server administrator. */
export class WorkflowDrain {
  private readonly now: () => number;

  constructor(private readonly deps: DrainDependencies) {
    this.now = deps.now ?? Date.now;
  }

  async view(): Promise<DrainView> {
    // ⚠ THE SWITCH FIRST. Once it is on nothing starts, so a count taken after it can only fall; read the other way
    // round, a run that started in between would be missing from a `ready`.
    const state = await this.deps.switch.read();
    const rows = await countRuns(this.deps.runs, new Date(this.now()));
    const of = (kind: Kind): number => rows.filter((row) => row.kind === kind).reduce((sum, row) => sum + row.count, 0);
    const busy = rows.filter((row) => row.kind === "running" || row.kind === "cleanup");
    const paused = new Set<string>();
    for (const organizationId of new Set(busy.map((row) => row.organizationId))) {
      if ((await this.deps.settings.resolve(organizationId)).automationPaused) paused.add(organizationId);
    }
    return {
      state: !state.on ? "off" : busy.length > 0 ? "draining" : "ready",
      since: state.on ? (state.at?.toISOString() ?? null) : null,
      by: state.on ? state.by : null,
      running: of("running"),
      cleanups: of("cleanup"),
      waitingForPerson: of("person"),
      queued: of("queued"),
      standing: busy.filter((row) => paused.has(row.organizationId)).reduce((sum, row) => sum + row.count, 0),
      workflowsOff: !(await this.deps.workflows()),
    };
  }

  /**
   * Turns it on or off; `changed` is false when it was so already. Off, the queue starts, oldest first.
   *
   * ⚠ A CHANGE IS RECORDED AS SOON AS IT HOLDS, before anything else that can fail: it holds for everybody's runs whatever comes
   * after, and the next try finds it made and records nothing. `record` gets null where the runs could not be counted.
   */
  async turn(on: boolean, by: string, record: (counts: DrainAudit | null) => Promise<void> | void): Promise<{ changed: boolean; drain: DrainView }> {
    const changed = await this.deps.switch.turn(on, by);
    if (changed) {
      await record(await this.view().then(drainAudit, () => null));
      await this.deps.engine.drainTurned(on);
    }
    return { changed, drain: await this.view() };
  }
}
