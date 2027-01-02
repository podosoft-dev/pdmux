import { ApiError } from "@podosoft/podokit-api-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Summary } from "#lib/conversations/model.js";
import { at, HOST_A, note, session } from "#lib/notes/testing.js";
import { ChatList } from "./chat-list.svelte";
import { ChatThread, type ChatThreadApi } from "./chat-thread.svelte";
import { fakeSession, TARGET } from "./testing";
import type { ChatTarget, SessionRow, SessionsPage } from "./types";

const target: ChatTarget = { hostId: HOST_A, backend: "tmux", sessionKey: "$5", name: "issues", host: "build-01" };
const chat = (id: string): Summary => ({
  id, hostId: HOST_A, hostLabel: "build-01", backend: "tmux", sessionKey: "$5", name: "issues", provider: "claude",
  connected: true, state: "idle", createdAt: at(1), updatedAt: at(1),
});

describe("a thread and the end of its session", () => {
  it("[TC-PDCOORD-256] asks for its chats only after the notes said that it ended", async () => {
    let endedAt: string | null = null;
    // As the server: the bare id is the session that has it now, `endedAt` the one that ended then.
    const api: ChatThreadApi = {
      notes: async () => ({ notes: [note("n1", session("deploy"), session("issues", { sessionKey: "$5" }), { createdAt: at(1) })], next: null, retentionDays: 30, asOf: at(2), endedAt }),
      session: async (ref) => ({ session: { conversations: [chat("endedAt" in ref || !endedAt ? "mine" : "next")] } as never }),
      history: async (id) => ({ conversation: chat(id), messages: [{ id: `m-${id}`, role: "assistant", text: id, createdAt: at(3) }], next: null }),
    };
    const thread = new ChatThread(target, api);
    await thread.refresh();
    endedAt = at(4);
    await thread.refresh();
    expect(thread.conversations.map((one) => one.id)).toEqual(["mine"]);
    expect(thread.ended).toBe(true);
  });

  it("[TC-PDCOORD-256] has ended when one report gives its id to a session created later", () => {
    const thread = new ChatThread(target);
    thread.reported([{ backend: "tmux", tmuxId: "$5", createdAt: 100 }]);
    expect(thread.ended).toBe(false);
    thread.reported([{ backend: "tmux", tmuxId: "$5", createdAt: 200 }]);
    expect(thread.ended).toBe(true);
  });

  it("[TC-PDCOORD-322] opened after the end it is over from the start, and reads by an id only where that id is never given again", async () => {
    for (const [backend, listed] of [["tmux", []], ["native", ["mine"]]] as const) {
      const api: ChatThreadApi = {
        notes: async () => ({ notes: [], next: null, retentionDays: 30, asOf: at(2), endedAt: null }),
        session: async () => ({ session: { conversations: [chat("mine")] } as never }),
        history: async (id) => ({ conversation: chat(id), messages: [], next: null }),
      };
      const thread = new ChatThread({ ...target, backend }, api);
      thread.over(100);
      await thread.refresh();
      expect([thread.ended, thread.status, thread.missing, thread.conversations.map((one) => one.id)]).toEqual([true, "ready", null, listed]);
      // Only the session it was made for brings it back.
      thread.reported([{ backend: "tmux", tmuxId: "$5", createdAt: 200 }]);
      expect(thread.ended).toBe(true);
      thread.reported([backend === "tmux" ? { backend, tmuxId: "$5", createdAt: 100 } : { backend, sessionId: "$5" }]);
      expect(thread.ended).toBe(false);
    }
  });

  it("[TC-PDCOORD-324] is read again as soon as the same session is reported again", async () => {
    const asked: unknown[] = [];
    const api: ChatThreadApi = {
      notes: async () => ({ notes: [], next: null, retentionDays: 30, asOf: at(2), endedAt: null }),
      session: async (ref) => {
        asked.push(ref);
        return { session: { conversations: [chat("mine")] } as never };
      },
      history: async (id) => ({ conversation: chat(id), messages: [], next: null }),
    };
    const thread = new ChatThread(target, api);
    const runs = [{ backend: "tmux" as const, tmuxId: "$5", createdAt: 100 }];
    await thread.refresh();
    thread.reported(runs);
    thread.reported([]);
    await thread.refresh();
    expect([thread.ended, asked.length]).toEqual([true, 1]);
    thread.reported(runs);
    expect(thread.ended).toBe(false);
    await thread.refresh();
    expect(asked.length).toBeGreaterThan(1);
  });

  it("[TC-PDCOORD-247] [TC-PDCOORD-291] a host whose notes are not this person's has none, and its chat is whole", async () => {
    const refusal = { status: 404 };
    const api: ChatThreadApi = {
      notes: async () => { throw new ApiError("HOST_NOT_FOUND", "no", refusal.status); },
      session: async () => ({ session: { conversations: [chat("mine")] } as never }),
      history: async (id) => ({ conversation: chat(id), messages: [{ id: "m1", role: "assistant", text: "a", createdAt: at(3) }], next: null }),
    };
    for (const [status, missing] of [[404, null], [403, null], [500, "notes"]] as const) {
      refusal.status = status;
      const thread = new ChatThread(target, api);
      await thread.refresh();
      expect([status, thread.status, thread.missing, thread.items.length, thread.more]).toEqual([status, "ready", missing, 1, false]);
    }
  });
});

