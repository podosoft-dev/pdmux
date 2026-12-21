import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * The API key that made or last replaced the address of a workflow's webhook (`workflows.webhookKeyId`): the runs that address
 * starts are that key's, as the ones it starts itself are (`workflow_runs.startedViaKeyId`). Null when a person did, and for every
 * address there is: nobody wrote down who made it. One nullable column, so it can be applied while the server is up and before the
 * code that uses it.
 */
export class AddWebhookKey1797401700000 implements MigrationInterface {
  name = "AddWebhookKey1797401700000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflows" ADD COLUMN "webhookKeyId" varchar(64)`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflows" DROP COLUMN "webhookKeyId"`);
  }
}
