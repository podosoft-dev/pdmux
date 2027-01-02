import { ApiError } from "@podosoft/podokit-api-client";
import type { Message, Summary } from "#lib/conversations/model.js";
import { note as noteOf, pager, revised, session as endOf } from "#lib/notes/testing.js";
import type { SessionNote } from "#lib/notes/types.js";
import { ChatThread, type ChatThreadApi } from "./chat-thread.svelte";
import type { ChatLine, ChatTarget, SessionRow } from "./types";

/** One session on a server that answers as `chat.service.ts`, `conversations.service.ts` and the notes' route do, for the tests. */

export const TARGET: ChatTarget = { hostId: "h1", backend: "tmux", sessionKey: "$1", name: "issues", host: "build-01" };
const now = (): string => new Date(Date.now()).toISOString();
const NOTE_PAGE = 50;
const HISTORY_PAGE = 100;

type Kind = "notes" | "conversations" | "seen";

export function fakeFeed() {
  const listeners: Record<Kind, Set<() => void>> = { notes: new Set(), conversations: new Set(), seen: new Set() };
  const on = (kind: Kind) => (listener: () => void) => {
    listeners[kind].add(listener);
    return () => {
      listeners[kind].delete(listener);
    };
  };
  const fire = (...kinds: Kind[]): void => {
    for (const kind of kinds) for (const listener of [...listeners[kind]]) listener();
  };
  return { feed: { onNotesChanged: on("notes"), onConversationsChanged: on("conversations"), onChatSeen: on("seen") }, fire };
}

/**
 * `took` is how long an answer is on its way back: what it says is what was there when it was asked for. ⚠ A SESSION'S ID
 * ALONE NAMES THE ONE THAT RUNS: once this one ended (`end`) it is named by that time, or by a chat where it has no note.
 */
export function fakeSession(took = 0) {
  const { feed, fire } = fakeFeed();
  /** Newest first. */
  const chats: { summary: Summary; messages: Message[] }[] = [];
  const notes: SessionNote[] = [];
  const asked: string[] = [];
  let endedAt: string | null = null;
  /** What cannot be read: `notes`, `session`, or a chat by its id. */
  const down = new Set<string>();
  const answer = async <T>(what: string, value: () => T): Promise<T> => {
    asked.push(what);
    const failed = down.has(what);
    const given = failed ? null : structuredClone(value());
    if (took > 0) await new Promise((resolve) => setTimeout(resolve, took));
    if (failed) throw new Error("no answer");
    return given as T;
  };
  const connect = (): string => {
    const before = chats[0];
    if (before) before.summary.connected = false;
    const id = `c${chats.length + 1}`;
    chats.unshift({
      summary: {
        id, hostId: "h1", hostLabel: "build-01", backend: "tmux", sessionKey: "$1", name: "issues", provider: "claude",
        connected: true, state: "idle", createdAt: now(), updatedAt: now(),
      },
      messages: [],
    });
    fire("conversations");
    return id;
  };
  const summaryOf = ({ summary, messages }: (typeof chats)[number]): Summary => {
    const last = messages.at(-1);
    return { ...summary, state: summary.connected ? summary.state : "ended", ...(last ? { lastRole: last.role, lastMessageId: last.id } : {}) };
  };
  /** The session's row, or null while nothing was said in it. Nobody counts here what was seen. */
  const row = (): SessionRow | null => {
    if (notes.length === 0 && chats.length === 0) return null;
    const lines: ChatLine[] = [
      ...notes.map((one): ChatLine => ({ kind: "note", id: one.id, at: one.createdAt, text: one.text, direction: one.direction, from: one.from, to: one.to })),
      ...chats.flatMap((chat) => chat.messages).map((one): ChatLine => ({ kind: one.role === "user" ? "prompt" : "answer", id: one.id, at: one.createdAt, text: one.text })),
    ];
    const known = notes.length > 0 ? endedAt : null;
    return {
      hostId: "h1", backend: "tmux", sessionKey: "$1", hostLabel: "build-01", name: "issues", ended: endedAt !== null, endedAt: known,
      chat: endedAt && !known ? chats[0]!.summary.id : null, notes: 0, answers: 0, waiting: null,
      last: lines.sort((a, b) => a.at.localeCompare(b.at)).at(-1) ?? null, conversations: chats.map(summaryOf),
    };
  };
  connect();
  const api: ChatThreadApi = {
    notes: (ref, cursor, limit, since) => answer("notes", () => {
      const end = ref.endedAt ?? (endedAt && ref.at && notes.length > 0 && endedAt >= ref.at ? endedAt : null);
      const { page, next } = pager(() => (end === endedAt ? notes : []), NOTE_PAGE)(cursor, limit);
      return { ...revised(notes, page, next, since), next, retentionDays: 30, asOf: now(), endedAt: end };
    }),
    session: (ref) => answer("session", () => {
      const found = row();
      if ("chat" in ref) {
        if (!chats.some((chat) => chat.summary.id === ref.chat)) throw new ApiError("CHAT_SESSION_NOT_FOUND", "Session not found", 404);
        return { session: found };
      }
      return { session: found && found.ended === (ref.endedAt !== undefined) && found.endedAt === (ref.endedAt ?? null) ? found : null };
    }),
    history: (id, before, limit = HISTORY_PAGE) => answer(id, () => {
      if (limit > HISTORY_PAGE) throw new ApiError("VALIDATION_ERROR", "Request validation failed: limit", 400);
      const chat = chats.find((one) => one.summary.id === id);
      const end = before ? chat?.messages.findIndex((one) => one.id === before) : chat?.messages.length;
      if (!chat || end === undefined || end < 0) throw new ApiError("CONVERSATION_NOT_FOUND", "Conversation not found", 404);
      const start = Math.max(0, end - limit);
      return { conversation: summaryOf(chat), messages: chat.messages.slice(start, end), next: start > 0 ? chat.messages[start]!.id : null };
    }),
  };
  const thread = new ChatThread(TARGET, api);
  return {
    chats, notes, asked, down, thread, feed, fire, connect, api,
    /** The session ends, as its host reports it. */
    end(): string {
      endedAt = now();
      for (const chat of chats) chat.summary.connected = false;
      fire("notes", "conversations");
      return endedAt;
    },
    /** The newest chat's AI answers. A chat takes no answer once it is not the connected one. */
    say(id: string): string {
      const at = now();
      chats[0]!.messages.push({ id, role: "assistant", text: id, createdAt: at });
      chats[0]!.summary.updatedAt = at;
      fire("conversations");
      return at;
    },
    leave(id: string): string {
      const at = now();
      notes.push(noteOf(id, endOf("deploy"), endOf("issues", { sessionKey: "$1" }), { createdAt: at }) as SessionNote);
      fire("notes");
      return at;
    },
    /** What the server has and the thread does not show, among what `drawn` says was on screen. */
    passed(): string[] {
      const { notesAt = "", answersAt = "" } = thread.drawn;
      const shown = new Set(thread.items.map((item) => item.key));
      return [
        ...notes.filter((one) => one.createdAt <= notesAt).map((one) => `n/${one.id}`),
        ...chats.flatMap((chat) => chat.messages.filter((one) => one.createdAt <= answersAt).map((one) => `m/${chat.summary.id}/${one.id}`)),
      ].filter((key) => !shown.has(key));
    },
    keys: (): string[] => thread.items.map((item) => item.key),
  };
}
