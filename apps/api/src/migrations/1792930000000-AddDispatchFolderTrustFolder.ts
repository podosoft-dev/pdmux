import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Which folder a workflow's start judged for the CLI's question about trusting it, and what a
 * dry run's start found.
 *
 * - `session_dispatches.folderTrustFolder`: the folder as the agent judged it, every link
 *   resolved, when it pressed accept or left the question to a person. The start step's record
 *   and audit row name this folder and no other. Null on every existing row, for an agent older
 *   than the field, and for any other dispatch.
 * - `session_dispatches.folderTrustWhy`: why the start left the question to a person when the
 *   declares words do not say it: a word this server knows (`home`, `below`, `unlooked`), or
 *   `other` for a word it does not. Never shown as it is.
 * - `session_dispatches.bypassWarningWouldAccept`: a dry run's start saw the CLI's bypass warning
 *   that a start with the consent would have accepted, and pressed nothing.
 *
 * Additive, nullable or defaulted, so it can be applied while the server is up, before the code
 * that writes it: the server it replaces neither reads nor writes the columns.
 */
export class AddDispatchFolderTrustFolder1792930000000 implements MigrationInterface {
  name = "AddDispatchFolderTrustFolder1792930000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "session_dispatches" ADD COLUMN "folderTrustFolder" character varying(1024)`);
    await queryRunner.query(`ALTER TABLE "session_dispatches" ADD COLUMN "folderTrustWhy" character varying(32)`);
    await queryRunner.query(`ALTER TABLE "session_dispatches" ADD COLUMN "bypassWarningWouldAccept" boolean NOT NULL DEFAULT false`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "session_dispatches" DROP COLUMN "bypassWarningWouldAccept"`);
    await queryRunner.query(`ALTER TABLE "session_dispatches" DROP COLUMN "folderTrustWhy"`);
    await queryRunner.query(`ALTER TABLE "session_dispatches" DROP COLUMN "folderTrustFolder"`);
  }
}
