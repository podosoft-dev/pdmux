import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Session notes stay for people after a session can no longer receive them, for the
 * organization's `sessionNoteRetentionDays` (`docs/SESSION-NOTES.md`).
 *
 * - `sessionEndedAt`, `senderEndedAt`: the session at that end ended. A tmux id is used again,
 *   so a kept note needs to say it belongs to an earlier session of that id.
 * - `senderUnreported`: the sender was not in any report of its host yet. Null on the notes there are.
 * - `sessionName`, `senderSessionName`: the two sessions' own names.
 * - `readBy`: whether the session read the note or a person marked it read. Null on the notes
 *   read before this: nothing says who did.
 * - `textKo`: pdmux's overlap notice in Korean, for the people who read it. Null on the notes there
 *   are: they show the sentence they were stored with.
 *
 * The indexes are for what runs all the time over a table that now keeps notes for months: a host's
 * report finds the sessions at either end that did not end yet, and the minute's cleanup its
 * organizations' oldest notes, the emptied rows and the hosts that moved. ⚠ `varchar_pattern_ops`: a
 * `LIKE 'session:<host>/%'` cannot use a plain index unless the database's collation is C.
 *
 * ⚠ NO ROW IS WRITTEN HERE: the notes there are keep their life, and nothing is marked ended. `expiresAt` alone says whether a session can receive a note, before
 * and after, so going down leaves nothing that an older server would hand to a session.
 *
 * Additive, so it can be applied while the server is up.
 */
export class KeepSessionNotes1797400600000 implements MigrationInterface {
  name = "KeepSessionNotes1797400600000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "session_notes"
        ADD COLUMN "sessionName" varchar(255),
        ADD COLUMN "sessionEndedAt" timestamptz,
        ADD COLUMN "senderSessionName" varchar(255),
        ADD COLUMN "senderEndedAt" timestamptz,
        ADD COLUMN "senderUnreported" boolean,
        ADD COLUMN "readBy" varchar(16),
        ADD COLUMN "textKo" text,
        ADD CONSTRAINT "CHK_session_notes_read_by" CHECK ("readBy" IN ('session', 'person'))
    `);
    await queryRunner.query(`CREATE INDEX "IDX_session_notes_history" ON "session_notes" ("organizationId", "createdAt")`);
    await queryRunner.query(`CREATE INDEX "IDX_session_notes_running" ON "session_notes" ("hostId") WHERE "sessionEndedAt" IS NULL`);
    await queryRunner.query(`CREATE INDEX "IDX_session_notes_sender_running" ON "session_notes" ("senderKey" varchar_pattern_ops) WHERE "senderKind" = 'session' AND "senderEndedAt" IS NULL`);
    await queryRunner.query(`CREATE INDEX "IDX_session_notes_emptied" ON "session_notes" ("createdAt") WHERE "text" = ''`);
    await queryRunner.query(`CREATE INDEX "IDX_session_notes_host" ON "session_notes" ("hostId", "organizationId")`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "IDX_session_notes_host"`);
    await queryRunner.query(`DROP INDEX "IDX_session_notes_emptied"`);
    await queryRunner.query(`DROP INDEX "IDX_session_notes_sender_running"`);
    await queryRunner.query(`DROP INDEX "IDX_session_notes_running"`);
    await queryRunner.query(`DROP INDEX "IDX_session_notes_history"`);
    await queryRunner.query(`
      ALTER TABLE "session_notes"
        DROP CONSTRAINT "CHK_session_notes_read_by",
        DROP COLUMN "textKo",
        DROP COLUMN "readBy",
        DROP COLUMN "senderUnreported",
        DROP COLUMN "senderEndedAt",
        DROP COLUMN "senderSessionName",
        DROP COLUMN "sessionEndedAt",
        DROP COLUMN "sessionName"
    `);
  }
}