describe("a session that ended, on a server that gives its id to the next one", () => {
  const ran = { backend: "tmux", tmuxId: "$1", createdAt: 1 } as const;
  const later = (): unknown => vi.advanceTimersByTime(1_000);
  beforeEach(() => void vi.useFakeTimers({ now: Date.UTC(2026, 11, 25, 10) }));
  afterEach(() => void vi.useRealTimers());

  it("[TC-PDCOORD-256] keeps what it showed and reads what came last, with a note and without one", async () => {
    for (const noted of [true, false]) {
      const one = fakeSession();
      one.say("a0");
      later();
      if (noted) one.leave("n0");
      later();
      one.thread.reported([ran]);
      await one.thread.refresh();
      one.say("last");
      later();
      one.end();
      one.thread.reported([]);
      await one.thread.refresh();
      expect([noted, one.keys()]).toEqual([noted, ["m/c1/a0", ...(noted ? ["n/n0"] : []), "m/c1/last"]]);
      expect([noted, one.thread.ended, one.thread.missing, one.thread.failing]).toEqual([noted, true, null, false]);
    }
  });

  it("[TC-PDCOORD-256] is whole when it is opened by its chat, page after page, and asks for no note", async () => {
    const one = fakeSession();
    for (let index = 0; index < 230; index += 1) one.say(`a${index}`);
    one.end();
    const { session } = await one.api.session({ hostId: "h1", backend: "tmux", sessionKey: "$1" });
    expect(session).toBeNull();
    one.asked.length = 0;
    const thread = new ChatThread({ ...TARGET, chat: "c1" }, one.api);
    await thread.refresh();
    expect([thread.items.length, thread.more, thread.ended]).toEqual([20, true, true]);
    for (let step = 0; step < 11; step += 1) await thread.older();
    expect(thread.items.map((item) => item.key)).toEqual(Array.from({ length: 230 }, (_, index) => `m/c1/a${index}`));
    expect([thread.more, thread.status, thread.conversations.map((chat) => chat.state), one.asked.includes("notes")]).toEqual([false, "ready", ["ended"], false]);
  });
});

describe("the list and the end of the open session", () => {
  const row = (more: Partial<SessionRow> = {}): SessionRow => ({
    hostId: "h1", backend: "tmux", sessionKey: "$2", name: "deploy", hostLabel: "build-01", ended: false, endedAt: null, chat: null, notes: 0, answers: 0, waiting: null,
    last: { kind: "note", id: "n1", at: at(5), text: "a" }, conversations: [], ...more,
  });
  const before = row({ ended: true, endedAt: at(1), name: "older" });

  it("[TC-PDCOORD-293] shows it once, and not in the place of one that ended before", async () => {
    const pages: SessionsPage[] = [
      { sessions: [row(), before], next: null, asOf: at(10) },
      { sessions: [before], next: null, asOf: at(11) },
      { sessions: [row({ ended: true, endedAt: at(12) }), before], next: null, asOf: at(13) },
    ];
    const list = new ChatList({ sessions: async () => pages.shift()! });
    await list.read();
    list.keep = "h1/tmux/$2";
    await list.refresh();
    expect(list.rows.map((one) => [one.name, one.ended])).toEqual([["deploy", false], ["older", true]]);
    await list.refresh();
    expect(list.rows.map((one) => [one.name, one.ended])).toEqual([["deploy", true], ["older", true]]);
    expect(list.became).toEqual({ from: "h1/tmux/$2", key: `h1/tmux/$2@${at(12)}` });
  });
});
