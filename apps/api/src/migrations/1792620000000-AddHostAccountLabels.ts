import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * A person's label for the account each AI CLI on a host bills to, by provider id
 * (`{"claude":"work"}`).
 *
 * The label is typed, never read off the host: the account id an AI CLI keeps sits
 * beside its token, and the agent does not open that file. The same provider and label
 * on two hosts is one account. Empty object by default — no host has an account until
 * somebody names it — so existing rows need no backfill.
 *
 * Additive, so it can be applied while the server is up.
 */
export class AddHostAccountLabels1792620000000 implements MigrationInterface {
  name = "AddHostAccountLabels1792620000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "hosts" ADD COLUMN "accountLabels" jsonb NOT NULL DEFAULT '{}'::jsonb`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "hosts" DROP COLUMN "accountLabels"`);
  }
}
