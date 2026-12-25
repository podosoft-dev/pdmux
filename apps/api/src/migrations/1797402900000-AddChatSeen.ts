import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * How far each person has seen each session's messages (`chat/chat-seen.entity.ts`). Two new tables: no other table is
 * read or changed, so it can be applied while the server is up.
 */
export class AddChatSeen1797402900000 implements MigrationInterface {
  name = "AddChatSeen1797402900000";

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      CREATE TABLE "chat_seen" (
        "userId" varchar(128) NOT NULL,
        "hostId" uuid NOT NULL,
        "backend" varchar(8) NOT NULL,
        "sessionKey" varchar(64) NOT NULL,
        "instance" bigint NOT NULL,
        "notesAt" timestamptz,
        "answersAt" timestamptz,
        CONSTRAINT "PK_chat_seen" PRIMARY KEY ("userId", "hostId", "backend", "sessionKey", "instance"),
        CONSTRAINT "FK_chat_seen_host" FOREIGN KEY ("hostId") REFERENCES "hosts"("id") ON DELETE CASCADE
      )
    `);
    await runner.query(`CREATE INDEX "IDX_chat_seen_host" ON "chat_seen" ("hostId")`);
    await runner.query(`
      CREATE TABLE "chat_seen_since" (
        "userId" varchar(128) NOT NULL,
        "organizationId" varchar(128) NOT NULL,
        "notesSince" timestamptz NOT NULL,
        "answersSince" timestamptz NOT NULL,
        CONSTRAINT "PK_chat_seen_since" PRIMARY KEY ("userId", "organizationId")
      )
    `);
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`DROP TABLE "chat_seen_since"`);
    await runner.query(`DROP TABLE "chat_seen"`);
  }
}
