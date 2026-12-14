import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * What a workflow run says on the session it holds (`docs/WORKFLOWS.md`, session tags).
 *
 * - `automation_slots.runId`: the run that took the lease, or null (a lease a person or a tool
 *   took, and every lease that existed before this migration). The chip on the session's head
 *   is read from the run through it, so it is there exactly as long as the row is.
 * - `automation_slots.runTags`: the run's `session.tag` answer, a JSON list of short texts, or
 *   null. It lives on the row of the hold, so it ends with the hold in the same statement that
 *   ends the lease (a release, the run's end, expiry, an ended session): no step removes it.
 *
 * Additive, so it can be applied while the server is up: the code before it never reads either column.
 */
export class AddLeaseRunTags1792870000000 implements MigrationInterface {
  name = "AddLeaseRunTags1792870000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "automation_slots" ADD COLUMN "runId" uuid`);
    await queryRunner.query(`ALTER TABLE "automation_slots" ADD COLUMN "runTags" jsonb`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "automation_slots" DROP COLUMN "runTags"`);
    await queryRunner.query(`ALTER TABLE "automation_slots" DROP COLUMN "runId"`);
  }
}
