import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Which MCP credential started a run.
 *
 * - `startedViaKeyId`: the id of the key whose MCP call started the run. Null — every existing
 *   row, and every run a person or a trigger started — means no key did.
 *
 * A key a server administrator gave the `workflow:approve` scope may decide approvals over MCP,
 * but never on a run it started itself: that would be the same credential asking to go through a
 * gate and opening it. This column is how the refusal knows. Who decided, and through which key, is in
 * the step's `decision` (jsonb), which needs no change.
 *
 * Additive, so it can be applied while the server is up.
 */
export class AddWorkflowRunStartedViaKey1792660000000 implements MigrationInterface {
  name = "AddWorkflowRunStartedViaKey1792660000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflow_runs" ADD COLUMN "startedViaKeyId" varchar(64)`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflow_runs" DROP COLUMN "startedViaKeyId"`);
  }
}
