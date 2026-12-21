import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * What a workflow remembers of each issue its runs are about (`workflow_issues`, one row per workflow and issue): the values its
 * steps wrote, and how the runs that are gone ended. A new table, nothing read or changed in the existing ones, so it can be applied
 * while the server is up and before the code that uses it. It goes with its workflow.
 */
export class AddWorkflowIssues1797401400000 implements MigrationInterface {
  name = "AddWorkflowIssues1797401400000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "workflow_issues" (
        "workflowId" uuid NOT NULL,
        "subjectKey" varchar(200) NOT NULL,
        "organizationId" varchar(128) NOT NULL,
        "subjectUrl" varchar(2048),
        "state" jsonb NOT NULL DEFAULT '{}',
        "tries" jsonb,
        "triesFrom" timestamptz,
        "revision" integer NOT NULL DEFAULT 0,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_workflow_issues" PRIMARY KEY ("workflowId", "subjectKey"),
        CONSTRAINT "FK_workflow_issues_workflow" FOREIGN KEY ("workflowId") REFERENCES "workflows"("id") ON DELETE CASCADE
      )
    `);
    await queryRunner.query(`CREATE INDEX "IDX_workflow_issues_touched" ON "workflow_issues" ("workflowId", "updatedAt")`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "workflow_issues"`);
  }
}
