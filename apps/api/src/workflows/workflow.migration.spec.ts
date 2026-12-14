import { describe, expect, it } from "bun:test";
import type { QueryRunner } from "typeorm";
import { getMetadataArgsStorage } from "typeorm";

import { AddWorkflows1792600000000 } from "../migrations/1792600000000-AddWorkflows";
import { AddWorkflowRunStartedViaKey1792660000000 } from "../migrations/1792660000000-AddWorkflowRunStartedViaKey";
import { AddWorkflowRunContinue1792710000000 } from "../migrations/1792710000000-AddWorkflowRunContinue";
import { AddWorkflowRunCleanup1792720000000 } from "../migrations/1792720000000-AddWorkflowRunCleanup";
import { AddWorkflowRunHandedOver1792730000000 } from "../migrations/1792730000000-AddWorkflowRunHandedOver";
import { AddWorkflowStepPass1792740000000 } from "../migrations/1792740000000-AddWorkflowStepPass";
import { AddWorkflowRunSubject1792800000000 } from "../migrations/1792800000000-AddWorkflowRunSubject";
import { AddWorkflowRunDryRun1792840000000 } from "../migrations/1792840000000-AddWorkflowRunDryRun";
import { Workflow, WorkflowRun, WorkflowStep, WorkflowVersion } from "./workflow.entity";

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
});
