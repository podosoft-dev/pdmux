import type { MigrationInterface, QueryRunner } from "typeorm";

export class ConversationRequests1797402600000 implements MigrationInterface {
  name = "ConversationRequests1797402600000";

  async up(runner: QueryRunner): Promise<void> {
    await runner.query('CREATE TABLE "conversation_requests" ("key" varchar(160) PRIMARY KEY, "until" bigint NOT NULL)');
    await runner.query('CREATE INDEX "conversation_requests_until" ON "conversation_requests" ("until")');
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP TABLE "conversation_requests"');
  }
}
