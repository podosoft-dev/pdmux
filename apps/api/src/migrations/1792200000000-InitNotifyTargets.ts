import type { MigrationInterface, QueryRunner } from "typeorm";

// Notification targets, the rules that route events to them, the delivery log
// (also the outbox the job queue works from), and one-time action links.
// JSON settings are text on both databases: the service parses them itself.
export class InitNotifyTargets1792200000000 implements MigrationInterface {
  name = "InitNotifyTargets1792200000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    const sqlite = queryRunner.connection.options.type === "better-sqlite3";
    const id = sqlite ? "text" : "uuid";
    const time = sqlite ? "datetime" : "TIMESTAMP WITH TIME ZONE";
    const now = sqlite ? "CURRENT_TIMESTAMP" : "now()";
    await queryRunner.query(`
      CREATE TABLE "notify_targets" (
        "id" ${id} NOT NULL,
        "name" character varying(80) NOT NULL,
        "channel" character varying(32) NOT NULL,
        "enabled" boolean NOT NULL DEFAULT ${sqlite ? "1" : "true"},
        "settings" text NOT NULL,
        "secrets" text NOT NULL,
        "createdAt" ${time} NOT NULL DEFAULT ${now},
        "updatedAt" ${time} NOT NULL DEFAULT ${now},
        CONSTRAINT "PK_notify_targets_id" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_notify_targets_name" UNIQUE ("name")
      )
    `);
    await queryRunner.query(`
      CREATE TABLE "notify_rules" (
        "id" ${id} NOT NULL,
        "event" character varying(128) NOT NULL,
        "targetId" ${id} NOT NULL,
        "minSeverity" character varying(16) NOT NULL,
        "throttleSeconds" integer NOT NULL DEFAULT 0,
        "enabled" boolean NOT NULL DEFAULT ${sqlite ? "1" : "true"},
        "createdAt" ${time} NOT NULL DEFAULT ${now},
        "updatedAt" ${time} NOT NULL DEFAULT ${now},
        CONSTRAINT "PK_notify_rules_id" PRIMARY KEY ("id"),
        CONSTRAINT "FK_notify_rules_target" FOREIGN KEY ("targetId") REFERENCES "notify_targets" ("id") ON DELETE CASCADE
      )
    `);
    await queryRunner.query(`CREATE INDEX "IDX_notify_rules_targetId" ON "notify_rules" ("targetId")`);
    // targetId has no foreign key: the log outlives a removed target and keeps its name.
    await queryRunner.query(`
      CREATE TABLE "notify_deliveries" (
        "id" ${id} NOT NULL,
        "event" character varying(128) NOT NULL,
        "severity" character varying(16) NOT NULL,
        "targetId" ${id},
        "targetName" character varying(80) NOT NULL,
        "channel" character varying(32) NOT NULL,
        "status" character varying(16) NOT NULL,
        "attempts" integer NOT NULL DEFAULT 0,
        "title" character varying(250) NOT NULL,
        "payload" text,
        "dedupeKey" character varying(200),
        "lastError" character varying(200),
        "createdAt" ${time} NOT NULL DEFAULT ${now},
        "updatedAt" ${time} NOT NULL DEFAULT ${now},
        "sentAt" ${time},
        CONSTRAINT "PK_notify_deliveries_id" PRIMARY KEY ("id")
      )
    `);
    await queryRunner.query(`CREATE INDEX "IDX_notify_deliveries_createdAt" ON "notify_deliveries" ("createdAt")`);
    await queryRunner.query(`CREATE INDEX "IDX_notify_deliveries_status" ON "notify_deliveries" ("status", "createdAt")`);
    await queryRunner.query(
      `CREATE INDEX "IDX_notify_deliveries_dedupe" ON "notify_deliveries" ("targetId", "dedupeKey", "createdAt")`,
    );
    await queryRunner.query(`
      CREATE TABLE "notify_actions" (
        "id" ${id} NOT NULL,
        "tokenHash" character(64) NOT NULL,
        "groupId" ${id} NOT NULL,
        "handler" character varying(64) NOT NULL,
        "label" character varying(80) NOT NULL,
        "title" character varying(250) NOT NULL,
        "style" character varying(16),
        "payload" text,
        "expiresAt" ${time} NOT NULL,
        "usedAt" ${time},
        "usedBy" character varying,
        "result" character varying(200),
        "createdAt" ${time} NOT NULL DEFAULT ${now},
        CONSTRAINT "PK_notify_actions_id" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_notify_actions_tokenHash" UNIQUE ("tokenHash")
      )
    `);
    await queryRunner.query(`CREATE INDEX "IDX_notify_actions_groupId" ON "notify_actions" ("groupId")`);
    await queryRunner.query(`CREATE INDEX "IDX_notify_actions_expiresAt" ON "notify_actions" ("expiresAt")`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "notify_actions"`);
    await queryRunner.query(`DROP TABLE "notify_deliveries"`);
    await queryRunner.query(`DROP TABLE "notify_rules"`);
    await queryRunner.query(`DROP TABLE "notify_targets"`);
  }
}
