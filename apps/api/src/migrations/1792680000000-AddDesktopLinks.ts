import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * The desktop server link (`desktop_links`): which agent token lets a computer's own agent
 * connect to the host row its desktop shares, and the revocations of those tokens; and
 * `desktop_link_blocks`, the rows a fleet manager cut off from linking.
 *
 * A new table, so it can be applied while the server is up.
 */
export class AddDesktopLinks1792680000000 implements MigrationInterface {
  name = "AddDesktopLinks1792680000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE IF NOT EXISTS "desktop_links" (
      "tokenHash" varchar(64) PRIMARY KEY, "tokenId" uuid NOT NULL, "hostId" uuid NOT NULL,
      "scopeId" varchar(256) NOT NULL, "userId" varchar(128) NOT NULL, "deviceId" varchar(128) NOT NULL,
      "recordKey" varchar(256) NOT NULL,
      "revokedAt" timestamptz, "createdAt" timestamptz NOT NULL DEFAULT now()
    )`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_desktop_links_host" ON "desktop_links" ("hostId")`);
    await queryRunner.query(`CREATE TABLE IF NOT EXISTS "desktop_link_blocks" (
      "hostId" uuid PRIMARY KEY, "scopeId" varchar(256) NOT NULL, "userId" varchar(128) NOT NULL,
      "createdAt" timestamptz NOT NULL DEFAULT now()
    )`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "desktop_link_blocks"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "desktop_links"`);
  }
}
