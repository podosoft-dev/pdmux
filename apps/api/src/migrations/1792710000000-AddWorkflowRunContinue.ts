import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * A run that continues an ended one, and the steps it carried over from it.
 *
 * - `workflow_runs.continuedFromRunId`: the ended run this one continues. Null — every
 *   existing row, and every run a person, a schedule, a webhook or an event started — means
 *   it continues none. Not a foreign key: the earlier run is kept as long as any run, and a
 *   run that outlives it still says where it came from.
 * - `workflow_runs.continuedFromNodeId`: the node it continued from, as the definition names it.
 * - `workflow_steps.carriedFromRunId`: on a step the new run took over from the earlier one
 *   without running it, that run's id. Null means the step ran in its own run.
 *
 * The earlier run is never changed: its link to the run that continues it is read from the
 * new run's column. Additive, so it can be applied while the server is up.
 */
export class AddWorkflowRunContinue1792710000000 implements MigrationInterface {
  name = "AddWorkflowRunContinue1792710000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflow_runs" ADD COLUMN "continuedFromRunId" uuid`);
    await queryRunner.query(`ALTER TABLE "workflow_runs" ADD COLUMN "continuedFromNodeId" varchar(64)`);
    await queryRunner.query(`ALTER TABLE "workflow_steps" ADD COLUMN "carriedFromRunId" uuid`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflow_steps" DROP COLUMN "carriedFromRunId"`);
    await queryRunner.query(`ALTER TABLE "workflow_runs" DROP COLUMN "continuedFromNodeId"`);
    await queryRunner.query(`ALTER TABLE "workflow_runs" DROP COLUMN "continuedFromRunId"`);
  }
}
