import type { MigrationInterface, QueryRunner } from "typeorm";

// Telegram buttons that decide in the chat: a short id per action for a button's
// callback data, the state of the one process that reads each bot's updates (a
// lease and the next update offset), the Telegram accounts people linked to
// their app account, and the one-time codes that link them.
export class NotifyTelegramButtons1792300000000 implements MigrationInterface {
  name = "NotifyTelegramButtons1792300000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    const sqlite = queryRunner.connection.options.type === "better-sqlite3";
    const time = sqlite ? "datetime" : "TIMESTAMP WITH TIME ZONE";
    const now = sqlite ? "CURRENT_TIMESTAMP" : "now()";
    await queryRunner.query(`ALTER TABLE "notify_actions" ADD COLUMN "callbackId" character varying(24)`);
    await queryRunner.query(`CREATE UNIQUE INDEX "UQ_notify_actions_callbackId" ON "notify_actions" ("callbackId")`);
    await queryRunner.query(`
      CREATE TABLE "notify_telegram_bots" (
        "botId" character varying(32) NOT NULL,
        "username" character varying(64),
        "updateOffset" bigint NOT NULL DEFAULT 0,
        "leaseOwner" character varying(64),
        "leaseUntil" ${time},
        "backoffUntil" ${time},
        "failures" integer NOT NULL DEFAULT 0,
        "lastPolledAt" ${time},
        "lastError" character varying(200),
        "updatedAt" ${time} NOT NULL DEFAULT ${now},
        CONSTRAINT "PK_notify_telegram_bots_botId" PRIMARY KEY ("botId")
      )
    `);
    await queryRunner.query(`
      CREATE TABLE "notify_telegram_links" (
        "userId" character varying(255) NOT NULL,
        "telegramUserId" character varying(32) NOT NULL,
        "telegramName" character varying(64),
        "createdAt" ${time} NOT NULL DEFAULT ${now},
        CONSTRAINT "PK_notify_telegram_links_userId" PRIMARY KEY ("userId"),
        CONSTRAINT "UQ_notify_telegram_links_telegramUserId" UNIQUE ("telegramUserId")
      )
    `);
    await queryRunner.query(`
      CREATE TABLE "notify_telegram_codes" (
        "codeHash" character(64) NOT NULL,
        "userId" character varying(255) NOT NULL,
        "expiresAt" ${time} NOT NULL,
        "createdAt" ${time} NOT NULL DEFAULT ${now},
        CONSTRAINT "PK_notify_telegram_codes_codeHash" PRIMARY KEY ("codeHash")
      )
    `);
    await queryRunner.query(`CREATE INDEX "IDX_notify_telegram_codes_userId" ON "notify_telegram_codes" ("userId")`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "notify_telegram_codes"`);
    await queryRunner.query(`DROP TABLE "notify_telegram_links"`);
    await queryRunner.query(`DROP TABLE "notify_telegram_bots"`);
    await queryRunner.query(`DROP INDEX "UQ_notify_actions_callbackId"`);
    await queryRunner.query(`ALTER TABLE "notify_actions" DROP COLUMN "callbackId"`);
  }
}
