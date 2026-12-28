import type { MigrationInterface, QueryRunner } from "typeorm";

/** Pictures that replace the product's icons (`identity-icons/identity-icon.entity.ts`). A table of its own. */
export class AddIdentityIcons1797403100000 implements MigrationInterface {
  name = "AddIdentityIcons1797403100000";

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      CREATE TABLE "identity_icons" (
        "key" varchar(64) NOT NULL,
        "theme" varchar(8) NOT NULL,
        "imageId" uuid NOT NULL,
        "image" text NOT NULL,
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_identity_icons" PRIMARY KEY ("key", "theme")
      )
    `);
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`DROP TABLE "identity_icons"`);
  }
}
