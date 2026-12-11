import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * What a named connection reaches: a plain HTTP API (`http`, every connection so far) or an
 * issue tracker the `issue.*` workflow nodes speak to (`github`, `jira`). A Jira connection
 * also says whether it is Cloud or Data Center, and may name the site a person opens when
 * its base URL is Atlassian's API gateway.
 *
 * Additive, with a default every existing row already means, so it can be applied while the
 * server is up.
 */
export class AddHttpConnectionKind1792670000000 implements MigrationInterface {
  name = "AddHttpConnectionKind1792670000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "http_connections" ADD COLUMN IF NOT EXISTS "kind" varchar(16) NOT NULL DEFAULT 'http'`);
    await queryRunner.query(`ALTER TABLE "http_connections" ADD COLUMN IF NOT EXISTS "deployment" varchar(16)`);
    await queryRunner.query(`ALTER TABLE "http_connections" ADD COLUMN IF NOT EXISTS "siteUrl" varchar(2048)`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "http_connections" DROP COLUMN IF EXISTS "siteUrl"`);
    await queryRunner.query(`ALTER TABLE "http_connections" DROP COLUMN IF EXISTS "deployment"`);
    await queryRunner.query(`ALTER TABLE "http_connections" DROP COLUMN IF EXISTS "kind"`);
  }
}
