import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Permissions a person's approval attached to a workflow run's lease on a session.
 *
 * - `automation_slots.grants`: `{ holderId, runId, names, by }`, or null. Null (every existing
 *   row, and every slot nobody granted anything) means the lease holds no grant, as before.
 *   The grants end with the row: a release, the run's end or the lease's expiry deletes it.
 *
 * Additive, so it can be applied before the code that reads it.
 */
export class AddLeaseGrants1792790000000 implements MigrationInterface {
  name = "AddLeaseGrants1792790000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "automation_slots" ADD COLUMN "grants" jsonb`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "automation_slots" DROP COLUMN "grants"`);
  }
}
