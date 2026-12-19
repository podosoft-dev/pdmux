import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * A note that waits in an idle session calls a person once, and wakes the session where a person allowed that
 * (`docs/SESSION-NOTES.md` §9).
 *
 * - `session_notes.personToldAt`: when pdmux told a person about the note. Null on the notes there are, so one that
 *   still waits is told once after the upgrade.
 * - `session_automations.wakeOnNotes`: the switch. Off for every session there is: nothing wakes until a person says so.
 *
 * Additive and with no row written, so it can be applied while the server is up. One column a statement: SQLite takes
 * no more, and both databases read these.
 */
export class WakeOnSessionNotes1797400900000 implements MigrationInterface {
  name = "WakeOnSessionNotes1797400900000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "session_notes" ADD COLUMN "personToldAt" timestamptz`);
    await queryRunner.query(`ALTER TABLE "session_automations" ADD COLUMN "wakeOnNotes" boolean NOT NULL DEFAULT false`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "session_automations" DROP COLUMN "wakeOnNotes"`);
    await queryRunner.query(`ALTER TABLE "session_notes" DROP COLUMN "personToldAt"`);
  }
}
