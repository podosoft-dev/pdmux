import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Why a workflow's start left the CLI's question about trusting its folder to a person.
 *
 * - `session_dispatches.folderTrustDeclares`: the words from the contract's closed list
 *   (`settings`, `hooks`, `mcp`) for what the question named and what the agent found in the
 *   folder. The start step reads it into its record. Null on every existing row and on every
 *   dispatch that is not such a start. Never the screen's text.
 *
 * Additive and nullable, so it can be applied while the server is up, before the code that
 * writes it: the server it replaces neither reads nor writes the column.
 */
export class AddDispatchFolderTrustDeclares1792910000000 implements MigrationInterface {
  name = "AddDispatchFolderTrustDeclares1792910000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "session_dispatches" ADD COLUMN "folderTrustDeclares" jsonb`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "session_dispatches" DROP COLUMN "folderTrustDeclares"`);
  }
}
