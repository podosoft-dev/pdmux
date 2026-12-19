import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Whether it was told that a run began (`docs/WORKFLOWS.md` §3.8), kept on the run: `startDueAt` since when somebody is to hear of it,
 * `startToldAt` when they did.
 *
 * Both null on the runs there are, and on those an older server goes on making. The engine writes `startDueAt` before it makes the first
 * step that acts, so a run with such a step and neither time was begun, and told, by an older server.
 *
 * Additive and with no row written, so it can be applied while the server is up, on both databases.
 */
export class AddRunStartNotice1797401300000 implements MigrationInterface {
  name = "AddRunStartNotice1797401300000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflow_runs" ADD COLUMN "startDueAt" timestamptz`);
    await queryRunner.query(`ALTER TABLE "workflow_runs" ADD COLUMN "startToldAt" timestamptz`);
    // Of the runs whose start is still to be told, which is none but for a moment: the sweep asks for them every minute.
    await queryRunner.query(`CREATE INDEX "IDX_workflow_runs_start_untold" ON "workflow_runs" ("startDueAt") WHERE "startDueAt" IS NOT NULL AND "startToldAt" IS NULL`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "IDX_workflow_runs_start_untold"`);
    await queryRunner.query(`ALTER TABLE "workflow_runs" DROP COLUMN "startToldAt"`);
    await queryRunner.query(`ALTER TABLE "workflow_runs" DROP COLUMN "startDueAt"`);
  }
}
