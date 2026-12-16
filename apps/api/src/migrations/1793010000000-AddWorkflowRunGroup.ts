import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * The lock group a run shares with the runs of other workflows (`concurrency.group`).
 *
 * - `workflow_runs.lockGroup`, `lockMode`: the group and how the run uses it (`exclusive`, `shared`), copied from
 *   its version's definition when the run is recorded. Null (every existing row) is a run of no group.
 * - `lockWaiting`: the run stands in the group's line now.
 * - `lockWaitSince`: when it first did. Its place in the line and how long it has waited are read from this.
 * - `lockTakenAt`: when it took the group. A run holds the group from then until it, and its clean-up, has ended;
 *   there is no row of a lock apart from the run, so none can be left behind.
 * - `lockNoticeAt`: when somebody was told that it waits long.
 * - An index on the organization and the group, of the rows that have one.
 *
 * Additive, nullable or with a default, so it can be applied while the server is up and before the code that
 * writes it: the older code neither reads nor writes the columns.
 */
export class AddWorkflowRunGroup1793010000000 implements MigrationInterface {
  name = "AddWorkflowRunGroup1793010000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflow_runs" ADD COLUMN "lockGroup" varchar(48)`);
    await queryRunner.query(`ALTER TABLE "workflow_runs" ADD COLUMN "lockMode" varchar(9)`);
    await queryRunner.query(`ALTER TABLE "workflow_runs" ADD COLUMN "lockWaiting" boolean NOT NULL DEFAULT false`);
    await queryRunner.query(`ALTER TABLE "workflow_runs" ADD COLUMN "lockWaitSince" timestamptz`);
    await queryRunner.query(`ALTER TABLE "workflow_runs" ADD COLUMN "lockTakenAt" timestamptz`);
    await queryRunner.query(`ALTER TABLE "workflow_runs" ADD COLUMN "lockNoticeAt" timestamptz`);
    await queryRunner.query(`CREATE INDEX "IDX_workflow_runs_lock_group" ON "workflow_runs" ("organizationId", "lockGroup") WHERE "lockGroup" IS NOT NULL`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "IDX_workflow_runs_lock_group"`);
    for (const column of ["lockNoticeAt", "lockTakenAt", "lockWaitSince", "lockWaiting", "lockMode", "lockGroup"]) {
      await queryRunner.query(`ALTER TABLE "workflow_runs" DROP COLUMN "${column}"`);
    }
  }
}
