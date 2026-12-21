import { describe, expect, it } from "bun:test";
import type { QueryRunner } from "typeorm";
import { getMetadataArgsStorage } from "typeorm";

import { AddWorkflows1792600000000 } from "../migrations/1792600000000-AddWorkflows";
import { AddWorkflowRunStartedViaKey1792660000000 } from "../migrations/1792660000000-AddWorkflowRunStartedViaKey";
import { AddWorkflowRunContinue1792710000000 } from "../migrations/1792710000000-AddWorkflowRunContinue";
import { AddWorkflowRunCleanup1792720000000 } from "../migrations/1792720000000-AddWorkflowRunCleanup";
import { AddWorkflowRunHandedOver1792730000000 } from "../migrations/1792730000000-AddWorkflowRunHandedOver";
import { AddWorkflowStepPass1792740000000 } from "../migrations/1792740000000-AddWorkflowStepPass";
import { AddWorkflowRunGroup1793010000000 } from "../migrations/1793010000000-AddWorkflowRunGroup";
import { AddWorkflowPause1793010100000 } from "../migrations/1793010100000-AddWorkflowPause";
import { AddWorkflowRunDryRunFiles1793020000000 } from "../migrations/1793020000000-AddWorkflowRunDryRunFiles";
import { AddWorkflowRunOnlyNode1793020100000 } from "../migrations/1793020100000-AddWorkflowRunOnlyNode";
import { AddWorkflowRunLineSince1793030000000 } from "../migrations/1793030000000-AddWorkflowRunLineSince";
import { AddWorkflowRunSubject1792800000000 } from "../migrations/1792800000000-AddWorkflowRunSubject";
import { AddWorkflowRunDryRun1792840000000 } from "../migrations/1792840000000-AddWorkflowRunDryRun";
import { AddWorkflowRunCheckOnly1792900000000 } from "../migrations/1792900000000-AddWorkflowRunCheckOnly";
import { AddWorkflowNotifyMemory1792890000000 } from "../migrations/1792890000000-AddWorkflowNotifyMemory";
import { AddNotifyMemoryHoldUntil1792940000000 } from "../migrations/1792940000000-AddNotifyMemoryHoldUntil";
import { AddWorkflowRunSubjectReset1793000000000 } from "../migrations/1793000000000-AddWorkflowRunSubjectReset";
import { AddWorkflowEnabledAt1793000000100 } from "../migrations/1793000000100-AddWorkflowEnabledAt";
import { AddWorkflowCostMarks1797401200000 } from "../migrations/1797401200000-AddWorkflowCostMarks";
import { AddWebhookKey1797401700000 } from "../migrations/1797401700000-AddWebhookKey";
import { AddRunStartNotice1797401300000 } from "../migrations/1797401300000-AddRunStartNotice";
import { AddWorkflowIssues1797401400000 } from "../migrations/1797401400000-AddWorkflowIssues";
import { AddWorkflowIssueMoves1797402000000 } from "../migrations/1797402000000-AddWorkflowIssueMoves";
import { WorkflowIssueMove } from "./issue-move.entity";
import { Workflow, WorkflowCostMark, WorkflowIssueRecord, WorkflowNotifyMemory, WorkflowRun, WorkflowStep, WorkflowVersion } from "./workflow.entity";

function recordingRunner(queries: string[]): QueryRunner {
  return {
    query: (sql: string): Promise<unknown[]> => {
      queries.push(sql);
      return Promise.resolve([]);
    },
  } as unknown as QueryRunner;
}

