import type { Message, Summary } from "#lib/conversations/model.js";
import { note as noteOf, session as endOf } from "#lib/notes/testing.js";
import type { SessionNote } from "#lib/notes/types.js";
import { ChatThread } from "./chat-thread.svelte";
import type { ChatTarget } from "./types";

/** One session on a server that answers as `chat.service.ts`, `conversations.service.ts` and the notes' route do, for the tests. */

export const TARGET: ChatTarget = { hostId: "h1", backend: "tmux", sessionKey: "$1", name: "issues", host: "build-01" };
const now = (): string => new Date(Date.now()).toISOString();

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

/** `took` is how long an answer is on its way back: what it says is what was there when it was asked for. */
export function fakeSession(took = 0) {
  const { feed, fire } = fakeFeed();
  /** Newest first. */
  const chats: { summary: Summary; messages: Message[] }[] = [];
  const notes: SessionNote[] = [];
  const asked: string[] = [];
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
  connect();
  const thread = new ChatThread(TARGET, {
    notes: () => answer("notes", () => ({ notes: [...notes].reverse(), next: null, retentionDays: 30, asOf: now(), endedAt: null })),
    session: () => answer("session", () => ({ session: { conversations: chats.map((chat) => chat.summary) } as never })),
    history: (id) => answer(id, () => {
      const chat = chats.find((one) => one.summary.id === id)!;
      return { conversation: chat.summary, messages: chat.messages, next: null };
    }),
  });
  return {
    chats, notes, asked, down, thread, feed, fire, connect,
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
