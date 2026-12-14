import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * A run's clean-up: the steps a workflow runs after the run ended failed or cancelled.
 *
 * - `workflow_runs.cleanupStatus`: `none` — every existing row, and every run that had no
 *   clean-up to run — then `running` while it runs, then how it ended (`succeeded`,
 *   `failed`, `cancelled` when a person stopped it, `timed-out`). The run's own `status`
 *   never changes for it.
 * - `workflow_runs.cleanupDeadlineAt`: when a running clean-up is stopped as `timed-out`.
 * - `workflow_steps.cleanup`: the step belongs to the clean-up, not to the run's main graph.
 *
 * Additive, with defaults that describe every existing row, so it can be applied while the
 * server is up and before the code that reads it.
 */
export class AddWorkflowRunCleanup1792720000000 implements MigrationInterface {
  name = "AddWorkflowRunCleanup1792720000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflow_runs" ADD COLUMN "cleanupStatus" varchar(16) NOT NULL DEFAULT 'none'`);
    await queryRunner.query(`ALTER TABLE "workflow_runs" ADD COLUMN "cleanupDeadlineAt" timestamptz`);
    await queryRunner.query(`ALTER TABLE "workflow_steps" ADD COLUMN "cleanup" boolean NOT NULL DEFAULT false`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflow_steps" DROP COLUMN "cleanup"`);
    await queryRunner.query(`ALTER TABLE "workflow_runs" DROP COLUMN "cleanupDeadlineAt"`);
    await queryRunner.query(`ALTER TABLE "workflow_runs" DROP COLUMN "cleanupStatus"`);
  }
}