describe("workflow migration", () => {
  it("[TC-PDFLOW-004] creates the tables with the keys a step's one-time transitions rely on", async () => {
    const queries: string[] = [];
    await new AddWorkflows1792600000000().up(recordingRunner(queries));
    const sql = queries.join("\n");
    for (const table of ["workflows", "workflow_versions", "workflow_runs", "workflow_steps"]) expect(sql).toContain(`CREATE TABLE "${table}"`);
    // One step per node per run, one run per delivery: the inserts that race rely on these.
    expect(sql).toContain('CREATE UNIQUE INDEX "IDX_workflow_steps_run_node" ON "workflow_steps" ("runId", "nodeId")');
    expect(sql).toContain('CREATE UNIQUE INDEX "IDX_workflow_runs_delivery" ON "workflow_runs" ("workflowId", "deliveryId")');
    expect(sql).toContain(`CHECK ("kind" IN ('dispatch', 'lease', 'flow'))`);

    // The desktop SQLite schema comes from the entities, so their index names must be the
    // migration's — a drift here is two schemas that disagree about uniqueness.
    const targets: unknown[] = [Workflow, WorkflowVersion, WorkflowRun, WorkflowStep];
    const declared = getMetadataArgsStorage().indices
      .filter((index) => targets.includes(index.target))
      .map((index) => index.name)
      .sort();
    // A later migration that moves a key counts too: the schema is all of them, in order.
    const later: string[] = [];
    await new AddWorkflowStepPass1792740000000().up(recordingRunner(later));
    await new AddWorkflowRunSubject1792800000000().up(recordingRunner(later));
    await new AddWorkflowRunCheckOnly1792900000000().up(recordingRunner(later));
    await new AddWorkflowRunGroup1793010000000().up(recordingRunner(later));
    await new AddWorkflowRunOnlyNode1793020100000().up(recordingRunner(later));
    await new AddRunStartNotice1797401300000().up(recordingRunner(later));
    const all = [...queries, ...later].join("\n");
    const created = new Set([...all.matchAll(/CREATE (?:UNIQUE )?INDEX "([^"]+)"/g)].map((match) => match[1]));
    for (const match of all.matchAll(/DROP INDEX "([^"]+)"/g)) created.delete(match[1]);
    expect(declared).toEqual([...created].sort());
  });

  it("[TC-PDFLOW-004] gives the slot kind back and drops the dependent tables first", async () => {
    const queries: string[] = [];
    await new AddWorkflows1792600000000().down(recordingRunner(queries));
    const drops = queries.map((sql) => sql.trim()).filter((sql) => sql.startsWith("DROP TABLE"));
    expect(drops).toEqual(['DROP TABLE "workflow_steps"', 'DROP TABLE "workflow_runs"', 'DROP TABLE "workflow_versions"', 'DROP TABLE "workflows"']);
    expect(queries.join("\n")).toContain(`DELETE FROM "automation_slots" WHERE "kind" = 'flow'`);
  });

  it("[TC-PDMCP-077] adds the key a run was started through as a nullable column, and takes it away again", async () => {
    const up: string[] = [];
    await new AddWorkflowRunStartedViaKey1792660000000().up(recordingRunner(up));
    // Additive and nullable: every existing run reads as started by no key, and a running
    // server is not disturbed by a column it has not heard of.
    expect(up).toEqual(['ALTER TABLE "workflow_runs" ADD COLUMN "startedViaKeyId" varchar(64)']);
    const column = getMetadataArgsStorage().columns.find((entry) => entry.target === WorkflowRun && entry.propertyName === "startedViaKeyId");
    expect(column?.options).toMatchObject({ type: "varchar", length: 64, nullable: true });

    const down: string[] = [];
    await new AddWorkflowRunStartedViaKey1792660000000().down(recordingRunner(down));
    expect(down).toEqual(['ALTER TABLE "workflow_runs" DROP COLUMN "startedViaKeyId"']);
  });

  it("[TC-PDFLOW-075] adds where a run continues from and which steps it carried as nullable columns, and takes them away again", async () => {
    const up: string[] = [];
    await new AddWorkflowRunContinue1792710000000().up(recordingRunner(up));
    // Additive and nullable: every existing run continues none, every existing step ran in its own run.
    expect(up).toEqual([
      'ALTER TABLE "workflow_runs" ADD COLUMN "continuedFromRunId" uuid',
      'ALTER TABLE "workflow_runs" ADD COLUMN "continuedFromNodeId" varchar(64)',
      'ALTER TABLE "workflow_steps" ADD COLUMN "carriedFromRunId" uuid',
    ]);
    const column = (target: unknown, name: string): unknown => getMetadataArgsStorage().columns.find((entry) => entry.target === target && entry.propertyName === name)?.options;
    expect(column(WorkflowRun, "continuedFromRunId")).toMatchObject({ type: "uuid", nullable: true });
    expect(column(WorkflowRun, "continuedFromNodeId")).toMatchObject({ type: "varchar", length: 64, nullable: true });
    expect(column(WorkflowStep, "carriedFromRunId")).toMatchObject({ type: "uuid", nullable: true });

    const down: string[] = [];
    await new AddWorkflowRunContinue1792710000000().down(recordingRunner(down));
    expect(down).toEqual([
      'ALTER TABLE "workflow_steps" DROP COLUMN "carriedFromRunId"',
      'ALTER TABLE "workflow_runs" DROP COLUMN "continuedFromNodeId"',
      'ALTER TABLE "workflow_runs" DROP COLUMN "continuedFromRunId"',
    ]);
  });

  it("[TC-PDFLOW-082] adds a run's clean-up outcome and deadline and marks clean-up steps, with defaults for every existing row", async () => {
    const up: string[] = [];
    await new AddWorkflowRunCleanup1792720000000().up(recordingRunner(up));
    // Every existing run had no clean-up, and every existing step is of the main graph.
    expect(up).toEqual([
      `ALTER TABLE "workflow_runs" ADD COLUMN "cleanupStatus" varchar(16) NOT NULL DEFAULT 'none'`,
      'ALTER TABLE "workflow_runs" ADD COLUMN "cleanupDeadlineAt" timestamptz',
      'ALTER TABLE "workflow_steps" ADD COLUMN "cleanup" boolean NOT NULL DEFAULT false',
    ]);
    const column = (target: unknown, name: string): unknown => getMetadataArgsStorage().columns.find((entry) => entry.target === target && entry.propertyName === name)?.options;
    expect(column(WorkflowRun, "cleanupStatus")).toMatchObject({ type: "varchar", length: 16, default: "none" });
    expect(column(WorkflowRun, "cleanupDeadlineAt")).toMatchObject({ type: "timestamptz", nullable: true });
    expect(column(WorkflowStep, "cleanup")).toMatchObject({ type: "boolean", default: false });

    const down: string[] = [];
    await new AddWorkflowRunCleanup1792720000000().down(recordingRunner(down));
    expect(down).toEqual([
      'ALTER TABLE "workflow_steps" DROP COLUMN "cleanup"',
      'ALTER TABLE "workflow_runs" DROP COLUMN "cleanupDeadlineAt"',
      'ALTER TABLE "workflow_runs" DROP COLUMN "cleanupStatus"',
    ]);
  });

  it("[TC-PDFLOW-089] lets a run end handed over, and gives such runs back to the older code as cancelled", async () => {
    const up: string[] = [];
    await new AddWorkflowRunHandedOver1792730000000().up(recordingRunner(up));
    expect(up).toEqual([
      'ALTER TABLE "workflow_runs" DROP CONSTRAINT "CHK_workflow_runs_status"',
      `ALTER TABLE "workflow_runs" ADD CONSTRAINT "CHK_workflow_runs_status" CHECK ("status" IN ('pending', 'queued', 'running', 'paused', 'needs-attention', 'succeeded', 'failed', 'cancelled', 'handed-over'))`,
    ]);

    const down: string[] = [];
    await new AddWorkflowRunHandedOver1792730000000().down(recordingRunner(down));
    // A row the older check refuses would stop the constraint from being put back.
    expect(down[0]).toBe(`UPDATE "workflow_runs" SET "status" = 'cancelled' WHERE "status" = 'handed-over'`);
    expect(down.at(-1)).toContain(`'failed', 'cancelled'))`);
    expect(down.at(-1)).not.toContain("handed-over");
  });

  it("[TC-PDFLOW-126] keys a step by run, node and pass, with every existing row at pass 0, and gives each node its latest pass back", async () => {
    const up: string[] = [];
    await new AddWorkflowStepPass1792740000000().up(recordingRunner(up));
    // ⚠ THE NEW KEY BEFORE THE OLD ONE GOES: the older code's inserts take pass 0 and still collide.
    expect(up).toEqual([
      'ALTER TABLE "workflow_steps" ADD COLUMN "pass" integer NOT NULL DEFAULT 0',
      'CREATE UNIQUE INDEX "IDX_workflow_steps_run_node_pass" ON "workflow_steps" ("runId", "nodeId", "pass")',
      'DROP INDEX "IDX_workflow_steps_run_node"',
    ]);
    const column = getMetadataArgsStorage().columns.find((entry) => entry.target === WorkflowStep && entry.propertyName === "pass")?.options;
    expect(column).toMatchObject({ type: "integer", default: 0 });
    const index = getMetadataArgsStorage().indices.find((entry) => entry.target === WorkflowStep && entry.name === "IDX_workflow_steps_run_node_pass");
    expect(index).toMatchObject({ columns: ["runId", "nodeId", "pass"], unique: true });
    expect(getMetadataArgsStorage().indices.some((entry) => entry.target === WorkflowStep && entry.name === "IDX_workflow_steps_run_node")).toBe(false);

    const down: string[] = [];
    await new AddWorkflowStepPass1792740000000().down(recordingRunner(down));
    // The older key would refuse two passes of one node; the latest is the one its templates read.
    expect(down[0]).toContain('"t"."pass" > "s"."pass"');
    expect(down.slice(1)).toEqual([
      'CREATE UNIQUE INDEX "IDX_workflow_steps_run_node" ON "workflow_steps" ("runId", "nodeId")',
      'DROP INDEX "IDX_workflow_steps_run_node_pass"',
      'ALTER TABLE "workflow_steps" DROP COLUMN "pass"',
    ]);
  });

  it("[TC-PDFLOW-272] adds a run's dry state with every existing run ordinary, never updated, and takes it away again", async () => {
    const up: string[] = [];
    await new AddWorkflowRunDryRun1792840000000().up(recordingRunner(up));
    // Additive with a default: the older code never writes it, and every run it records is ordinary.
    expect(up).toEqual(['ALTER TABLE "workflow_runs" ADD COLUMN "dryRun" boolean NOT NULL DEFAULT false']);
    const column = getMetadataArgsStorage().columns.find((entry) => entry.target === WorkflowRun && entry.propertyName === "dryRun")?.options;
    expect(column).toMatchObject({ type: "boolean", default: false, update: false });

    const down: string[] = [];
    await new AddWorkflowRunDryRun1792840000000().down(recordingRunner(down));
    expect(down).toEqual(['ALTER TABLE "workflow_runs" DROP COLUMN "dryRun"']);
  });

  it("[TC-PDFLOW-166] gives a run a subject: two nullable columns and an index on the organization and key, all additive", async () => {
    const column = (target: unknown, name: string): unknown => getMetadataArgsStorage().columns.find((entry) => entry.target === target && entry.propertyName === name)?.options;
    const up: string[] = [];
    await new AddWorkflowRunSubject1792800000000().up(recordingRunner(up));
    expect(up).toEqual([
      'ALTER TABLE "workflow_runs" ADD COLUMN "subjectKey" varchar(200)',
      'ALTER TABLE "workflow_runs" ADD COLUMN "subjectUrl" varchar(2048)',
      'CREATE INDEX "IDX_workflow_runs_subject" ON "workflow_runs" ("organizationId", "subjectKey")',
    ]);
    // No NOT NULL and no default: the older code inserts runs without them while this is applied first.
    expect(up.join("\n")).not.toMatch(/NOT NULL|DEFAULT/);
    expect(column(WorkflowRun, "subjectKey")).toMatchObject({ type: "varchar", length: 200, nullable: true });
    expect(column(WorkflowRun, "subjectUrl")).toMatchObject({ type: "varchar", length: 2048, nullable: true });
    const index = getMetadataArgsStorage().indices.find((candidate) => candidate.name === "IDX_workflow_runs_subject");
    expect(index?.columns).toEqual(["organizationId", "subjectKey"]);

    const down: string[] = [];
    await new AddWorkflowRunSubject1792800000000().down(recordingRunner(down));
    expect(down).toEqual([
      'DROP INDEX "IDX_workflow_runs_subject"',
      'ALTER TABLE "workflow_runs" DROP COLUMN "subjectUrl"',
      'ALTER TABLE "workflow_runs" DROP COLUMN "subjectKey"',
    ]);
  });

  it("[TC-PDFLOW-379] adds a notify step's memory as a new table that goes with its workflow, and drops it again", async () => {
    const up: string[] = [];
    await new AddWorkflowNotifyMemory1792890000000().up(recordingRunner(up));
    expect(up).toHaveLength(1);
    expect(up[0]).toContain('CREATE TABLE "workflow_notify_memory"');
    // One row per workflow and key; removing the workflow removes its keys.
    expect(up[0]).toContain('PRIMARY KEY ("workflowId", "key")');
    expect(up[0]).toContain('REFERENCES "workflows"("id") ON DELETE CASCADE');
    // Nothing in a table the older code reads is touched.
    expect(up[0]).not.toContain("ALTER TABLE");
    const keys = getMetadataArgsStorage().columns.filter((entry) => entry.target === WorkflowNotifyMemory && entry.options.primary).map((entry) => entry.propertyName);
    expect(keys.sort()).toEqual(["key", "workflowId"]);
    const down: string[] = [];
    await new AddWorkflowNotifyMemory1792890000000().down(recordingRunner(down));
    expect(down).toEqual(['DROP TABLE "workflow_notify_memory"']);
  });

  it("[TC-PDAUTO-656] adds what is remembered of an issue as a new table that goes with its workflow, and drops it again", async () => {
    const up: string[] = [];
    await new AddWorkflowIssues1797401400000().up(recordingRunner(up));
    expect(up).toHaveLength(2);
    expect(up[0]).toContain('PRIMARY KEY ("workflowId", "subjectKey")');
    expect(up[0]).toContain('REFERENCES "workflows"("id") ON DELETE CASCADE');
    expect(up.join("\n")).not.toContain("ALTER TABLE");
    const additions: string[] = [];
    await new AddWorkflowIssueMoves1797402000000().up(recordingRunner(additions));
    for (const column of getMetadataArgsStorage().columns.filter((entry) => entry.target === WorkflowIssueRecord)) expect(up[0] + additions.join(" ")).toContain(`"${column.propertyName}" `);
    const down: string[] = [];
    await new AddWorkflowIssues1797401400000().down(recordingRunner(down));
    expect(down).toEqual(['DROP TABLE "workflow_issues"']);
  });

  it("[TC-PDAUTO-666] retains move records independently of runs and allows only one active claim", async () => {
    const sql: string[] = [];
    const migration = new AddWorkflowIssueMoves1797402000000();
    await migration.up(recordingRunner(sql));
    expect(sql[1]).toContain('UNIQUE INDEX "IDX_workflow_issues_claimed"');
    expect(sql[1]).toContain('WHERE "claimRunId" IS NOT NULL');
    for (const column of getMetadataArgsStorage().columns.filter((entry) => entry.target === WorkflowIssueMove)) expect(sql[3]).toContain(`"${column.propertyName}" `);
    expect(sql[3]).not.toContain('REFERENCES "workflow_runs"');
    const down: string[] = [];
    await migration.down(recordingRunner(down));
    expect(down[0]).toContain('DROP TABLE "workflow_issue_moves"');
    expect(down[1]).toContain('DROP COLUMN "claimRunId"');
  });

  it("[TC-PDAUTO-500] adds what a conversation had cost as a new table that goes with its workflow, and drops it again", async () => {
    const up: string[] = [];
    await new AddWorkflowCostMarks1797401200000().up(recordingRunner(up));
    expect(up).toHaveLength(2);
    expect(up[0]).toContain('CREATE TABLE "workflow_cost_marks"');
    expect(up[0]).toContain('PRIMARY KEY ("workflowId", "conversationId")');
    expect(up[0]).toContain('REFERENCES "workflows"("id") ON DELETE CASCADE');
    expect(up.join("\n")).not.toContain("ALTER TABLE");
    const columns = getMetadataArgsStorage().columns.filter((entry) => entry.target === WorkflowCostMark).map((entry) => entry.propertyName);
    for (const name of columns) expect(up[0]).toContain(`"${name}"`);
    const down: string[] = [];
    await new AddWorkflowCostMarks1797401200000().down(recordingRunner(down));
    expect(down).toEqual(['DROP TABLE "workflow_cost_marks"']);
  });

  it("[TC-PDFLOW-380] adds the check-only class as a column that every existing run answers false to, backfills nothing, and takes it away again", async () => {
    const up: string[] = [];
    await new AddWorkflowRunCheckOnly1792900000000().up(recordingRunner(up));
    expect(up).toEqual([
      'ALTER TABLE "workflow_runs" ADD COLUMN "checkOnly" boolean NOT NULL DEFAULT false',
      'CREATE INDEX "IDX_workflow_runs_check_only" ON "workflow_runs" ("organizationId", "checkOnly", "createdAt")',
    ]);
    // Nothing is rewritten: an UPDATE would class old runs by a guess.
    expect(up.join("\n")).not.toContain("UPDATE");
    const column = getMetadataArgsStorage().columns.find((entry) => entry.target === WorkflowRun && entry.propertyName === "checkOnly")?.options;
    expect(column).toMatchObject({ type: "boolean", default: false });
    expect(getMetadataArgsStorage().indices.find((entry) => entry.target === WorkflowRun && entry.name === "IDX_workflow_runs_check_only")).toMatchObject({ columns: ["organizationId", "checkOnly", "createdAt"] });
    const down: string[] = [];
    await new AddWorkflowRunCheckOnly1792900000000().down(recordingRunner(down));
    expect(down).toEqual(['DROP INDEX "IDX_workflow_runs_check_only"', 'ALTER TABLE "workflow_runs" DROP COLUMN "checkOnly"']);
  });

  it("[TC-PDFLOW-801] adds the mark that starts an issue's tries again, false for every run there is, and takes it away again", async () => {
    const up: string[] = [];
    await new AddWorkflowRunSubjectReset1793000000000().up(recordingRunner(up));
    expect(up).toEqual(['ALTER TABLE "workflow_runs" ADD COLUMN "subjectReset" boolean NOT NULL DEFAULT false']);
    expect(getMetadataArgsStorage().columns.find((entry) => entry.target === WorkflowRun && entry.propertyName === "subjectReset")?.options).toMatchObject({ type: "boolean", default: false });
    const down: string[] = [];
    await new AddWorkflowRunSubjectReset1793000000000().down(recordingRunner(down));
    expect(down).toEqual(['ALTER TABLE "workflow_runs" DROP COLUMN "subjectReset"']);
  });

  it("[TC-PDFLOW-893] adds when a workflow was switched on, its last change for one that is on and nothing for one that is off", async () => {
    const up: string[] = [];
    await new AddWorkflowEnabledAt1793000000100().up(recordingRunner(up));
    expect(up).toEqual(['ALTER TABLE "workflows" ADD COLUMN "enabledAt" timestamptz NULL', 'UPDATE "workflows" SET "enabledAt" = "updatedAt" WHERE "enabled" = true']);
    expect(getMetadataArgsStorage().columns.find((entry) => entry.target === Workflow && entry.propertyName === "enabledAt")?.options).toMatchObject({ type: "timestamptz", nullable: true });
    const down: string[] = [];
    await new AddWorkflowEnabledAt1793000000100().down(recordingRunner(down));
    expect(down).toEqual(['ALTER TABLE "workflows" DROP COLUMN "enabledAt"']);
  });

  it("[TC-PDFLOW-595] adds when a notify key stops holding as a new migration with a default, backfills it, and drops it again", async () => {
    const up: string[] = [];
    await new AddNotifyMemoryHoldUntil1792940000000().up(recordingRunner(up));
    expect(up).toHaveLength(2);
    // A default, so the code that does not know the column can still insert while the migration runs ahead of it.
    expect(up[0]).toContain('ADD COLUMN "holdUntil" timestamptz NOT NULL DEFAULT now()');
    expect(up[1]).toContain('SET "holdUntil" = "lastSentAt"');
    const down: string[] = [];
    await new AddNotifyMemoryHoldUntil1792940000000().down(recordingRunner(down));
    expect(down).toEqual(['ALTER TABLE "workflow_notify_memory" DROP COLUMN "holdUntil"']);
    const columns = getMetadataArgsStorage().columns.filter((entry) => entry.target === WorkflowNotifyMemory).map((entry) => entry.propertyName);
    expect(columns).toContain("holdUntil");
  });

  it("[TC-PDFLOW-937] gives a run its lock group's columns and an index, all additive, and takes them away again", async () => {
    const columns = ["lockGroup", "lockMode", "lockWaiting", "lockWaitSince", "lockTakenAt", "lockNoticeAt"];
    const up: string[] = [];
    await new AddWorkflowRunGroup1793010000000().up(recordingRunner(up));
    expect(up).toEqual([
      'ALTER TABLE "workflow_runs" ADD COLUMN "lockGroup" varchar(48)',
      'ALTER TABLE "workflow_runs" ADD COLUMN "lockMode" varchar(9)',
      // The only one that is not null has a default: the older code inserts runs without it while this is applied first.
      'ALTER TABLE "workflow_runs" ADD COLUMN "lockWaiting" boolean NOT NULL DEFAULT false',
      'ALTER TABLE "workflow_runs" ADD COLUMN "lockWaitSince" timestamptz',
      'ALTER TABLE "workflow_runs" ADD COLUMN "lockTakenAt" timestamptz',
      'ALTER TABLE "workflow_runs" ADD COLUMN "lockNoticeAt" timestamptz',
      'CREATE INDEX "IDX_workflow_runs_lock_group" ON "workflow_runs" ("organizationId", "lockGroup") WHERE "lockGroup" IS NOT NULL',
    ]);
    const { columns: known, indices } = getMetadataArgsStorage();
    expect(columns.filter((name) => !known.some((entry) => entry.target === WorkflowRun && entry.propertyName === name))).toEqual([]);
    expect(indices.find((entry) => entry.name === "IDX_workflow_runs_lock_group")).toMatchObject({ columns: ["organizationId", "lockGroup"], where: '"lockGroup" IS NOT NULL' });

    const down: string[] = [];
    await new AddWorkflowRunGroup1793010000000().down(recordingRunner(down));
    expect(down).toEqual(['DROP INDEX "IDX_workflow_runs_lock_group"', ...[...columns].reverse().map((name) => `ALTER TABLE "workflow_runs" DROP COLUMN "${name}"`)]);
  });

  it("[TC-PDAUTO-243] gives a run the time it last got in its group's line, null for every run there is, and takes it away again", async () => {
    const up: string[] = [];
    await new AddWorkflowRunLineSince1793030000000().up(recordingRunner(up));
    expect(up).toEqual(['ALTER TABLE "workflow_runs" ADD COLUMN "lockLineSince" timestamptz']);
    const column = getMetadataArgsStorage().columns.find((entry) => entry.target === WorkflowRun && entry.propertyName === "lockLineSince");
    expect(column?.options).toMatchObject({ type: "timestamptz", nullable: true });

    const down: string[] = [];
    await new AddWorkflowRunLineSince1793030000000().down(recordingRunner(down));
    expect(down).toEqual(['ALTER TABLE "workflow_runs" DROP COLUMN "lockLineSince"']);
  });

  it("[TC-PDAUTO-641] gives a workflow the key of its webhook's address, null for every address there is, and takes it away again", async () => {
    const up: string[] = [];
    await new AddWebhookKey1797401700000().up(recordingRunner(up));
    expect(up).toEqual(['ALTER TABLE "workflows" ADD COLUMN "webhookKeyId" varchar(64)']);
    const column = getMetadataArgsStorage().columns.find((entry) => entry.target === Workflow && entry.propertyName === "webhookKeyId");
    expect(column?.options).toMatchObject({ type: "varchar", length: 64, nullable: true });
    const down: string[] = [];
    await new AddWebhookKey1797401700000().down(recordingRunner(down));
    expect(down).toEqual(['ALTER TABLE "workflows" DROP COLUMN "webhookKeyId"']);
  });

  it("[TC-PDAUTO-564] gives a run the times its start was due and told, null for every run there is, and takes them away again", async () => {
    const up: string[] = [];
    await new AddRunStartNotice1797401300000().up(recordingRunner(up));
    expect(up).toEqual([
      'ALTER TABLE "workflow_runs" ADD COLUMN "startDueAt" timestamptz',
      'ALTER TABLE "workflow_runs" ADD COLUMN "startToldAt" timestamptz',
      'CREATE INDEX "IDX_workflow_runs_start_untold" ON "workflow_runs" ("startDueAt") WHERE "startDueAt" IS NOT NULL AND "startToldAt" IS NULL',
    ]);
    for (const name of ["startDueAt", "startToldAt"]) {
      const column = getMetadataArgsStorage().columns.find((entry) => entry.target === WorkflowRun && entry.propertyName === name);
      expect(column?.options).toMatchObject({ type: "timestamptz", nullable: true });
    }

    const down: string[] = [];
    await new AddRunStartNotice1797401300000().down(recordingRunner(down));
    // The index first: SQLite drops no column an index reads.
    expect(down).toEqual(['DROP INDEX "IDX_workflow_runs_start_untold"', 'ALTER TABLE "workflow_runs" DROP COLUMN "startToldAt"', 'ALTER TABLE "workflow_runs" DROP COLUMN "startDueAt"']);
  });

  it("[TC-PDFLOW-962] gives a workflow the time it was switched off, why and by which run, all nullable, and takes them away again", async () => {
    const up: string[] = [];
    await new AddWorkflowPause1793010100000().up(recordingRunner(up));
    expect(up).toEqual([
      'ALTER TABLE "workflows" ADD COLUMN "pausedAt" timestamptz',
      'ALTER TABLE "workflows" ADD COLUMN "pauseReason" varchar(500)',
      // No reference to the run: it is swept after its retention, and the workflow keeps what it said.
      'ALTER TABLE "workflows" ADD COLUMN "pausedByRunId" uuid',
    ]);
    const known = getMetadataArgsStorage().columns.filter((entry) => entry.target === Workflow);
    for (const name of ["pausedAt", "pauseReason", "pausedByRunId"]) expect(known.find((entry) => entry.propertyName === name)?.options.nullable, name).toBe(true);

    const down: string[] = [];
    await new AddWorkflowPause1793010100000().down(recordingRunner(down));
    expect(down).toEqual(["pausedByRunId", "pauseReason", "pausedAt"].map((name) => `ALTER TABLE "workflows" DROP COLUMN "${name}"`));
  });

  it("[TC-PDFLOW-852] gives a run the state of a dry run's issue files, null for every run there is, and takes it away again", async () => {
    const up: string[] = [];
    await new AddWorkflowRunDryRunFiles1793020000000().up(recordingRunner(up));
    expect(up).toEqual(['ALTER TABLE "workflow_runs" ADD COLUMN "dryRunFiles" varchar(8)']);
    const column = getMetadataArgsStorage().columns.find((entry) => entry.target === WorkflowRun && entry.propertyName === "dryRunFiles");
    expect(column?.options).toMatchObject({ type: "varchar", length: 8, nullable: true });

    const down: string[] = [];
    await new AddWorkflowRunDryRunFiles1793020000000().down(recordingRunner(down));
    expect(down).toEqual(['ALTER TABLE "workflow_runs" DROP COLUMN "dryRunFiles"']);
  });

  it("[TC-PDFLOW-867] gives a run the one node it runs, null for every run there is, with one open per workflow held by the index, and takes both away again", async () => {
    const up: string[] = [];
    await new AddWorkflowRunOnlyNode1793020100000().up(recordingRunner(up));
    const open = `"onlyNodeId" IS NOT NULL AND "status" IN ('pending', 'queued', 'running', 'paused', 'needs-attention')`;
    expect(up).toEqual([
      'ALTER TABLE "workflow_runs" ADD COLUMN "onlyNodeId" varchar(64)',
      `CREATE UNIQUE INDEX "IDX_workflow_runs_only_node" ON "workflow_runs" ("workflowId") WHERE ${open}`,
    ]);
    const { columns, indices } = getMetadataArgsStorage();
    expect(columns.find((entry) => entry.target === WorkflowRun && entry.propertyName === "onlyNodeId")?.options).toMatchObject({ nullable: true, update: false });
    // The tests' databases are made from the entity, so the two must say the same.
    expect(indices.find((entry) => entry.name === "IDX_workflow_runs_only_node")).toMatchObject({ columns: ["workflowId"], unique: true, where: open });

    const down: string[] = [];
    await new AddWorkflowRunOnlyNode1793020100000().down(recordingRunner(down));
    expect(down).toEqual(['DROP INDEX "IDX_workflow_runs_only_node"', 'ALTER TABLE "workflow_runs" DROP COLUMN "onlyNodeId"']);
  });
});
