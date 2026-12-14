import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * A claim's issue key holds 200 characters instead of 64 (`CLAIM_LIMITS.issue`), so a claim
 * can name any subject key a run carries: a GitHub key from a 39-character owner and a
 * 100-character repository name is about 150.
 *
 * Widening a varchar changes only the column's type in PostgreSQL; no row is rewritten. It can
 * be applied while the server is up and before the code: the older code never writes more than
 * 64. Going down cuts a longer key to 64 characters (Postgres counts characters, so the cut is
 * never inside one), since the narrower column cannot hold it.
 */
export class WidenClaimIssue1792880000000 implements MigrationInterface {
  name = "WidenClaimIssue1792880000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "work_claims" ALTER COLUMN "issue" TYPE varchar(200)`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`UPDATE "work_claims" SET "issue" = left("issue", 64) WHERE char_length("issue") > 64`);
    await queryRunner.query(`ALTER TABLE "work_claims" ALTER COLUMN "issue" TYPE varchar(64)`);
  }
}
