import type { MigrationInterface, QueryRunner } from "typeorm";

/** Requests for secret values (`secret-requests/secret-request.entity.ts`). A table of its own: nothing else is read or changed. */
export class AddSecretRequests1797403000000 implements MigrationInterface {
  name = "AddSecretRequests1797403000000";

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      CREATE TABLE "secret_requests" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "organizationId" varchar(128) NOT NULL,
        "userId" varchar(128) NOT NULL,
        "credential" varchar(16) NOT NULL,
        "keyId" varchar(128) NOT NULL,
        "keyName" varchar(128) NOT NULL,
        "kind" varchar(48) NOT NULL,
        "slot" varchar(256) NOT NULL,
        "targetType" varchar(48) NOT NULL,
        "targetId" varchar(128),
        "targetName" varchar(256) NOT NULL,
        "address" varchar(2048),
        "settings" jsonb NOT NULL,
        "createdAt" timestamptz NOT NULL,
        "expiresAt" timestamptz NOT NULL,
        "endedAt" timestamptz,
        "outcome" varchar(16),
        CONSTRAINT "PK_secret_requests" PRIMARY KEY ("id")
      )
    `);
    await runner.query(`CREATE UNIQUE INDEX "IDX_secret_requests_open" ON "secret_requests" ("organizationId", "kind", "slot") WHERE "endedAt" IS NULL`);
    await runner.query(`CREATE INDEX "IDX_secret_requests_key" ON "secret_requests" ("keyId", "createdAt")`);
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`DROP TABLE "secret_requests"`);
  }
}
