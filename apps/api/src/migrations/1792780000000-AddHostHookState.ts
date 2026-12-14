import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Whether each AI CLI on a host has the hooks pdmux relies on, as the agent last
 * reported it (state, event counts, CLI version).
 *
 * Nullable, no default: NULL is "the agent has not said", which the dashboard shows as
 * unknown. It is not the same answer as a program whose hooks are absent. Kept apart
 * from `lastHeartbeat` because a heartbeat carries it only when it changed, and the next
 * one would otherwise erase it.
 *
 * Additive, so it can be applied while the server is up and before the code that reads it.
 */
export class AddHostHookState1792780000000 implements MigrationInterface {
  name = "AddHostHookState1792780000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "hosts" ADD COLUMN "hookState" jsonb`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "hosts" DROP COLUMN "hookState"`);
  }
}
