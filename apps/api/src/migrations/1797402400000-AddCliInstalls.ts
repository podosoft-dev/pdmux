import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * AI CLI installs: the version of each a scope wants (`ai_cli_installs`), where it goes (`ai_cli_install_targets`, a tag
 * or one host) and how it stands on a host (`ai_cli_install_states`). New tables only, nothing read or changed in the
 * existing ones, so it can be applied while the server is up and before the code that uses it.
 *
 * ⚠ A STATE NAMES THE PROGRAM AND HAS NO FOREIGN KEY TO THE INSTALL ON PURPOSE. The row outlives the install until the
 * host confirms the removal.
 */
export class AddCliInstalls1797402400000 implements MigrationInterface {
  name = "AddCliInstalls1797402400000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "ai_cli_installs" (
        "id" uuid NOT NULL,
        "organizationId" varchar(128) NOT NULL,
        "programId" varchar(32) NOT NULL,
        "version" varchar(32) NOT NULL,
        "files" jsonb NOT NULL,
        "checkedBy" varchar(16) NOT NULL,
        "revision" uuid NOT NULL,
        "createdBy" text,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_ai_cli_installs" PRIMARY KEY ("id")
      )
    `);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_ai_cli_installs_organization_program" ON "ai_cli_installs" ("organizationId", "programId")`);
    await queryRunner.query(`
      CREATE TABLE "ai_cli_install_targets" (
        "id" uuid NOT NULL,
        "installId" uuid NOT NULL,
        "tag" varchar(32),
        "hostId" uuid,
        CONSTRAINT "PK_ai_cli_install_targets" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_ai_cli_install_targets_one" CHECK (("tag" IS NULL) <> ("hostId" IS NULL)),
        CONSTRAINT "FK_ai_cli_install_targets_install" FOREIGN KEY ("installId") REFERENCES "ai_cli_installs"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_ai_cli_install_targets_host" FOREIGN KEY ("hostId") REFERENCES "hosts"("id") ON DELETE CASCADE
      )
    `);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_ai_cli_install_targets_tag" ON "ai_cli_install_targets" ("installId", "tag")`);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_ai_cli_install_targets_host" ON "ai_cli_install_targets" ("installId", "hostId")`);
    await queryRunner.query(`
      CREATE TABLE "ai_cli_install_states" (
        "hostId" uuid NOT NULL,
        "programId" varchar(32) NOT NULL,
        "wantedRevision" uuid,
        "appliedVersion" varchar(32),
        "state" varchar(32) NOT NULL,
        "code" varchar(64),
        "tries" integer NOT NULL DEFAULT 0,
        "inUse" integer,
        "changedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_ai_cli_install_states" PRIMARY KEY ("hostId", "programId"),
        CONSTRAINT "FK_ai_cli_install_states_host" FOREIGN KEY ("hostId") REFERENCES "hosts"("id") ON DELETE CASCADE
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "ai_cli_install_states"`);
    await queryRunner.query(`DROP TABLE "ai_cli_install_targets"`);
    await queryRunner.query(`DROP TABLE "ai_cli_installs"`);
  }
}
