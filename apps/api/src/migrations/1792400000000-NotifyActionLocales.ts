import type { MigrationInterface, QueryRunner } from "typeorm";

// An action's title and label in the languages the request sent text for
// (`localized` and an action's `labels`), so its web page and the line Telegram
// adds once it is answered use the reader's language.
export class NotifyActionLocales1792400000000 implements MigrationInterface {
  name = "NotifyActionLocales1792400000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "notify_actions" ADD COLUMN "localized" text`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "notify_actions" DROP COLUMN "localized"`);
  }
}
