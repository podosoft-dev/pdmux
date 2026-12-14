import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * A claim a workflow run set ends with the run's lease on the session (`docs/WORKFLOWS.md`,
 * claim steps).
 *
 * - `work_claims.leaseSlotId`: the lease row (`automation_slots.id`) the run held when its
 *   `claim.set` created the claim, or null. Null is every claim a person or a tool set, and
 *   every claim that existed before this migration.
 * - `ON DELETE CASCADE`: every path that ends a lease deletes its row (a release, the run's
 *   end, expiry, an ended session, automation turned off), and the database takes the
 *   claims with it, in the same statement. No path can forget them.
 *
 * Additive, so it can be applied while the server is up: the code before it never reads
 * the column.
 */
export class AddClaimLeases1792850000000 implements MigrationInterface {
  name = "AddClaimLeases1792850000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "work_claims" ADD COLUMN "leaseSlotId" uuid`);
    await queryRunner.query(`ALTER TABLE "work_claims" ADD CONSTRAINT "FK_work_claims_lease_slot" FOREIGN KEY ("leaseSlotId") REFERENCES "automation_slots"("id") ON DELETE CASCADE`);
    await queryRunner.query(`CREATE INDEX "IDX_work_claims_lease_slot" ON "work_claims" ("leaseSlotId")`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "IDX_work_claims_lease_slot"`);
    await queryRunner.query(`ALTER TABLE "work_claims" DROP CONSTRAINT "FK_work_claims_lease_slot"`);
    await queryRunner.query(`ALTER TABLE "work_claims" DROP COLUMN "leaseSlotId"`);
  }
}
