import type { MigrationInterface, QueryRunner } from "typeorm";

export class AddWorkflowIssueMoves1797402000000 implements MigrationInterface {
  name = "AddWorkflowIssueMoves1797402000000";

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`ALTER TABLE "workflow_issues"
      ADD COLUMN "stage" varchar(32), ADD COLUMN "stageSeenAt" timestamptz,
      ADD COLUMN "claimRunId" uuid, ADD COLUMN "claim" jsonb,
      ADD COLUMN "ownWriteAt" timestamptz, ADD COLUMN "giveBackDueAt" timestamptz,
      ADD COLUMN "giveBackTries" integer NOT NULL DEFAULT 0, ADD COLUMN "giveBackCode" varchar(64),
      ADD COLUMN "seenCommentAt" timestamptz, ADD COLUMN "seenCommentId" varchar(100)`);
    await runner.query('CREATE UNIQUE INDEX "IDX_workflow_issues_claimed" ON "workflow_issues" ("organizationId", "subjectKey") WHERE "claimRunId" IS NOT NULL');
    await runner.query('CREATE INDEX "IDX_workflow_issues_give_back" ON "workflow_issues" ("giveBackDueAt") WHERE "giveBackDueAt" IS NOT NULL');
    await runner.query(`CREATE TABLE "workflow_issue_moves" (
      "id" uuid NOT NULL DEFAULT gen_random_uuid(), "workflowId" uuid NOT NULL,
      "organizationId" varchar(128) NOT NULL, "subjectKey" varchar(200) NOT NULL,
      "runId" uuid, "stepId" uuid, "kind" varchar(16) NOT NULL,
      "fromStage" varchar(32), "toStage" varchar(32), "assigneeBefore" varchar(200), "assigneeAfter" varchar(200),
      "status" varchar(16) NOT NULL, "code" varchar(64), "createdAt" timestamptz NOT NULL, "endedAt" timestamptz,
      CONSTRAINT "PK_workflow_issue_moves" PRIMARY KEY ("id"),
      CONSTRAINT "FK_workflow_issue_moves_workflow" FOREIGN KEY ("workflowId") REFERENCES "workflows"("id") ON DELETE CASCADE
    )`);
    await runner.query('CREATE INDEX "IDX_workflow_issue_moves_issue" ON "workflow_issue_moves" ("workflowId", "subjectKey", "createdAt")');
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP TABLE "workflow_issue_moves"');
    await runner.query(`ALTER TABLE "workflow_issues"
      DROP COLUMN "stage", DROP COLUMN "stageSeenAt", DROP COLUMN "claimRunId", DROP COLUMN "claim",
      DROP COLUMN "ownWriteAt", DROP COLUMN "giveBackDueAt", DROP COLUMN "giveBackTries", DROP COLUMN "giveBackCode",
      DROP COLUMN "seenCommentAt", DROP COLUMN "seenCommentId"`);
  }
}
