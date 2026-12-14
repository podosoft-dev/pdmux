import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Whether a workflow's start accepted the CLI's question about trusting its folder.
 *
 * - `session_dispatches.folderTrustAccepted`: the agent pressed accept on the CLI's own
 *   question about trusting the folder the start named, under the workflow's
 *   `allowBypass`. The start step reads it into its record and its audit row. Every
 *   existing row, and every dispatch that is not such a start, is false.
 *
 * Additive with a default, so it can be applied while the server is up, before the code
 * that writes it: the server it replaces neither reads nor writes the column.
 */
export class AddDispatchFolderTrustAccepted1792765000000 implements MigrationInterface {
  name = "AddDispatchFolderTrustAccepted1792765000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "session_dispatches" ADD COLUMN "folderTrustAccepted" boolean NOT NULL DEFAULT false`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "session_dispatches" DROP COLUMN "folderTrustAccepted"`);
  }
}
