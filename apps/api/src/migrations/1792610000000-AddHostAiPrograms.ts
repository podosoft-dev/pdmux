import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * The AI CLIs a host's agent found installed, as its last look reported them.
 *
 * Nullable, no default: NULL is "the agent has not said" — an agent older than the
 * field, or one whose first look has not arrived — which is not the same answer as an
 * empty list. Kept apart from `lastHeartbeat` because a heartbeat carries the look only
 * when it is news, and the next one would otherwise erase it.
 *
 * Additive, so it can be applied while the server is up.
 */
export class AddHostAiPrograms1792610000000 implements MigrationInterface {
  name = "AddHostAiPrograms1792610000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "hosts" ADD COLUMN "aiPrograms" jsonb`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "hosts" DROP COLUMN "aiPrograms"`);
  }
}
