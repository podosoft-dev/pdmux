import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * What an AI conversation had cost in total when a workflow last heard of it (`workflow_cost_marks`, one row per workflow and
 * conversation), so that a total that grows over several steps and runs is counted once. A new table, nothing read or changed
 * in the existing ones, so it can be applied while the server is up and before the code that uses it. It goes with its workflow.
 */
export class AddWorkflowCostMarks1797401200000 implements MigrationInterface {
  name = "AddWorkflowCostMarks1797401200000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "workflow_cost_marks" (
        "workflowId" uuid NOT NULL,
        "conversationId" uuid NOT NULL,
        "totalCostUsd" double precision NOT NULL,
        "reportedAt" timestamptz NOT NULL,
        CONSTRAINT "PK_workflow_cost_marks" PRIMARY KEY ("workflowId", "conversationId"),
        CONSTRAINT "FK_workflow_cost_marks_workflow" FOREIGN KEY ("workflowId") REFERENCES "workflows"("id") ON DELETE CASCADE
      )
    `);
    // The sweep asks for the old ones.
    await queryRunner.query(`CREATE INDEX "IDX_workflow_cost_marks_reported" ON "workflow_cost_marks" ("reportedAt")`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "workflow_cost_marks"`);
  }
}
