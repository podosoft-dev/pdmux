import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * When a workflow was switched off, and what a run that switched it off said.
 *
 * - `pausedAt`: when it was switched off, by a person or by one of its own runs (`pauseOn`). A run that was waiting
 *   then does not start; one a person starts by hand later does. Null while it is on, and on a workflow that was
 *   switched off before this column.
 * - `pausedByRunId`: the run whose end switched it off; null when a person did. No foreign key: a run is swept after
 *   its retention, and what it said about the workflow stays.
 * - `pauseReason`: why, in words the run carried. Text from outside: shown as it is, used for nothing.
 *
 * Additive and nullable, so it can be applied while the server is up and before the code that writes it.
 */
export class AddWorkflowPause1793010100000 implements MigrationInterface {
  name = "AddWorkflowPause1793010100000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflows" ADD COLUMN "pausedAt" timestamptz`);
    await queryRunner.query(`ALTER TABLE "workflows" ADD COLUMN "pauseReason" varchar(500)`);
    await queryRunner.query(`ALTER TABLE "workflows" ADD COLUMN "pausedByRunId" uuid`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const column of ["pausedByRunId", "pauseReason", "pausedAt"]) {
      await queryRunner.query(`ALTER TABLE "workflows" DROP COLUMN "${column}"`);
    }
  }
}
