import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Dispatch actions `keys` (answer what an AI CLI asks) and `interrupt` (stop its turn).
 *
 * `interrupt` does not fit the action's old eight characters, and the check named the
 * three actions there were. Widening a varchar and swapping a check constraint takes no
 * table rewrite, so it can be applied while the server is up; the server it replaces
 * never writes the new actions. Down refuses nothing: it deletes the rows with the new
 * actions first, since the narrower column and the old check could not hold them.
 */
export class AddDispatchKeys1792690000000 implements MigrationInterface {
  name = "AddDispatchKeys1792690000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "session_dispatches" DROP CONSTRAINT "CHK_session_dispatches_action"`);
    await queryRunner.query(`ALTER TABLE "session_dispatches" ALTER COLUMN "action" TYPE varchar(16)`);
    await queryRunner.query(`ALTER TABLE "session_dispatches" ADD CONSTRAINT "CHK_session_dispatches_action" CHECK ("action" IN ('send', 'start', 'screen', 'keys', 'interrupt'))`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DELETE FROM "session_dispatches" WHERE "action" IN ('keys', 'interrupt')`);
    await queryRunner.query(`ALTER TABLE "session_dispatches" DROP CONSTRAINT "CHK_session_dispatches_action"`);
    await queryRunner.query(`ALTER TABLE "session_dispatches" ALTER COLUMN "action" TYPE varchar(8)`);
    await queryRunner.query(`ALTER TABLE "session_dispatches" ADD CONSTRAINT "CHK_session_dispatches_action" CHECK ("action" IN ('send', 'start', 'screen'))`);
  }
}
