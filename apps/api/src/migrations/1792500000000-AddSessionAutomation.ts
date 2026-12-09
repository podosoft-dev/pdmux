import type { MigrationInterface, QueryRunner } from "typeorm";

/** Sessions opted in to automated input, the dispatches into them, and the slots that order them. */
export class AddSessionAutomation1792500000000 implements MigrationInterface {
  name = "AddSessionAutomation1792500000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "session_automations" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "organizationId" varchar(128) NOT NULL,
        "hostId" uuid NOT NULL,
        "backend" varchar(8) NOT NULL,
        "sessionKey" varchar(64) NOT NULL,
        "enabledById" varchar(128) NOT NULL,
        "enabledByName" varchar(255) NOT NULL,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_session_automations" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_session_automations_backend" CHECK ("backend" IN ('native', 'tmux')),
        CONSTRAINT "FK_session_automations_host" FOREIGN KEY ("hostId") REFERENCES "hosts"("id") ON DELETE CASCADE
      )
    `);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_session_automations_session" ON "session_automations" ("hostId", "backend", "sessionKey")`);

    await queryRunner.query(`
      CREATE TABLE "automation_slots" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "resource" varchar(160) NOT NULL,
        "organizationId" varchar(128) NOT NULL,
        "hostId" uuid NOT NULL,
        "kind" varchar(8) NOT NULL,
        "holderId" uuid NOT NULL,
        "ownerId" varchar(128),
        "expiresAt" timestamptz NOT NULL,
        "intervenedAt" timestamptz,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_automation_slots" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_automation_slots_kind" CHECK ("kind" IN ('dispatch', 'lease'))
      )
    `);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_automation_slots_resource" ON "automation_slots" ("resource")`);
    await queryRunner.query(`CREATE INDEX "IDX_automation_slots_host" ON "automation_slots" ("hostId")`);

    await queryRunner.query(`
      CREATE TABLE "session_dispatches" (
        "id" uuid NOT NULL,
        "organizationId" varchar(128) NOT NULL,
        "hostId" uuid NOT NULL,
        "backend" varchar(8) NOT NULL,
        "sessionKey" varchar(64) NOT NULL,
        "action" varchar(8) NOT NULL,
        "status" varchar(16) NOT NULL,
        "request" jsonb,
        "textBytes" integer NOT NULL,
        "leaseId" uuid,
        "attempts" integer NOT NULL,
        "code" varchar(64),
        "message" varchar(512),
        "activity" jsonb,
        "lines" jsonb,
        "via" varchar(8) NOT NULL,
        "requestedById" varchar(128) NOT NULL,
        "requestedByName" varchar(255) NOT NULL,
        "sentAt" timestamptz,
        "finishedAt" timestamptz,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_session_dispatches" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_session_dispatches_action" CHECK ("action" IN ('send', 'start', 'screen')),
        CONSTRAINT "FK_session_dispatches_host" FOREIGN KEY ("hostId") REFERENCES "hosts"("id") ON DELETE CASCADE
      )
    `);
    await queryRunner.query(`CREATE INDEX "IDX_session_dispatches_host_status" ON "session_dispatches" ("hostId", "status")`);
    await queryRunner.query(`CREATE INDEX "IDX_session_dispatches_status_created" ON "session_dispatches" ("status", "createdAt")`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "session_dispatches"`);
    await queryRunner.query(`DROP TABLE "automation_slots"`);
    await queryRunner.query(`DROP TABLE "session_automations"`);
  }
}
