import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * The named HTTP connections a workflow's `http.request` goes through.
 *
 * One row per connection name in a scope. Header values are one encrypted document
 * (`headerSecret`), their names a separate clear list, so listing never decrypts.
 *
 * Additive, so it can be applied while the server is up.
 */
export class AddHttpConnections1792650000000 implements MigrationInterface {
  name = "AddHttpConnections1792650000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "http_connections" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "organizationId" varchar(128) NOT NULL,
        "name" varchar(48) NOT NULL,
        "baseUrl" varchar(2048) NOT NULL,
        "methods" jsonb NOT NULL,
        "headerNames" jsonb NOT NULL,
        "headerSecret" text,
        "internal" boolean NOT NULL DEFAULT false,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_http_connections" PRIMARY KEY ("id")
      )
    `);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_http_connections_organization_name" ON "http_connections" ("organizationId", "name")`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "http_connections"`);
  }
}
