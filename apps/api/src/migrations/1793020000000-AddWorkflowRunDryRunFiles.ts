import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Whether a dry run's issue files are on a host: `workflow_runs.dryRunFiles` is `kept` from the moment a dry run that was
 * asked to save them is recorded, before it writes any, and `removed` once its folder is gone (`docs/WORKFLOWS.md` §5.6).
 * Null for every other run.
 *
 * Additive and nullable, so it can be applied while the server is up and before the code that writes it. Taking it away
 * forgets which dry runs still have files on a host: those stay there.
 */
export class AddWorkflowRunDryRunFiles1793020000000 implements MigrationInterface {
  name = "AddWorkflowRunDryRunFiles1793020000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflow_runs" ADD COLUMN "dryRunFiles" varchar(8)`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflow_runs" DROP COLUMN "dryRunFiles"`);
  }
}
