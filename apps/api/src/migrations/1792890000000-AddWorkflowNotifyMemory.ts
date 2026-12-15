import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * What a notify step with a key remembers: when the key last sent and how many notifications it held
 * back since (`workflow_notify_memory`, one row per workflow and key). A new table, nothing read or
 * changed in the existing ones, so it can be applied while the server is up and before the code that
 * uses it. It goes with its workflow.
 */
export class AddWorkflowNotifyMemory1792890000000 implements MigrationInterface {
  name = "AddWorkflowNotifyMemory1792890000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "workflow_notify_memory" (
        "workflowId" uuid NOT NULL,
        "key" varchar(200) NOT NULL,
        "lastSentAt" timestamptz NOT NULL,
        "held" integer NOT NULL DEFAULT 0,
        CONSTRAINT "PK_workflow_notify_memory" PRIMARY KEY ("workflowId", "key"),
        CONSTRAINT "FK_workflow_notify_memory_workflow" FOREIGN KEY ("workflowId") REFERENCES "workflows"("id") ON DELETE CASCADE
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "workflow_notify_memory"`);
  }
}
