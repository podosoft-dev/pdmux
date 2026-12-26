import { ApiError } from "@podosoft/podokit-api-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message, Summary } from "#lib/conversations/model.js";
import { ChatInbox } from "./chat-inbox.svelte";
import { ChatList } from "./chat-list.svelte";
import { ChatThread } from "./chat-thread.svelte";
import { LIST_GAP_MS, Pace } from "./pace";
import type { ChatTarget, UnseenRow } from "./types";

/** An AI that writes makes the server say so up to once a second, and a person may ask 100 times a minute. */

const target: ChatTarget = { hostId: "h1", backend: "tmux", sessionKey: "$1", name: "issues", host: "build-01" };
const START = Date.UTC(2026, 11, 25, 10, 0, 0);
const iso = (): string => new Date(Date.now()).toISOString();

/** A window with the open chat of a session whose AI writes, and the page's list; every request is counted. */
function screen(withList: boolean) {
  const asked: string[] = [];
  const messages: Message[] = [];
  const chat = (): Summary => ({
    id: "c1", hostId: "h1", hostLabel: "build-01", backend: "tmux", sessionKey: "$1", name: "issues", provider: "claude",
    connected: true, state: "working", createdAt: new Date(START).toISOString(), updatedAt: iso(),
  });
  const row = (): UnseenRow => ({
    hostId: "h1", backend: "tmux", sessionKey: "$1", hostLabel: "build-01", name: "issues", ended: false, endedAt: null, chat: null,
    notes: 0, answers: 1, waiting: null, last: { kind: "answer", id: messages.at(-1)!.id, at: messages.at(-1)!.createdAt, text: "a" },
  });
  const ask = <T>(what: string, value: T): Promise<T> => {
    asked.push(what);
    return Promise.resolve(value);
  };
  const listeners: Record<"notes" | "conversations" | "seen", Set<() => void>> = { notes: new Set(), conversations: new Set(), seen: new Set() };
  const on = (kind: keyof typeof listeners) => (listener: () => void) => {
    listeners[kind].add(listener);
    return () => { listeners[kind].delete(listener); };
  };
  const fire = (kind: keyof typeof listeners): void => { for (const listener of listeners[kind]) listener(); };
  const feed = { onNotesChanged: on("notes"), onConversationsChanged: on("conversations"), onChatSeen: on("seen") };

  const list = new ChatList({ sessions: () => ask("list", { sessions: [], next: null, asOf: iso() }) });
  const inbox = new ChatInbox({
    unseen: async () => {
      const answer = await ask("unseen", { sessions: messages.length ? [row()] : [], asOf: iso() });
      // The page reads its list again with every answer (`conversations/+page.svelte`).
      if (withList) list.changed();
      return answer;
    },
    // The server says to every window of this person what one has seen.
    seen: async () => { await ask("seen", null); fire("seen"); },
    seenAll: async () => undefined,
  });
  const thread = new ChatThread(target, {
    notes: () => ask("notes", { notes: [], next: null, retentionDays: 30, asOf: iso(), endedAt: null }),
    session: () => ask("session", { session: { conversations: [chat()] } as never }),
    history: () => ask("history", { conversation: chat(), messages: messages.slice(-50), next: null }),
  });
  const stops = [inbox.listen(feed), thread.listen(feed), () => list.stop()];
  const write = (): void => {
    messages.push({ id: `m${messages.length}`, role: "assistant", text: "a", createdAt: iso() });
    fire("conversations");
  };
  /** What `chat-session.svelte` does while the end is on screen. */
  const look = (): void => {
    inbox.see(target, thread.drawn);
  };
  return { asked, messages, thread, inbox, list, fire, write, look, stop: () => { for (const stop of stops) stop(); } };
}

