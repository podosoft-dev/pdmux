import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * `workflow_runs.lockLineSince`: when a run last got in its lock group's line. How long it has waited is counted from
 * this; `lockWaitSince`, when it first got in, stays its place in the line. Null (every existing row) is a run that
 * was never in a line, or got in one before this was written down: its wait is counted from its place, as before.
 *
 * Additive and nullable, so it can be applied while the server is up and before the code that writes it: the older
 * code neither reads nor writes the column.
 */
export class AddWorkflowRunLineSince1793030000000 implements MigrationInterface {
  name = "AddWorkflowRunLineSince1793030000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflow_runs" ADD COLUMN "lockLineSince" timestamptz`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflow_runs" DROP COLUMN "lockLineSince"`);
  }
}
