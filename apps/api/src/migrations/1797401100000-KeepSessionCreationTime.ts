import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * When the session was created that something belongs to, in epoch seconds by its host's clock (`automation/same-session.ts`),
 * so `bigint`: tmux gives the number of a session that ended to a new one.
 *
 * - `session_automation_choices.sessionCreatedAt`: whose switches these are.
 * - `automation_slots.sessionCreatedAt`: which session a lease holds.
 *
 * Null on every row there is, and on those an older server goes on making: the next report of the host that says the time gives
 * it to them. Additive, so it can be applied while the server is up, on both databases.
 */
export class KeepSessionCreationTime1797401100000 implements MigrationInterface {
  name = "KeepSessionCreationTime1797401100000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "session_automation_choices" ADD COLUMN "sessionCreatedAt" bigint`);
    await queryRunner.query(`ALTER TABLE "automation_slots" ADD COLUMN "sessionCreatedAt" bigint`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "automation_slots" DROP COLUMN "sessionCreatedAt"`);
    await queryRunner.query(`ALTER TABLE "session_automation_choices" DROP COLUMN "sessionCreatedAt"`);
  }
}
