import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * How long a claim was set to live, so that it can be made longer while its session works (`docs/CLAIMS.md` §3).
 *
 * `work_claims.ttlSec`: null is the default lifetime, which is what the claims there are get. Without it a claim
 * set for 10 minutes would be renewed for a day.
 *
 * Additive and with no row written, so it can be applied while the server is up, on both databases.
 */
export class AddClaimLifetime1797400800000 implements MigrationInterface {
  name = "AddClaimLifetime1797400800000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "work_claims" ADD COLUMN "ttlSec" integer`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "work_claims" DROP COLUMN "ttlSec"`);
  }
}
