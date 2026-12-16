import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * `workflow_runs.subjectReset`: the run took its issue after a change that starts the workflow's count of tries at it again
 * (`issue.find`'s `skip.resetOnChange`), so no older run counts.
 *
 * Additive, with a default that describes every existing row: no run has started a count again before the setting existed. The
 * older code never writes the column, so the migration can run while the server is up and before the code that reads it.
 */
export class AddWorkflowRunSubjectReset1793000000000 implements MigrationInterface {
  name = "AddWorkflowRunSubjectReset1793000000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflow_runs" ADD COLUMN "subjectReset" boolean NOT NULL DEFAULT false`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflow_runs" DROP COLUMN "subjectReset"`);
  }
}
