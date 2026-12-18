import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * `resource_shares`: a person opens a host, one native terminal session or a workflow of their own
 * personal scope to a team they are in (`fleet/resource-share.entity.ts`).
 *
 * A share goes with what it names: deleting the host, the workflow, the team or the person who granted it
 * deletes the share. It is also bound to the owner's membership of the team (`ownerTeamMemberId`, PodoKit's
 * `teamMember.id`): when that row goes, the column is set to null and the share no longer counts, so joining
 * the team again does not bring it back. Not a cascade: the share stays until PodoKit's notice or the next
 * listing ends it, so the end is logged with its reason. One share per resource and team (a partial unique index per type); a second grant to
 * the same team changes the level of the first. The check keeps each row to one target and to the levels
 * that fit it, so a host can never hold `run` and a workflow never `operate`.
 *
 * Additive: a new table nothing older reads, so it can be applied while the server is up. Nothing reads it
 * while the `teamSharing` app flag is off (the default).
 */
export class AddResourceShares1797400300000 implements MigrationInterface {
  name = "AddResourceShares1797400300000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "resource_shares" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "resourceType" varchar(16) NOT NULL,
        "hostId" uuid,
        "sessionKey" varchar(128),
        "workflowId" uuid,
        "homeScope" varchar(128) NOT NULL,
        "teamId" text NOT NULL,
        "level" varchar(16) NOT NULL,
        "grantedBy" text NOT NULL,
        "ownerTeamMemberId" text,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_resource_shares" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_resource_shares_target" CHECK (
          ("resourceType" = 'host' AND "hostId" IS NOT NULL AND "sessionKey" IS NULL AND "workflowId" IS NULL AND "level" IN ('view', 'operate'))
          OR ("resourceType" = 'session' AND "hostId" IS NOT NULL AND "sessionKey" IS NOT NULL AND "workflowId" IS NULL AND "level" IN ('view', 'operate'))
          OR ("resourceType" = 'workflow' AND "workflowId" IS NOT NULL AND "hostId" IS NULL AND "sessionKey" IS NULL AND "level" IN ('view', 'run'))
        ),
        CONSTRAINT "FK_resource_shares_host" FOREIGN KEY ("hostId") REFERENCES "hosts" ("id") ON DELETE CASCADE,
        CONSTRAINT "FK_resource_shares_workflow" FOREIGN KEY ("workflowId") REFERENCES "workflows" ("id") ON DELETE CASCADE,
        CONSTRAINT "FK_resource_shares_team" FOREIGN KEY ("teamId") REFERENCES "team" ("id") ON DELETE CASCADE,
        CONSTRAINT "FK_resource_shares_granted_by" FOREIGN KEY ("grantedBy") REFERENCES "user" ("id") ON DELETE CASCADE,
        CONSTRAINT "FK_resource_shares_owner_team_member" FOREIGN KEY ("ownerTeamMemberId") REFERENCES "teamMember" ("id") ON DELETE SET NULL
      )
    `);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_resource_shares_host_team" ON "resource_shares" ("hostId", "teamId") WHERE "resourceType" = 'host'`);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_resource_shares_session_team" ON "resource_shares" ("hostId", "sessionKey", "teamId") WHERE "resourceType" = 'session'`);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_resource_shares_workflow_team" ON "resource_shares" ("workflowId", "teamId") WHERE "resourceType" = 'workflow'`);
    await queryRunner.query(`CREATE INDEX "IDX_resource_shares_team" ON "resource_shares" ("teamId")`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "resource_shares"`);
  }
}
