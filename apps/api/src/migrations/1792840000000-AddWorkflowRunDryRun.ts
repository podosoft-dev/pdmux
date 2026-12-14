import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * A run's dry state: `workflow_runs.dryRun` is true for a run a person or a key started as a dry
 * run, whose steps that write to an outside service record what they would send instead of
 * sending it (`docs/WORKFLOWS.md`). It is set when the run is recorded and never changes.
 *
 * Additive, with a default that describes every existing row (none was a dry run), so it can be
 * applied while the server is up and before the code that reads it: the older code never writes
 * it, and every run it records is an ordinary one.
 */
export class AddWorkflowRunDryRun1792840000000 implements MigrationInterface {
  name = "AddWorkflowRunDryRun1792840000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflow_runs" ADD COLUMN "dryRun" boolean NOT NULL DEFAULT false`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflow_runs" DROP COLUMN "dryRun"`);
  }
}
