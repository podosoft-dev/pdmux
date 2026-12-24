import { LessThanOrEqual, type DataSource } from "typeorm";
import { Conversation, ConversationMessage, ConversationRetention } from "./conversation.entity";

export const CONVERSATION_SWEEP = "pdmux.conversations.sweep";

export function cutoff(now: number, days = 30): Date {
  return new Date(now - 86_400_000 * days);
}

export async function expireConversations(db: DataSource, organizationId: string, since: Date): Promise<void> {
  await db.getRepository(ConversationMessage).createQueryBuilder().delete()
    .where('"createdAt" <= :since AND "conversationId" IN (SELECT "id" FROM "conversations" WHERE "organizationId" = :organizationId)', { organizationId, since })
    .execute();
  await db.getRepository(Conversation).delete({ organizationId, disconnectedAt: LessThanOrEqual(since) });
}

export async function sweepConversations(db: DataSource, now: number): Promise<void> {
  const scopes = await db.getRepository(Conversation).createQueryBuilder("c")
    .select("c.organizationId", "scope").distinct(true).getRawMany<{ scope: string }>();
  for (const { scope } of scopes) {
    const setting = await db.getRepository(ConversationRetention).findOneBy({ organizationId: scope });
    await expireConversations(db, scope, cutoff(now, setting?.days));
  }
}
