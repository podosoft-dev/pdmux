import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * The typing a lease's holder acknowledged.
 *
 * - `automation_slots.acknowledgedAt`: the `humanInputAt` a workflow's wait saw when it took
 *   its `intervened` branch. The lease then takes dispatches again, and only typing after it
 *   stops the lease again. Null (every existing row, and every slot that is not a lease)
 *   means nothing was acknowledged, as before.
 *
 * Additive, so it can be applied while the server is up.
 */
export class AddLeaseAcknowledgedAt1792700000000 implements MigrationInterface {
  name = "AddLeaseAcknowledgedAt1792700000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "automation_slots" ADD COLUMN "acknowledgedAt" timestamptz`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "automation_slots" DROP COLUMN "acknowledgedAt"`);
  }
}
