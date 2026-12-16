import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * `workflows.enabledAt`: when the workflow was last switched on, for `issue.find`'s `skip.createdBefore`.
 *
 * Additive and nullable. ⚠ THE EXACT TIME OF A WORKFLOW THAT IS ON NOW WAS NEVER KEPT: its last change stands in for it, which
 * is the switch itself or a later save. Switching the workflow off and on sets the exact time. One that is off keeps none: it
 * reads as never switched on. The older code does not know the column, so the migration can run while the server is up.
 */
export class AddWorkflowEnabledAt1793000000100 implements MigrationInterface {
  name = "AddWorkflowEnabledAt1793000000100";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflows" ADD COLUMN "enabledAt" timestamptz NULL`);
    await queryRunner.query(`UPDATE "workflows" SET "enabledAt" = "updatedAt" WHERE "enabled" = true`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflows" DROP COLUMN "enabledAt"`);
  }
}
