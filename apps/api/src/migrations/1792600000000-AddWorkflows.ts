import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Workflows, the versions a run is pinned to, the runs and their steps — and a third
 * kind of resource slot, the ones a workflow step holds (a host's command slots, an
 * account).
 */
export class AddWorkflows1792600000000 implements MigrationInterface {
  name = "AddWorkflows1792600000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "workflows" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "organizationId" varchar(128) NOT NULL,
        "ownerId" varchar(128) NOT NULL,
        "ownerName" varchar(255) NOT NULL,
        "name" varchar(120) NOT NULL,
        "description" text,
        "enabled" boolean NOT NULL DEFAULT true,
        "triggerType" varchar(24) NOT NULL,
        "currentVersion" integer NOT NULL,
        "webhookTokenHash" varchar(64),
        "webhookSecret" text,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_workflows" PRIMARY KEY ("id")
      )
    `);
    await queryRunner.query(`CREATE INDEX "IDX_workflows_organization" ON "workflows" ("organizationId")`);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_workflows_webhook_token" ON "workflows" ("webhookTokenHash")`);

    await queryRunner.query(`
      CREATE TABLE "workflow_versions" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "workflowId" uuid NOT NULL,
        "version" integer NOT NULL,
        "definition" text NOT NULL,
        "allowBypassSetById" varchar(128),
        "createdById" varchar(128) NOT NULL,
        "createdByName" varchar(255) NOT NULL,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_workflow_versions" PRIMARY KEY ("id"),
        CONSTRAINT "FK_workflow_versions_workflow" FOREIGN KEY ("workflowId") REFERENCES "workflows"("id") ON DELETE CASCADE
      )
    `);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_workflow_versions_workflow_version" ON "workflow_versions" ("workflowId", "version")`);

    await queryRunner.query(`
      CREATE TABLE "workflow_runs" (
        "id" uuid NOT NULL,
        "organizationId" varchar(128) NOT NULL,
        "workflowId" uuid NOT NULL,
        "versionId" uuid NOT NULL,
        "version" integer NOT NULL,
        "ownerId" varchar(128) NOT NULL,
        "ownerName" varchar(255) NOT NULL,
        "ownerTier" varchar(8),
        "trigger" varchar(16) NOT NULL,
        "deliveryId" varchar(160),
        "status" varchar(20) NOT NULL,
        "revision" integer NOT NULL,
        "inputs" jsonb NOT NULL,
        "triggerData" jsonb,
        "code" varchar(64),
        "message" varchar(512),
        "startedById" varchar(128),
        "startedByName" varchar(255),
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "startedAt" timestamptz,
        "finishedAt" timestamptz,
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_workflow_runs" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_workflow_runs_status" CHECK ("status" IN ('pending', 'queued', 'running', 'needs-attention', 'succeeded', 'failed', 'cancelled')),
        CONSTRAINT "FK_workflow_runs_workflow" FOREIGN KEY ("workflowId") REFERENCES "workflows"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_workflow_runs_version" FOREIGN KEY ("versionId") REFERENCES "workflow_versions"("id") ON DELETE CASCADE
      )
    `);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_workflow_runs_delivery" ON "workflow_runs" ("workflowId", "deliveryId")`);
    await queryRunner.query(`CREATE INDEX "IDX_workflow_runs_organization_status" ON "workflow_runs" ("organizationId", "status")`);
    await queryRunner.query(`CREATE INDEX "IDX_workflow_runs_owner_status" ON "workflow_runs" ("ownerId", "status")`);
    await queryRunner.query(`CREATE INDEX "IDX_workflow_runs_status_created" ON "workflow_runs" ("status", "createdAt")`);

    await queryRunner.query(`
      CREATE TABLE "workflow_steps" (
        "id" uuid NOT NULL,
        "runId" uuid NOT NULL,
        "organizationId" varchar(128) NOT NULL,
        "nodeId" varchar(64) NOT NULL,
        "nodeType" varchar(24) NOT NULL,
        "status" varchar(20) NOT NULL,
        "attempt" integer NOT NULL,
        "wakes" integer NOT NULL,
        "branch" varchar(64),
        "output" jsonb,
        "code" varchar(64),
        "message" varchar(512),
        "hostId" uuid,
        "wakeKind" varchar(16),
        "wakeKey" varchar(160),
        "deadlineAt" timestamptz,
        "wakeAt" timestamptz,
        "dispatchId" uuid,
        "decision" jsonb,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "startedAt" timestamptz,
        "finishedAt" timestamptz,
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_workflow_steps" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_workflow_steps_status" CHECK ("status" IN ('queued', 'running', 'waiting', 'succeeded', 'failed', 'skipped', 'cancelled', 'needs-attention')),
        CONSTRAINT "FK_workflow_steps_run" FOREIGN KEY ("runId") REFERENCES "workflow_runs"("id") ON DELETE CASCADE
      )
    `);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_workflow_steps_run_node" ON "workflow_steps" ("runId", "nodeId")`);
    await queryRunner.query(`CREATE INDEX "IDX_workflow_steps_wake" ON "workflow_steps" ("status", "wakeKind", "wakeKey")`);
    await queryRunner.query(`CREATE INDEX "IDX_workflow_steps_dispatch" ON "workflow_steps" ("dispatchId")`);

    await queryRunner.query(`ALTER TABLE "automation_slots" DROP CONSTRAINT "CHK_automation_slots_kind"`);
    await queryRunner.query(`ALTER TABLE "automation_slots" ADD CONSTRAINT "CHK_automation_slots_kind" CHECK ("kind" IN ('dispatch', 'lease', 'flow'))`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DELETE FROM "automation_slots" WHERE "kind" = 'flow'`);
    await queryRunner.query(`ALTER TABLE "automation_slots" DROP CONSTRAINT "CHK_automation_slots_kind"`);
    await queryRunner.query(`ALTER TABLE "automation_slots" ADD CONSTRAINT "CHK_automation_slots_kind" CHECK ("kind" IN ('dispatch', 'lease'))`);
    await queryRunner.query(`DROP TABLE "workflow_steps"`);
    await queryRunner.query(`DROP TABLE "workflow_runs"`);
    await queryRunner.query(`DROP TABLE "workflow_versions"`);
    await queryRunner.query(`DROP TABLE "workflows"`);
  }
}