describe("[TC-PDCOORD-312] how often a screen reads", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible", hidden: false }));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([["the panel", false], ["the page of every chat", true]] as const)(
    "[TC-PDCOORD-312] %s asks at most 60 times in a minute with a change every second, and has the last message",
    async (_name, withList) => {
      const one = screen(withList);
      if (withList) await one.list.read();
      await one.inbox.refresh();
      await one.thread.refresh();
      await vi.advanceTimersByTimeAsync(20_000);
      one.asked.length = 0;
      one.write();
      await vi.advanceTimersByTimeAsync(0);
      expect(one.thread.items.at(-1)?.key).toBe("m/c1/m0");
      for (let second = 1; second < 60; second += 1) {
        await vi.advanceTimersByTimeAsync(1_000);
        one.look();
        one.write();
      }
      await vi.advanceTimersByTimeAsync(999);
      const counts = Object.fromEntries([...new Set(one.asked)].map((what) => [what, one.asked.filter((asked) => asked === what).length]));
      expect(one.asked.length, JSON.stringify(counts)).toBeLessThanOrEqual(60);
      expect(counts.history).toBeGreaterThanOrEqual(19);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(one.thread.items.at(-1)?.key).toBe("m/c1/m59");
      one.look();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(one.inbox.seenUpTo(target)).toEqual({ answersAt: one.messages.at(-1)!.createdAt });
      expect(one.asked).toContain("seen");
      one.stop();
    },
  );

  it("[TC-PDCOORD-312] a change after a quiet time is read at once, and one read on its way is not doubled", async () => {
    const one = screen(false);
    for (let at = 0; at < 3; at += 1) {
      one.asked.length = 0;
      one.fire("notes");
      one.fire("notes");
      await vi.advanceTimersByTimeAsync(0);
      expect(one.asked.toSorted()).toEqual(["notes", "unseen"]);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(one.asked).toHaveLength(2);
    }
    one.stop();
  });

  it("[TC-PDCOORD-312] the next message soon after a read waits three seconds, whatever the kind's gap", async () => {
    const reads: number[] = [];
    const pace = new Pace(async () => { reads.push(Date.now() - START); }, LIST_GAP_MS);
    pace.now();
    await vi.advanceTimersByTimeAsync(1_000);
    pace.now();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(reads).toEqual([0, 3_000]);
    // Changes that go on: the long gap from here, and after a quiet one the short wait again.
    pace.now();
    await vi.advanceTimersByTimeAsync(LIST_GAP_MS * 3);
    pace.now();
    pace.now();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(reads).toEqual([0, 3_000, 13_000, 34_000, 37_000]);
    pace.stop();
  });

  it("[TC-PDCOORD-312] a hidden window reads when it is seen again, and says at once what was seen", async () => {
    const page = Object.assign(new EventTarget(), { visibilityState: "hidden" });
    vi.stubGlobal("document", page);
    const one = screen(false);
    one.fire("conversations");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(one.asked).toEqual([]);
    page.visibilityState = "visible";
    page.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(one.asked).toEqual(expect.arrayContaining(["unseen", "notes", "session", "history"]));
    one.inbox.see(target, "2026-12-25T10:00:01.000Z");
    one.asked.length = 0;
    one.inbox.see(target, "2026-12-25T10:00:02.000Z");
    expect(one.asked).toEqual([]);
    page.visibilityState = "hidden";
    page.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(one.asked).toEqual(["seen"]);
    one.stop();
  });

  it("[TC-PDCOORD-279] [TC-PDCOORD-291] what was seen while its session ended reaches the server by the ended session's name", async () => {
    // As `chat.service.ts` `one`: a bare tmux id finds the running session only, and an ended one says when it ended.
    let endedAt: string | null = null;
    let mark = "";
    const messages: string[] = [];
    const unseen = (): string[] => messages.filter((at) => at > mark);
    const inbox = new ChatInbox({
      unseen: async () => ({
        sessions: unseen().length === 0 ? [] : [{
          hostId: "h1", backend: "tmux", sessionKey: "$1", hostLabel: "build-01", name: "issues", ended: endedAt !== null, endedAt, chat: null, notes: 0,
          answers: unseen().length, waiting: null, last: { kind: "answer", id: messages.at(-1)!, at: messages.at(-1)!, text: "a" },
        }],
        asOf: iso(),
      }),
      seen: async (ref, upTo) => { if ((ref.endedAt ?? null) === endedAt) mark = upTo.answersAt ?? mark; },
      seenAll: async () => undefined,
    });
    await inbox.refresh();
    const arrivals: string[] = [];
    inbox.onArrivals((came) => arrivals.push(...came.map((one) => one.key)));
    for (let second = 0; second < 3; second += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
      messages.push(iso());
      inbox.see(target, { answersAt: messages.at(-1) });
    }
    expect(mark).toBe(messages[0]);
    await vi.advanceTimersByTimeAsync(500);
    endedAt = iso();
    await inbox.refresh();
    expect([arrivals, inbox.sessions]).toEqual([[], 0]);
    await vi.advanceTimersByTimeAsync(11_000);
    expect(mark).toBe(messages.at(-1));
  });

  it("[TC-PDCOORD-291] what was seen is told again after 'too many requests', and not after a refusal", async () => {
    for (const [status, sent] of [[429, 2], [403, 1]] as const) {
      let tries = 0;
      const inbox = new ChatInbox({
        unseen: async () => ({ sessions: [], asOf: iso() }),
        seen: async () => { tries += 1; if (tries === 1) throw new ApiError("RATE_LIMITED", "wait", status); },
        seenAll: async () => undefined,
      });
      inbox.see(target, iso());
      await vi.advanceTimersByTimeAsync(11_000);
      await inbox.refresh();
      await vi.advanceTimersByTimeAsync(11_000);
      expect([status, tries]).toEqual([status, sent]);
    }
  });
});
