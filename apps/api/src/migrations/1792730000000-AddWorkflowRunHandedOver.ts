import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * A run's status `handed-over`: a hand-over step ended the run for a person to take on. It is
 * neither a success nor a failure, no clean-up runs after it, and the run's sessions were given
 * back as they were.
 *
 * Only the status check widens, so it can be applied while the server is up and before the code
 * that writes the new status.
 */
export class AddWorkflowRunHandedOver1792730000000 implements MigrationInterface {
  name = "AddWorkflowRunHandedOver1792730000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflow_runs" DROP CONSTRAINT "CHK_workflow_runs_status"`);
    await queryRunner.query(
      `ALTER TABLE "workflow_runs" ADD CONSTRAINT "CHK_workflow_runs_status" CHECK ("status" IN ('pending', 'queued', 'running', 'paused', 'needs-attention', 'succeeded', 'failed', 'cancelled', 'handed-over'))`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // The older code knows no such end; the nearest it reads is a run that stopped without failing.
    await queryRunner.query(`UPDATE "workflow_runs" SET "status" = 'cancelled' WHERE "status" = 'handed-over'`);
    await queryRunner.query(`ALTER TABLE "workflow_runs" DROP CONSTRAINT "CHK_workflow_runs_status"`);
    await queryRunner.query(
      `ALTER TABLE "workflow_runs" ADD CONSTRAINT "CHK_workflow_runs_status" CHECK ("status" IN ('pending', 'queued', 'running', 'paused', 'needs-attention', 'succeeded', 'failed', 'cancelled'))`,
    );
  }
}
