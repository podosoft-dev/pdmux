import type { MigrationInterface, QueryRunner } from "typeorm";

/** Host epoch seconds. Existing rows learn their tmux session's time from the next report. */
export class KeepNoteSessionTimes1797402100000 implements MigrationInterface {
  name = "KeepNoteSessionTimes1797402100000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "session_notes" ADD COLUMN "sessionCreatedAt" bigint`);
    await queryRunner.query(`ALTER TABLE "session_notes" ADD COLUMN "senderSessionCreatedAt" bigint`);
    await queryRunner.query(`ALTER TABLE "session_note_mutes" ADD COLUMN "sessionCreatedAt" bigint`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "session_note_mutes" DROP COLUMN "sessionCreatedAt"`);
    await queryRunner.query(`ALTER TABLE "session_notes" DROP COLUMN "senderSessionCreatedAt"`);
    await queryRunner.query(`ALTER TABLE "session_notes" DROP COLUMN "sessionCreatedAt"`);
  }
}
