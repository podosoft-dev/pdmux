import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * What people changed in a run while it ran.
 *
 * - `definition`: the run's own copy of its definition once a person changed a step
 *   still ahead. Null — every existing row — means the version's, unchanged. A run stays
 *   pinned to its version; this copy is that run's alone, never a new version.
 * - `changes`: who changed what and when, newest last: an action, step ids and the names
 *   of the settings that changed. Never a value — a step's settings can hold a prompt.
 *
 * - status `paused`: a person stopped the run from starting more steps until they resume it.
 *
 * Additive, so it can be applied while the server is up.
 */
export class AddWorkflowRunEdits1792630000000 implements MigrationInterface {
  name = "AddWorkflowRunEdits1792630000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflow_runs" ADD COLUMN "definition" text`);
    await queryRunner.query(`ALTER TABLE "workflow_runs" ADD COLUMN "changes" jsonb`);
    await queryRunner.query(`ALTER TABLE "workflow_runs" DROP CONSTRAINT "CHK_workflow_runs_status"`);
    await queryRunner.query(
      `ALTER TABLE "workflow_runs" ADD CONSTRAINT "CHK_workflow_runs_status" CHECK ("status" IN ('pending', 'queued', 'running', 'paused', 'needs-attention', 'succeeded', 'failed', 'cancelled'))`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // A paused run goes back to running: the older code would never move it again.
    await queryRunner.query(`UPDATE "workflow_runs" SET "status" = 'running' WHERE "status" = 'paused'`);
    await queryRunner.query(`ALTER TABLE "workflow_runs" DROP CONSTRAINT "CHK_workflow_runs_status"`);
    await queryRunner.query(
      `ALTER TABLE "workflow_runs" ADD CONSTRAINT "CHK_workflow_runs_status" CHECK ("status" IN ('pending', 'queued', 'running', 'needs-attention', 'succeeded', 'failed', 'cancelled'))`,
    );
    await queryRunner.query(`ALTER TABLE "workflow_runs" DROP COLUMN "changes"`);
    await queryRunner.query(`ALTER TABLE "workflow_runs" DROP COLUMN "definition"`);
  }
}
