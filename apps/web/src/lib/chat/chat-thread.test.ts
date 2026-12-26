import { ApiError } from "@podosoft/podokit-api-client";
import { describe, expect, it } from "vitest";
import type { History } from "#lib/conversations/api.js";
import type { Message, Summary } from "#lib/conversations/model.js";
import { at, HOST_A, note, session } from "#lib/notes/testing.js";
import type { SessionNote } from "#lib/notes/types.js";
import { ChatThread, type ChatThreadApi } from "./chat-thread.svelte";
import type { TimelineItem } from "./timeline";
import type { ChatTarget } from "./types";

const TARGET: ChatTarget = { hostId: HOST_A, backend: "tmux", sessionKey: "$5", name: "issues", host: "build-01" };
const ME = session("issues", { sessionKey: "$5" });
const OTHER = session("deploy");
const noteAt = (minute: number): SessionNote => note(`n${minute}`, OTHER, ME, { createdAt: at(minute) });
const messageAt = (minute: number): Message => ({ id: `m${minute}`, role: "assistant", text: `message ${minute}`, createdAt: at(minute) });
const many = (...minutes: number[]): Message[] => minutes.map(messageAt);

const summary = (id: string, createdMinute: number): Summary => ({
  id, hostId: HOST_A, hostLabel: "build-01", backend: "tmux", sessionKey: "$5", name: "issues", provider: "claude",
  connected: true, state: "idle", createdAt: at(createdMinute), updatedAt: at(createdMinute),
});

/** The three routes over what a session has, cut into pages as the server cuts them: the newest page first. */
function server(options: { notes?: SessionNote[]; chats?: Record<string, Message[]> } = {}) {
  const size = 3;
  const state = {
    notes: options.notes ?? [],
    chats: options.chats ?? {},
    created: { old: 0, new: 100 } as Record<string, number>,
    failing: new Set<"notes" | "session" | "history">(),
    refused: new Set<string>(),
    asked: [] as string[],
    hold: null as Promise<void> | null,
  };
  const fail = (what: "notes" | "session" | "history"): void => {
    if (state.failing.has(what)) throw new ApiError("INTERNAL", "broken", 500);
  };
  const api: ChatThreadApi = {
    notes: async (ref, cursor) => {
      state.asked.push(`notes ${cursor ?? ""} ${ref.endedAt ?? ""}`);
      fail("notes");
      const newest = [...state.notes].reverse();
      const start = cursor ? Number(cursor) : 0;
      return { notes: newest.slice(start, start + size), next: start + size < newest.length ? String(start + size) : null, retentionDays: 30, asOf: at(999), endedAt: null };
    },
    session: async (ref) => {
      state.asked.push(`session ${"chat" in ref ? ref.chat : (ref.endedAt ?? "")}`);
      fail("session");
      const conversations = Object.keys(state.chats).map((id) => summary(id, state.created[id] ?? 0));
      return { session: conversations.length || state.notes.length ? ({ conversations } as never) : null };
    },
    history: async (id, before) => {
      state.asked.push(`history ${id} ${before ?? ""}`);
      await state.hold;
      fail("history");
      if (state.refused.has(id)) throw new ApiError("CONVERSATION_NOT_FOUND", "gone", 404);
      const all = state.chats[id] ?? [];
      const end = before ? all.findIndex((one) => one.id === before) : all.length;
      const start = Math.max(0, end - size);
      return { conversation: summary(id, state.created[id] ?? 0), messages: all.slice(start, end), next: start > 0 ? all[start]!.id : null } satisfies History;
    },
  };
  return { state, api };
}

const words = (items: readonly TimelineItem[]): string[] => items.map((item) => (item.kind === "note" ? item.note.id : item.message.id));

async function everything(thread: ChatThread): Promise<string[]> {
  for (let step = 0; step < 50 && thread.more; step += 1) await thread.older();
  return words(thread.items);
}

