import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Session notes (`docs/SESSION-NOTES.md`): short text left for a session, read by the
 * program there with `pdmux-agent note list`, never typed into its terminal.
 *
 * - `session_notes`: one row per note. A host's notes go with the host (`ON DELETE
 *   CASCADE`); a note also ends when it expires or its session ends. The dedupe index keeps
 *   pdmux's overlap note to one per pair of claim revisions; text notes leave it null.
 * - `session_note_mutes`: a session a person turned notes off for.
 *
 * Additive, so it can be applied while the server is up.
 */
export class AddSessionNotes1792860000000 implements MigrationInterface {
  name = "AddSessionNotes1792860000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "session_notes" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "organizationId" varchar(128) NOT NULL,
        "hostId" uuid NOT NULL,
        "backend" varchar(8) NOT NULL,
        "sessionKey" varchar(64) NOT NULL,
        "senderKind" varchar(16) NOT NULL,
        "senderKey" varchar(160),
        "senderName" varchar(255) NOT NULL,
        "kind" varchar(16) NOT NULL,
        "text" text NOT NULL,
        "dedupeKey" varchar(200),
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "readAt" timestamptz,
        "expiresAt" timestamptz NOT NULL,
        CONSTRAINT "PK_session_notes" PRIMARY KEY ("id"),
        CONSTRAINT "FK_session_notes_host" FOREIGN KEY ("hostId") REFERENCES "hosts"("id") ON DELETE CASCADE,
        CONSTRAINT "CHK_session_notes_sender" CHECK ("senderKind" IN ('session', 'run', 'person', 'pdmux')),
        CONSTRAINT "CHK_session_notes_kind" CHECK ("kind" IN ('text', 'overlap'))
      )
    `);
    await queryRunner.query(`CREATE INDEX "IDX_session_notes_target" ON "session_notes" ("hostId", "backend", "sessionKey", "createdAt")`);
    await queryRunner.query(`CREATE INDEX "IDX_session_notes_sender" ON "session_notes" ("senderKey", "hostId", "backend", "sessionKey", "createdAt")`);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_session_notes_dedupe" ON "session_notes" ("hostId", "backend", "sessionKey", "dedupeKey")`);
    await queryRunner.query(`CREATE INDEX "IDX_session_notes_expires" ON "session_notes" ("expiresAt")`);
    await queryRunner.query(`
      CREATE TABLE "session_note_mutes" (
        "hostId" uuid NOT NULL,
        "backend" varchar(8) NOT NULL,
        "sessionKey" varchar(64) NOT NULL,
        "organizationId" varchar(128) NOT NULL,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_session_note_mutes" PRIMARY KEY ("hostId", "backend", "sessionKey"),
        CONSTRAINT "FK_session_note_mutes_host" FOREIGN KEY ("hostId") REFERENCES "hosts"("id") ON DELETE CASCADE
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "session_note_mutes"`);
    await queryRunner.query(`DROP TABLE "session_notes"`);
  }
}
