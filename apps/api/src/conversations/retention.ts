import { LessThanOrEqual, type DataSource } from "typeorm";
import { expireOutgoing, expireOutgoingOf } from "./outgoing";
import { sweepChatSeen } from "../chat/chat-retention";
import { Conversation, ConversationMessage, ConversationRetention } from "./conversation.entity";

export const CONVERSATION_SWEEP = "pdmux.conversations.sweep";

/** Messages in one page of a chat, and the most a reader may ask for. */
export const MESSAGES_PAGE = 100;

/** The longest an organization can have its AI chats kept. */
export const MAX_CONVERSATION_DAYS = 365;

/** Told of each host of an organization whose chats a cleanup removed something of. */
export type ChatsRemoved = (organizationId: string, hostId: string) => void;

export function cutoff(now: number, days = 30): Date {
  return new Date(now - 86_400_000 * days);
}

export async function expireConversations(db: DataSource, organizationId: string, since: Date, removed?: ChatsRemoved): Promise<void> {
  // Read first: once the rows are gone nothing says whose host they were.
  const hosts = removed ? await db.getRepository(Conversation).createQueryBuilder("c")
    .select("c.hostId", "hostId").distinct(true)
    .where('c.organizationId = :organizationId AND (c.disconnectedAt <= :since OR EXISTS (SELECT 1 FROM "conversation_messages" m WHERE m."conversationId" = c."id" AND m."createdAt" <= :since))', { organizationId, since })
    .getRawMany<{ hostId: string }>() : [];
  await db.getRepository(ConversationMessage).createQueryBuilder().delete()
    .where('"createdAt" <= :since AND "conversationId" IN (SELECT "id" FROM "conversations" WHERE "organizationId" = :organizationId)', { organizationId, since })
    .execute();
  await expireOutgoingOf(db, organizationId, since);
  await db.getRepository(Conversation).delete({ organizationId, disconnectedAt: LessThanOrEqual(since) });
  for (const { hostId } of hosts) removed?.(organizationId, hostId);
}

export async function sweepConversations(db: DataSource, now: number, removed?: ChatsRemoved): Promise<void> {
  const scopes = await db.getRepository(Conversation).createQueryBuilder("c")
    .select("c.organizationId", "scope").distinct(true).getRawMany<{ scope: string }>();
  for (const { scope } of scopes) {
    const setting = await db.getRepository(ConversationRetention).findOneBy({ organizationId: scope });
    await expireConversations(db, scope, cutoff(now, setting?.days), removed);
  }
  await expireOutgoing(db, now);
  await sweepChatSeen(db, now);
}

/** The sweep as the worker process runs it; `events` is absent where no screen can be told from there. */
export function sweepJob(
  db: DataSource, events: { publishConversationsChanged(scopeId: string, hostId: string): void } | null, now: () => number = Date.now,
): () => Promise<void> {
  return () => sweepConversations(db, now(), (scopeId, hostId) => events?.publishConversationsChanged(scopeId, hostId));
}
