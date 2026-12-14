import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Whether a workflow's start accepted the CLI's bypass warning.
 *
 * - `session_dispatches.bypassWarningAccepted`: the agent pressed accept on the CLI's own
 *   first-time warning about a mode that asks before nothing, under the workflow's
 *   `allowBypass`. The start step reads it into its record and its audit row. Every
 *   existing row, and every dispatch that is not such a start, is false.
 *
 * Additive with a default, so it can be applied while the server is up, before the code
 * that writes it: the server it replaces neither reads nor writes the column.
 */
export class AddDispatchBypassWarningAccepted1792760000000 implements MigrationInterface {
  name = "AddDispatchBypassWarningAccepted1792760000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "session_dispatches" ADD COLUMN "bypassWarningAccepted" boolean NOT NULL DEFAULT false`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "session_dispatches" DROP COLUMN "bypassWarningAccepted"`);
  }
}
