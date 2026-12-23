import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Host credentials: what a scope keeps encrypted (`host_credentials`), where each goes
 * (`host_credential_targets`, a tag or one host) and how each stands on a host
 * (`host_credential_states`). `vm_providers` gets a column that may be empty: which of its settings an
 * administrator confirmed. Nothing else of the existing tables is read or changed, so it can be applied while the
 * server is up and before the code that uses it.
 *
 * ⚠ A STATE'S `credentialId` HAS NO FOREIGN KEY ON PURPOSE. The row outlives the credential until the host
 * confirms the removal, and is what says that a deleted credential is still on a machine.
 */
export class AddHostCredentials1797402200000 implements MigrationInterface {
  name = "AddHostCredentials1797402200000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "host_credentials" (
        "id" uuid NOT NULL,
        "organizationId" varchar(128) NOT NULL,
        "name" varchar(48) NOT NULL,
        "kind" varchar(16) NOT NULL,
        "target" varchar(255) NOT NULL,
        "replaceExisting" boolean NOT NULL DEFAULT false,
        "secret" text NOT NULL,
        "revision" uuid NOT NULL,
        "createdBy" text,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_host_credentials" PRIMARY KEY ("id")
      )
    `);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_host_credentials_organization_name" ON "host_credentials" ("organizationId", "name")`);
    await queryRunner.query(`
      CREATE TABLE "host_credential_targets" (
        "id" uuid NOT NULL,
        "credentialId" uuid NOT NULL,
        "tag" varchar(32),
        "hostId" uuid,
        CONSTRAINT "PK_host_credential_targets" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_host_credential_targets_one" CHECK (("tag" IS NULL) <> ("hostId" IS NULL)),
        CONSTRAINT "FK_host_credential_targets_credential" FOREIGN KEY ("credentialId") REFERENCES "host_credentials"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_host_credential_targets_host" FOREIGN KEY ("hostId") REFERENCES "hosts"("id") ON DELETE CASCADE
      )
    `);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_host_credential_targets_tag" ON "host_credential_targets" ("credentialId", "tag")`);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_host_credential_targets_host" ON "host_credential_targets" ("credentialId", "hostId")`);
    await queryRunner.query(`
      CREATE TABLE "host_credential_states" (
        "hostId" uuid NOT NULL,
        "credentialId" uuid NOT NULL,
        "credentialName" varchar(48) NOT NULL,
        "kind" varchar(16) NOT NULL,
        "target" varchar(255) NOT NULL,
        "wanted" boolean NOT NULL DEFAULT true,
        "wantedRevision" uuid,
        "appliedRevision" uuid,
        "sentRevisions" text NOT NULL DEFAULT '',
        "unknownRevision" uuid,
        "state" varchar(32) NOT NULL,
        "code" varchar(64),
        "tries" integer NOT NULL DEFAULT 0,
        "changedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_host_credential_states" PRIMARY KEY ("hostId", "credentialId"),
        CONSTRAINT "FK_host_credential_states_host" FOREIGN KEY ("hostId") REFERENCES "hosts"("id") ON DELETE CASCADE
      )
    `);
    await queryRunner.query(`ALTER TABLE "vm_providers" ADD "confirmedSettings" varchar(64)`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "vm_providers" DROP COLUMN "confirmedSettings"`);
    await queryRunner.query(`DROP TABLE "host_credential_states"`);
    await queryRunner.query(`DROP TABLE "host_credential_targets"`);
    await queryRunner.query(`DROP TABLE "host_credentials"`);
  }
}
