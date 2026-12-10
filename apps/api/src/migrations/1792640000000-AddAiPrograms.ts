import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * The AI CLIs an organization defines beyond the ones every agent ships.
 *
 * One row per program id in a scope; the definition is one JSON document
 * (`AiProgramSpec` in `@pdmux/core`), checked in code, because it grows a field at a
 * time with the agent's profile and a column per flag would be a migration per flag.
 *
 * Additive, so it can be applied while the server is up.
 */
export class AddAiPrograms1792640000000 implements MigrationInterface {
  name = "AddAiPrograms1792640000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "ai_programs" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "organizationId" varchar(128) NOT NULL,
        "programId" varchar(32) NOT NULL,
        "spec" jsonb NOT NULL,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_ai_programs" PRIMARY KEY ("id")
      )
    `);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_ai_programs_organization_program" ON "ai_programs" ("organizationId", "programId")`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "ai_programs"`);
  }
}
