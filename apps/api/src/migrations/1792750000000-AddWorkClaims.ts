import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Work claims: what a session says it is working on in a repository (`docs/CLAIMS.md`).
 *
 * - One row per owner and repository. The owner is a session (`hostId`, `backend`,
 *   `sessionKey`) or, reserved for a later phase, a workflow run (`runId`); the CHECK
 *   constraint keeps exactly one of the two.
 * - A host's claims go with the host (`ON DELETE CASCADE`).
 * - `revision` goes up only when the content changes, so an overlap is announced once per
 *   pair of revisions.
 *
 * Additive, so it can be applied while the server is up.
 */
export class AddWorkClaims1792750000000 implements MigrationInterface {
  name = "AddWorkClaims1792750000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "work_claims" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "organizationId" varchar(128) NOT NULL,
        "hostId" uuid,
        "backend" varchar(8),
        "sessionKey" varchar(64),
        "runId" uuid,
        "ownerName" varchar(255) NOT NULL,
        "repo" varchar(200) NOT NULL,
        "repoKey" varchar(200) NOT NULL,
        "issue" varchar(64),
        "branch" varchar(200),
        "paths" jsonb NOT NULL,
        "stage" varchar(16) NOT NULL,
        "revision" integer NOT NULL DEFAULT 1,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        "expiresAt" timestamptz NOT NULL,
        CONSTRAINT "PK_work_claims" PRIMARY KEY ("id"),
        CONSTRAINT "FK_work_claims_host" FOREIGN KEY ("hostId") REFERENCES "hosts"("id") ON DELETE CASCADE,
        CONSTRAINT "CHK_work_claims_owner" CHECK (("hostId" IS NOT NULL AND "backend" IS NOT NULL AND "sessionKey" IS NOT NULL AND "runId" IS NULL) OR ("hostId" IS NULL AND "backend" IS NULL AND "sessionKey" IS NULL AND "runId" IS NOT NULL)),
        CONSTRAINT "CHK_work_claims_stage" CHECK ("stage" IN ('plan', 'implement', 'review', 'merge'))
      )
    `);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_work_claims_session_repo" ON "work_claims" ("hostId", "backend", "sessionKey", "repoKey")`);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_work_claims_run_repo" ON "work_claims" ("runId", "repoKey")`);
    await queryRunner.query(`CREATE INDEX "IDX_work_claims_organization_repo" ON "work_claims" ("organizationId", "repoKey")`);
    await queryRunner.query(`CREATE INDEX "IDX_work_claims_expires" ON "work_claims" ("expiresAt")`);
    await queryRunner.query(`CREATE INDEX "IDX_work_claims_host" ON "work_claims" ("hostId")`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "work_claims"`);
  }
}
