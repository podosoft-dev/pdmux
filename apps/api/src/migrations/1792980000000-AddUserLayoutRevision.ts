import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * A layout's write counter (`user_layouts.revision`). A screen's save names the revision it was made on and the
 * server stores it only if the row is still there (one conditional update), so a late save of one screen no longer
 * drops a pane another screen just added. Every existing row starts at 0, which is what the next read hands out.
 */
export class AddUserLayoutRevision1792980000000 implements MigrationInterface {
  name = "AddUserLayoutRevision1792980000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "user_layouts" ADD COLUMN "revision" integer NOT NULL DEFAULT 0`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "user_layouts" DROP COLUMN "revision"`);
  }
}
