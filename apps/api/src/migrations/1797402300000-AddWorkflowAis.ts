import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * The AIs a scope names for its workflows, and lists of them (`workflow_ais`).
 *
 * A new table only, nothing read or changed in the existing ones, so it can be applied while the server is up and before
 * the code that uses it. What an AI's or a list's settings may be is checked in code, as for `ai_programs`.
 */
export class AddWorkflowAis1797402300000 implements MigrationInterface {
  name = "AddWorkflowAis1797402300000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "workflow_ais" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "organizationId" varchar(128) NOT NULL,
        "key" varchar(48) NOT NULL,
        "label" varchar(64) NOT NULL,
        "kind" varchar(8) NOT NULL,
        "enabled" boolean NOT NULL DEFAULT true,
        "spec" jsonb NOT NULL,
        "revision" integer NOT NULL DEFAULT 1,
        "updatedBy" varchar(128),
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_workflow_ais" PRIMARY KEY ("id")
      )
    `);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_workflow_ais_organization_key" ON "workflow_ais" ("organizationId", "key")`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "workflow_ais"`);
  }
}
