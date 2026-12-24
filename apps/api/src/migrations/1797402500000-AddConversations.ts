import type { MigrationInterface, QueryRunner } from "typeorm";

export class AddConversations1797402500000 implements MigrationInterface {
  name = "AddConversations1797402500000";

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`CREATE TABLE "conversations" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(), "organizationId" varchar(128) NOT NULL,
      "hostId" uuid NOT NULL REFERENCES "hosts" ("id") ON DELETE CASCADE,
      "backend" varchar(8) NOT NULL, "sessionKey" varchar(64) NOT NULL, "sessionCreatedAt" bigint NOT NULL,
      "name" varchar(128) NOT NULL, "provider" varchar(16) NOT NULL, "cliId" varchar(128),
      "createdAt" timestamptz NOT NULL, "updatedAt" timestamptz NOT NULL, "disconnectedAt" timestamptz)`);
    await runner.query(`CREATE INDEX "IDX_conversations_scope" ON "conversations" ("organizationId","updatedAt")`);
    await runner.query(`CREATE UNIQUE INDEX "IDX_conversations_connected" ON "conversations" ("hostId","backend","sessionKey") WHERE "disconnectedAt" IS NULL`);
    await runner.query(`CREATE TABLE "conversation_messages" (
      "sequence" serial PRIMARY KEY, "id" uuid NOT NULL UNIQUE,
      "conversationId" uuid NOT NULL REFERENCES "conversations" ("id") ON DELETE CASCADE,
      "eventId" varchar(128) NOT NULL, "role" varchar(16) NOT NULL, "text" text NOT NULL, "createdAt" timestamptz NOT NULL)`);
    await runner.query(`CREATE UNIQUE INDEX "IDX_conversation_messages_event" ON "conversation_messages" ("conversationId","eventId")`);
    await runner.query(`CREATE INDEX "IDX_conversation_messages_page" ON "conversation_messages" ("conversationId","sequence")`);
    await runner.query(`CREATE INDEX "IDX_conversation_messages_time" ON "conversation_messages" ("createdAt")`);
    await runner.query(`CREATE TABLE "conversation_retention" ("organizationId" varchar(128) PRIMARY KEY, "days" integer NOT NULL)`);
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP TABLE "conversation_retention"');
    await runner.query('DROP TABLE "conversation_messages"');
    await runner.query('DROP TABLE "conversations"');
  }
}
