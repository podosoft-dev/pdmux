import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * What the typing that stopped a lease was.
 *
 * - `automation_slots.intervenedBy`: the source the agent reported beside the time (keys
 *   typed through a pdmux viewer, or a prompt submitted in the CLI), with the prompt's tag
 *   and origin where it gave them; never the prompt's text. Null (every existing row, every
 *   slot that is not a lease, and a lease no person stopped) means not known, as before.
 *
 * Additive, so it can be applied while the server is up.
 */
export class AddLeaseIntervenedBy1792795000000 implements MigrationInterface {
  name = "AddLeaseIntervenedBy1792795000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "automation_slots" ADD COLUMN "intervenedBy" jsonb`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "automation_slots" DROP COLUMN "intervenedBy"`);
  }
}
