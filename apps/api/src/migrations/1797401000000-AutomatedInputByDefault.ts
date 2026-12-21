import type { MigrationInterface, QueryRunner } from "typeorm";

import { carryChoices, forgetCarried } from "../automation/carried-choices";

/**
 * Automated input and the wake on a note are on where nobody decided (`docs/AUTOMATION.md` §1), so an off has to be
 * stored as well as an on.
 *
 * - `session_automation_choices`: what somebody chose for a session; a null switch follows the organization's default.
 *   `sessionCreatedAt` is when tmux made that session, null until the host's agent says it (epoch seconds, so `bigint`).
 *   Filled with what the program before this one had allowed, and with the offs the audit trail has
 *   (`automation/carried-choices.ts`). The server does that again at each start, for what the older one still changed.
 * - `session_notes.wakesByDefault`: false on every note there is, so the notes that waited before this wake nobody by
 *   the default. False is the database's own default too: a note the old program writes while it is being replaced gets
 *   it, and the new program writes true.
 * - `fleet_settings.changedAt`: when a setting last became another value. Null on every row there is: nobody knows.
 *
 * ⚠ `session_automations` STAYS, WITH ITS ROWS. A server that goes back to the program before this one without `down`
 * finds what it had allowed, less what was switched off since (`session-switches.ts`).
 *
 * Additive, so it can be applied while the server is up. The desktop's SQLite makes the same schema from the entities,
 * and the server fills it at its start by the same statements.
 *
 * `down` takes both out. What was switched on since is then not allowed in the older program; it has to be allowed again.
 * Going back without `down` leaves this recorded as applied; what was switched off in between is read at the start after
 * the next upgrade (`docs/AUTOMATION.md` §1.1).
 */
export class AutomatedInputByDefault1797401000000 implements MigrationInterface {
  name = "AutomatedInputByDefault1797401000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "session_automation_choices" (
        "hostId" uuid NOT NULL,
        "backend" varchar(8) NOT NULL,
        "sessionKey" varchar(64) NOT NULL,
        "sessionCreatedAt" bigint,
        "organizationId" varchar(128) NOT NULL,
        "enabled" boolean,
        "enabledByKey" boolean,
        "wakeOnNotes" boolean,
        "wakeOnNotesByKey" boolean,
        "decidedById" varchar(128) NOT NULL,
        "decidedByName" varchar(255) NOT NULL,
        "decidedAt" timestamptz NOT NULL,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_session_automation_choices" PRIMARY KEY ("hostId", "backend", "sessionKey"),
        CONSTRAINT "FK_session_automation_choices_host" FOREIGN KEY ("hostId") REFERENCES "hosts"("id") ON DELETE CASCADE
      )
    `);
    await carryChoices(queryRunner, "postgres");
    await queryRunner.query(`ALTER TABLE "session_notes" ADD COLUMN "wakesByDefault" boolean NOT NULL DEFAULT false`);
    await queryRunner.query(`ALTER TABLE "fleet_settings" ADD COLUMN "changedAt" timestamptz`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "fleet_settings" DROP COLUMN "changedAt"`);
    await queryRunner.query(`ALTER TABLE "session_notes" DROP COLUMN "wakesByDefault"`);
    await queryRunner.query(`DROP TABLE "session_automation_choices"`);
    await forgetCarried(queryRunner);
  }
}
