import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * The extra permissions of personal API keys (`key-permissions/key-permission.entity.ts`). A table of its own: no key
 * and no other table is read or changed, so every key starts without one, and it can be applied while the server is up.
 */
export class AddApiKeyPermissions1797402800000 implements MigrationInterface {
  name = "AddApiKeyPermissions1797402800000";

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      CREATE TABLE "api_key_permissions" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "keyId" varchar(128) NOT NULL,
        "permission" varchar(32) NOT NULL,
        "grantedBy" varchar(128) NOT NULL,
        "grantedAt" timestamptz NOT NULL,
        "expiresAt" timestamptz NOT NULL,
        "endedAt" timestamptz,
        "endedBy" varchar(128),
        CONSTRAINT "PK_api_key_permissions" PRIMARY KEY ("id")
      )
    `);
    await runner.query(`CREATE UNIQUE INDEX "IDX_api_key_permissions_open" ON "api_key_permissions" ("keyId", "permission") WHERE "endedAt" IS NULL`);
    await runner.query(`CREATE INDEX "IDX_api_key_permissions_giver" ON "api_key_permissions" ("grantedBy")`);
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`DROP TABLE "api_key_permissions"`);
  }
}
