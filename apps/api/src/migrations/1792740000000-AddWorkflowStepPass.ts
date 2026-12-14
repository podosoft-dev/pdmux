import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * A step's `pass`: which pass of its repeat group it ran in, from 1. A step of the run itself
 * is pass 0. Each pass keeps its own rows, so a node's step is unique per run, node and pass.
 *
 * Safe to apply while the older code runs, before the code that writes a pass. Every row the
 * older code writes takes pass 0, so the new unique index holds the one step per run and node
 * that code relies on (a second advance's insert of the same step still fails, as it should).
 * The new index is built before the old one is dropped, so the key is never missing.
 */
export class AddWorkflowStepPass1792740000000 implements MigrationInterface {
  name = "AddWorkflowStepPass1792740000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflow_steps" ADD COLUMN "pass" integer NOT NULL DEFAULT 0`);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_workflow_steps_run_node_pass" ON "workflow_steps" ("runId", "nodeId", "pass")`);
    await queryRunner.query(`DROP INDEX "IDX_workflow_steps_run_node"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // The older key allows one step per run and node: each node keeps its latest pass, the one
    // its templates read.
    await queryRunner.query(
      `DELETE FROM "workflow_steps" "s" USING "workflow_steps" "t" WHERE "t"."runId" = "s"."runId" AND "t"."nodeId" = "s"."nodeId" AND "t"."pass" > "s"."pass"`,
    );
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_workflow_steps_run_node" ON "workflow_steps" ("runId", "nodeId")`);
    await queryRunner.query(`DROP INDEX "IDX_workflow_steps_run_node_pass"`);
    await queryRunner.query(`ALTER TABLE "workflow_steps" DROP COLUMN "pass"`);
  }
}
