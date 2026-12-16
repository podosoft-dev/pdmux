import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * `workflow_runs.onlyNodeId`: the one node a run runs, with values put in for the steps before it. Null (every existing row)
 * is a run of the workflow.
 *
 * The index holds a workflow to one such run open at a time: the insert, or the retry that opens one again, is refused by the
 * database itself, so two presses at once make one run.
 *
 * Additive and nullable: the older code neither reads nor writes the column, so this can be applied while the server is up.
 */
export class AddWorkflowRunOnlyNode1793020100000 implements MigrationInterface {
  name = "AddWorkflowRunOnlyNode1793020100000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflow_runs" ADD COLUMN "onlyNodeId" varchar(64)`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "IDX_workflow_runs_only_node" ON "workflow_runs" ("workflowId") WHERE "onlyNodeId" IS NOT NULL AND "status" IN ('pending', 'queued', 'running', 'paused', 'needs-attention')`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "IDX_workflow_runs_only_node"`);
    await queryRunner.query(`ALTER TABLE "workflow_runs" DROP COLUMN "onlyNodeId"`);
  }
}
