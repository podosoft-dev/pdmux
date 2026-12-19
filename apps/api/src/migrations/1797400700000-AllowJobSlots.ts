import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * A job a workflow step started (`agent.run`) has a place on its host, as a row of `automation_slots`.
 *
 * - `kind` may be `job` beside `dispatch`, `lease` and `flow`. `holderId` stays a `uuid`: it is the step's id, and
 *   `kind` tells the row from any other that step holds.
 *
 * ⚠ GOING DOWN FORGETS THE JOBS. The older check refuses their rows, so they are deleted first; an older server does
 * not know them, and a job that still runs on its host ends at its own time limit there.
 *
 * Every row there is already keeps to the wider check, so it can be applied while the server is up.
 */
export class AllowJobSlots1797400700000 implements MigrationInterface {
  name = "AllowJobSlots1797400700000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "automation_slots" DROP CONSTRAINT "CHK_automation_slots_kind"`);
    await queryRunner.query(`ALTER TABLE "automation_slots" ADD CONSTRAINT "CHK_automation_slots_kind" CHECK ("kind" IN ('dispatch', 'lease', 'flow', 'job'))`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DELETE FROM "automation_slots" WHERE "kind" = 'job'`);
    await queryRunner.query(`ALTER TABLE "automation_slots" DROP CONSTRAINT "CHK_automation_slots_kind"`);
    await queryRunner.query(`ALTER TABLE "automation_slots" ADD CONSTRAINT "CHK_automation_slots_kind" CHECK ("kind" IN ('dispatch', 'lease', 'flow'))`);
  }
}
