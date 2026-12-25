import type { AuthSession } from "../auth/auth.service";
import type { ConversationService } from "../conversations/conversations.service";
import type { ChatReach } from "../pdmux/fleet-events";

/**
 * Who hears that a shared host's chats changed: whoever `reachable` gives one of them to, which takes `operate`.
 * `shares` are the hosts the person has a share of, whole or one session.
 */
export function chatReach(
  conversations: Pick<ConversationService, "reachable">, shares: (session: AuthSession) => Promise<{ hostId: string }[]>,
): ChatReach {
  const hosts = async (session: AuthSession): Promise<string[]> => [...new Set((await shares(session)).map((share) => share.hostId))];
  return {
    hosts: (session) => hosts(session as AuthSession),
    reads: async (session, scopeId, hostId) => (await conversations.reachable(session as AuthSession, [hostId], { hostId })).chats
      .some((chat) => chat.row.organizationId === scopeId),
  };
}
