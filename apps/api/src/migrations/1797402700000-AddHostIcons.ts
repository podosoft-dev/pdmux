import type { MigrationInterface, QueryRunner } from "typeorm";

/** Image and reference change together on a single host row. Removing the host removes both. */
export class AddHostIcons1797402700000 implements MigrationInterface {
  name = "AddHostIcons1797402700000";

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`ALTER TABLE "hosts"
      ADD COLUMN "distributionId" varchar(64),
      ADD COLUMN "iconMode" varchar(8) NOT NULL DEFAULT 'auto',
      ADD COLUMN "iconKey" varchar(64),
      ADD COLUMN "iconImageId" uuid,
      ADD COLUMN "iconImage" text`);
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`ALTER TABLE "hosts"
      DROP COLUMN "iconImage", DROP COLUMN "iconImageId", DROP COLUMN "iconKey",
      DROP COLUMN "iconMode", DROP COLUMN "distributionId"`);
  }
}
