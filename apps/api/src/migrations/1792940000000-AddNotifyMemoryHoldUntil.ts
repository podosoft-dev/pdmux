import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * When each notify key stops holding (`workflow_notify_memory.holdUntil`): the last send plus the interval that send asked for.
 * A full list may push out only a key past it, so a short-interval step cannot evict a key still inside its longer interval.
 *
 * A new migration, not an edit of the one that made the table: some databases already ran that one. Existing rows are backfilled
 * with their last send (held until then, so free to make room, as before). The column has a default so the code that does not
 * know it yet can still insert while this runs ahead of it.
 */
export class AddNotifyMemoryHoldUntil1792940000000 implements MigrationInterface {
  name = "AddNotifyMemoryHoldUntil1792940000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflow_notify_memory" ADD COLUMN "holdUntil" timestamptz NOT NULL DEFAULT now()`);
    await queryRunner.query(`UPDATE "workflow_notify_memory" SET "holdUntil" = "lastSentAt"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflow_notify_memory" DROP COLUMN "holdUntil"`);
  }
}
