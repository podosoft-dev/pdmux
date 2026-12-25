import { randomUUID } from "node:crypto";

import type { MuxSession } from "@pdmux/protocol";
import type { DataSource, Logger } from "typeorm";

import type { AuthSession } from "../../auth/auth.service";
import { HOST_A, native, ORG, tmux } from "../../claims/testing/claims-harness";
import { Conversation, ConversationMessage } from "../../conversations/conversation.entity";
import { ConversationService } from "../../conversations/conversations.service";
import { AccessService, accessDependencies } from "../../fleet/access";
import { notesHarness, type NotesHarness } from "../../notes/testing/notes-harness";
import { SessionNote } from "../../notes/session-note.entity";
import { ChatService } from "../chat.service";

/** A person, acting in an organization. */
export const person = (id = "pat", organizationId = ORG, extra: Record<string, unknown> = {}): AuthSession =>
  ({ user: { id, role: "user" }, session: { activeOrganizationId: organizationId, ...extra } }) as unknown as AuthSession;

/** A tmux session as its host reports it, made at `createdAt`, running a program that can be chatted with. */
export const agentSession = (tmuxId: string, createdAt: number, name = `s${tmuxId.slice(1)}`, ask?: { id: string; kind: string }): MuxSession =>
  ({ ...tmux(tmuxId, name), createdAt, activity: { state: "idle", profile: "claude", source: "hook", conversation: { id: "cli-1" }, ...(ask ? { ask } : {}) } }) as unknown as MuxSession;

/** The same of a native session. */
export const nativeAgent = (sessionId: string, createdAt: number, name = "agent"): MuxSession =>
  ({ ...native(sessionId, name), createdAt, activity: { state: "idle", profile: "claude", source: "hook", conversation: { id: "cli-1" } } }) as unknown as MuxSession;

/** The statements sent while `run` goes, with the number of their parameters. */
export async function statements(db: DataSource, run: () => Promise<unknown>): Promise<{ sql: string; parameters: number }[]> {
  const sent: { sql: string; parameters: number }[] = [];
  const quiet = (): void => undefined;
  const before = db.logger;
  db.logger = {
    logQuery: (sql, parameters) => { sent.push({ sql, parameters: parameters?.length ?? 0 }); },
    logQueryError: quiet, logQuerySlow: quiet, logSchemaBuild: quiet, logMigration: quiet, log: quiet,
  } satisfies Logger;
  try {
    await run();
  } finally {
    db.logger = before;
  }
  return sent;
}

type Backend = "native" | "tmux";

export interface NoteGiven {
  host?: string;
  org?: string;
  backend?: Backend;
  key?: string;
  name?: string;
  from?: { host: string; backend?: Backend; key: string; name?: string } | { person: string } | "pdmux";
  text?: string;
  textKo?: string;
  at?: number;
  endedAt?: number;
  senderEndedAt?: number;
  senderCreated?: number;
  createdSession?: number;
  readAt?: number;
}

export interface ChatGiven {
  host?: string;
  org?: string;
  backend?: Backend;
  key?: string;
  name?: string;
  created: number;
  disconnected?: boolean;
}

export interface Rig {
  h: NotesHarness;
  chats: ConversationService;
  service: ChatService;
  /** Every `chat.seen` by user, and every `conversations.changed` as `scope host`. */
  seen: string[];
  changed: string[];
  /** Whether a team share is on; `access.ownScope` asks it for the personal scope. */
  sharing: { on: boolean };
  note(given?: NoteGiven): Promise<string>;
  chat(given: ChatGiven): Promise<string>;
  message(conversationId: string, role: "user" | "assistant", text: string, at?: number): Promise<string>;
  close(): Promise<void>;
}

export async function chatRig(): Promise<Rig> {
  const h = await notesHarness(30);
  const seen: string[] = [];
  const changed: string[] = [];
  const sharing = { on: false };
  // Teams as PodoKit's memberships answer: everybody is in "t1", whose member rows the shares are bound to.
  const access = new AccessService({
    ...accessDependencies(h.db, () => ({ teams: async () => [{ teamId: "t1" }] }) as never, async () => sharing.on),
    teamMemberIds: async () => new Map([["t1", "m1"]]),
  });
  const chats = new ConversationService(
    h.db, access, { isConnected: () => true, conversationAbility: () => true }, () => h.clock.now,
    { publishConversationsChanged: (scope, host) => changed.push(`${scope} ${host}`) },
  );
  const service = new ChatService(h.db, chats, async () => h.retention.days, { publishChatSeen: (userId) => seen.push(userId) }, () => h.clock.now);
  return {
    h, chats, service, seen, changed, sharing,
    async note(given = {}) {
      const at = new Date(given.at ?? h.clock.now);
      const from = given.from ?? { person: "somebody" };
      const sender = from === "pdmux" ? { senderKind: "pdmux" as const, senderKey: null, senderName: "pdmux" }
        : "person" in from ? { senderKind: "person" as const, senderKey: `person:${from.person}`, senderName: from.person }
          : { senderKind: "session" as const, senderKey: `session:${from.host}/${from.backend ?? "tmux"}/${from.key}`, senderName: `${from.name ?? from.key} (host)`, senderSessionName: from.name ?? from.key };
      const id = randomUUID();
      await h.db.getRepository(SessionNote).insert({
        id, organizationId: given.org ?? ORG, hostId: given.host ?? HOST_A, backend: given.backend ?? "tmux", sessionKey: given.key ?? "$3", sessionName: given.name ?? null,
        kind: "text", text: given.text ?? "a note", textKo: given.textKo ?? null, createdAt: at, expiresAt: new Date(at.getTime() + 86_400_000),
        sessionEndedAt: given.endedAt === undefined ? null : new Date(given.endedAt), sessionCreatedAt: given.createdSession ?? null,
        senderEndedAt: given.senderEndedAt === undefined ? null : new Date(given.senderEndedAt), senderSessionCreatedAt: given.senderCreated ?? null,
        readAt: given.readAt === undefined ? null : new Date(given.readAt), ...sender,
      });
      return id;
    },
    async chat(given) {
      const id = randomUUID();
      const at = new Date(h.clock.now);
      await h.db.getRepository(Conversation).insert({
        id, organizationId: given.org ?? ORG, hostId: given.host ?? HOST_A, backend: given.backend ?? "tmux", sessionKey: given.key ?? "$3",
        sessionCreatedAt: given.created, name: given.name ?? "work", provider: "claude", cliId: null,
        createdAt: at, updatedAt: at, disconnectedAt: given.disconnected ? at : null,
      });
      return id;
    },
    async message(conversationId, role, text, at = h.clock.now) {
      const id = randomUUID();
      await h.db.getRepository(ConversationMessage).insert({ id, conversationId, eventId: id, role, text, createdAt: new Date(at) });
      return id;
    },
    close: () => h.close(),
  };
}
