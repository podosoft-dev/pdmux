import { describe, expect, it } from "bun:test";
import type { QueryRunner } from "typeorm";
import { getMetadataArgsStorage } from "typeorm";

import { AddWorkflows1792600000000 } from "../migrations/1792600000000-AddWorkflows";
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
    const created = [...sql.matchAll(/CREATE (?:UNIQUE )?INDEX "([^"]+)"/g)].map((match) => match[1]).sort();
    expect(declared).toEqual(created);
  });

  it("[TC-PDFLOW-004] gives the slot kind back and drops the dependent tables first", async () => {
    const queries: string[] = [];
    await new AddWorkflows1792600000000().down(recordingRunner(queries));
    const drops = queries.map((sql) => sql.trim()).filter((sql) => sql.startsWith("DROP TABLE"));
    expect(drops).toEqual(['DROP TABLE "workflow_steps"', 'DROP TABLE "workflow_runs"', 'DROP TABLE "workflow_versions"', 'DROP TABLE "workflows"']);
    expect(queries.join("\n")).toContain(`DELETE FROM "automation_slots" WHERE "kind" = 'flow'`);
  });
});