describe("ChatThread", () => {
  it("[TC-PDCOORD-245] reads notes and AI messages into one order, holding back what has to wait", async () => {
    const { api } = server({ notes: [1, 4, 110, 130].map(noteAt), chats: { new: many(105, 115, 120, 125, 135) } });
    const thread = new ChatThread(TARGET, api);
    expect(thread.status).toBe("reading");
    await thread.refresh();
    expect(thread.status).toBe("ready");
    // The AI has older pages than 120, so what the notes have from before it waits.
    expect(words(thread.items)).toEqual(["m120", "m125", "n130", "m135"]);
    expect(thread.more).toBe(true);
    expect(await everything(thread)).toEqual(["n1", "n4", "m105", "n110", "m115", "m120", "m125", "n130", "m135"]);
  });

  it("[TC-PDCOORD-245] reads an older chat of the session once the newer one has no page left", async () => {
    const { state, api } = server({ chats: { old: many(1, 2, 3, 4), new: many(101, 102, 103, 104) } });
    const thread = new ChatThread(TARGET, api);
    await thread.refresh();
    expect(thread.conversations.map((chat) => chat.id)).toEqual(["new", "old"]);
    expect(state.asked.filter((one) => one.startsWith("history old"))).toEqual([]);
    expect(await everything(thread)).toEqual(["m1", "m2", "m3", "m4", "m101", "m102", "m103", "m104"]);
    expect(state.asked.indexOf("history new m102")).toBeLessThan(state.asked.indexOf("history old "));
  });

  it("[TC-PDCOORD-245] goes on to the chat before when the newest has no message yet", async () => {
    const { api } = server({ notes: [noteAt(5)], chats: { old: many(1), new: [] } });
    const thread = new ChatThread(TARGET, api);
    await thread.refresh();
    expect(words(thread.items)).toEqual(["m1", "n5"]);
    expect(thread.more).toBe(false);
  });

  it("[TC-PDCOORD-246] a read again takes what came and moves nothing that was shown", async () => {
    const { state, api } = server({ notes: [noteAt(2)], chats: { new: many(1, 3, 4, 5) } });
    const thread = new ChatThread(TARGET, api);
    await thread.refresh();
    const before = await everything(thread);
    state.chats.new = [...state.chats.new!, messageAt(6)];
    state.notes = [...state.notes, noteAt(7)];
    await thread.refresh();
    expect(words(thread.items)).toEqual([...before, "m6", "n7"]);
    expect(thread.more).toBe(false);
  });

  it("[TC-PDCOORD-249] reads on until a filtered thread shows something older", async () => {
    const { api } = server({ notes: [noteAt(1)], chats: { new: many(2, 3, 4, 5, 6, 7, 8, 9, 10) } });
    const thread = new ChatThread(TARGET, api);
    await thread.refresh();
    const notes = (item: TimelineItem): boolean => item.kind === "note";
    await thread.older(notes);
    expect(words(thread.items.filter(notes))).toEqual(["n1"]);
  });

  it("[TC-PDCOORD-305] one named by its chat reads no notes: those of its tmux id are another session's", async () => {
    const { state, api } = server({ notes: [noteAt(1)], chats: { new: [messageAt(2)] } });
    const thread = new ChatThread({ ...TARGET, chat: "new" }, api);
    await thread.refresh();
    expect(words(thread.items)).toEqual(["m2"]);
    expect([thread.ended, state.asked.filter((one) => !one.startsWith("history"))]).toEqual([true, ["session new"]]);
  });

  it("[TC-PDCOORD-256] asks for the session that ended by the moment it ended", async () => {
    const { state, api } = server({ notes: [noteAt(1)], chats: { new: many(2) } });
    const thread = new ChatThread({ ...TARGET, endedAt: at(50) }, api);
    await thread.refresh();
    expect(thread.ended).toBe(true);
    expect(state.asked).toContain(`session ${at(50)}`);
    expect(state.asked).toContain(`notes  ${at(50)}`);
  });

  it("[TC-PDCOORD-256] a session its host no longer reports keeps its chats and takes no other", async () => {
    const { state, api } = server({ chats: { new: many(2) } });
    const thread = new ChatThread(TARGET, api);
    await thread.refresh();
    thread.reported([{ backend: "tmux", tmuxId: "$5" }]);
    thread.reported([]);
    expect(thread.ended).toBe(true);
    state.chats = { next: many(200) };
    state.asked.length = 0;
    await thread.refresh();
    expect(state.asked.filter((one) => one.startsWith("session"))).toEqual([]);
    expect(thread.conversations.map((chat) => chat.id)).toEqual(["new"]);
  });

  it("[TC-PDCOORD-258] one side that cannot be read leaves the other, says which, and reads it on retry", async () => {
    for (const [broken, missing, shown] of [["notes", "notes", ["m2"]], ["history", "ai", ["n1"]], ["session", "ai", ["n1"]]] as const) {
      const { state, api } = server({ notes: [noteAt(1)], chats: { new: many(2) } });
      state.failing.add(broken);
      const thread = new ChatThread(TARGET, api);
      await thread.refresh();
      expect([thread.status, thread.missing, words(thread.items)]).toEqual(["ready", missing, [...shown]]);
      state.failing.clear();
      await thread.refresh();
      expect([thread.missing, words(thread.items)]).toEqual([null, ["n1", "m2"]]);
    }
  });

  it("[TC-PDCOORD-258] says it failed only when neither side could be read, and keeps what was read", async () => {
    const { state, api } = server({ notes: [noteAt(1)] });
    state.failing.add("notes").add("session");
    const thread = new ChatThread(TARGET, api);
    await thread.refresh();
    expect([thread.status, thread.missing]).toEqual(["failed", null]);
    state.failing.clear();
    await thread.refresh();
    state.failing.add("notes").add("session");
    await thread.refresh();
    expect([thread.status, words(thread.items)]).toEqual(["ready", ["n1"]]);
  });

  it("[TC-PDCOORD-258] drops the messages of a chat the person may no longer read", async () => {
    const { state, api } = server({ notes: [noteAt(1)], chats: { new: many(2) } });
    const thread = new ChatThread(TARGET, api);
    await thread.refresh();
    state.refused.add("new");
    await thread.refresh();
    expect([words(thread.items), thread.missing]).toEqual([["n1"], null]);
  });

  it("[TC-PDCOORD-256] a late answer of one session's thread does not reach another's", async () => {
    const first = server({ chats: { new: many(2) } });
    let release = (): void => undefined;
    first.state.hold = new Promise<void>((resolve) => (release = resolve));
    const slow = new ChatThread(TARGET, first.api);
    const reading = slow.refresh();
    const other = new ChatThread({ ...TARGET, sessionKey: "$9" }, server({ notes: [noteAt(3)] }).api);
    await other.refresh();
    release();
    await reading;
    expect(words(other.items)).toEqual(["n3"]);
  });
});
