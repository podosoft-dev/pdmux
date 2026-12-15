import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * A run that only checked: `workflow_runs.checkOnly` is true for a run that succeeded without sending, changing or asking
 * anything, which the run lists leave out by default and the sweep keeps for its own, shorter time.
 *
 * Additive, with a default that describes every existing row: they stay `false`, so they are not hidden and keep their thirty
 * days. NOTHING IS BACKFILLED: the judgement needs each run's steps and the definition it ran, and a run kept for thirty days
 * may have lost either, so a guess would hide runs it could not stand behind. The older code never writes the column, so the
 * migration can run while the server is up and before the code that reads it.
 */
export class AddWorkflowRunCheckOnly1792900000000 implements MigrationInterface {
  name = "AddWorkflowRunCheckOnly1792900000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflow_runs" ADD COLUMN "checkOnly" boolean NOT NULL DEFAULT false`);
    await queryRunner.query(`CREATE INDEX "IDX_workflow_runs_check_only" ON "workflow_runs" ("organizationId", "checkOnly", "createdAt")`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "IDX_workflow_runs_check_only"`);
    await queryRunner.query(`ALTER TABLE "workflow_runs" DROP COLUMN "checkOnly"`);
  }
}
