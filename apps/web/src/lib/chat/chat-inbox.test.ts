import { ApiError } from "@podosoft/podokit-api-client";
import { describe, expect, it } from "vitest";
import { ChatInbox, type Arrival, type ChatInboxApi } from "./chat-inbox.svelte";
import { chatKey } from "./model";
import type { ChatRef, SeenTimes, UnseenRow } from "./types";

const ref: ChatRef = { hostId: "h1", backend: "tmux", sessionKey: "$1" };
const slot = { hostId: "h1", backend: "tmux" as const, tmuxId: "$1" };
const at = (second: number): string => new Date(Date.UTC(2026, 11, 25, 10, 0, second)).toISOString();

function row(notes: number, second: number, more: Partial<UnseenRow> = {}): UnseenRow {
  return {
    ...ref, hostLabel: "build-01", name: "issues", ended: false, endedAt: null, chat: null, notes, answers: 0, waiting: null,
    last: { kind: "note", id: `n${second}`, at: at(second), text: `note ${second}` }, ...more,
  };
}

function inbox(first: UnseenRow[], asOf = 0) {
  const answers = { sessions: first, asOf: at(asOf) };
  const sent: string[] = [];
  const told: [string, SeenTimes][] = [];
  let refuse: Error | null = null;
  const api: ChatInboxApi = {
    unseen: async () => ({ ...answers }),
    seen: async (named, upTo) => {
      if (refuse) throw refuse;
      sent.push(upTo.notesAt ?? "");
      told.push([chatKey(named), upTo]);
    },
    seenAll: async () => undefined,
  };
  const store = new ChatInbox(api);
  const heard: Arrival[] = [];
  store.onArrivals((arrivals) => heard.push(...arrivals));
  return {
    store, heard, sent, told,
    refuse: (cause: Error | null) => { refuse = cause; },
    answer: async (sessions: UnseenRow[], second: number) => {
      Object.assign(answers, { sessions, asOf: at(second) });
      await store.refresh();
    },
  };
}

describe("what came", () => {
  it("[TC-PDCOORD-279] what the first read finds is counted and not announced", async () => {
    const { store, heard } = inbox([row(3, 1, { waiting: { id: "a1", kind: "permission", text: "ls" } })], 2);
    await store.refresh();
    expect(store.of(slot)?.notes).toBe(3);
    expect(heard).toEqual([]);
  });

  it("[TC-PDCOORD-279] after a loss a message older than a minute is counted and not announced", async () => {
    const { store, heard, answer } = inbox([], 0);
    await store.refresh();
    await answer([row(1, 10)], 120);
    expect(store.of(slot)?.notes).toBe(1);
    expect(heard).toEqual([]);
  });

  it("[TC-PDCOORD-277] says how many came since the last read, with the newest", async () => {
    const { heard, answer, store } = inbox([row(1, 1)], 2);
    await store.refresh();
    await answer([row(4, 9)], 10);
    expect(heard.map(({ message }) => [message?.count, message?.line.id])).toEqual([[3, "n9"]]);
    await answer([row(4, 9)], 11);
    expect(heard).toHaveLength(1);
  });

  it("[TC-PDCOORD-304] a second ask is told from the first, and the same one is announced once", async () => {
    const { heard, answer, store } = inbox([], 0);
    const asks = (id: string): UnseenRow => row(0, 1, { last: null, waiting: { id, kind: "permission", text: "ls" } });
    await store.refresh();
    await answer([asks("a1")], 2);
    await answer([], 3);
    await answer([asks("a1")], 4);
    await answer([asks("a2")], 5);
    expect(heard.map(({ waiting }) => waiting?.id)).toEqual(["a1", "a2"]);
  });
});

describe("what was seen", () => {
  it("[TC-PDCOORD-288] goes from this window at once, and an answer from before it does not bring it back", async () => {
    const { store, answer, sent } = inbox([row(2, 5)], 6);
    await store.refresh();
    store.see(ref, at(5));
    expect(store.of(slot)).toBeUndefined();
    await answer([row(2, 5)], 7);
    expect(store.of(slot)).toBeUndefined();
    expect(sent).toEqual([at(5)]);
    await answer([row(1, 8)], 9);
    expect(store.of(slot)?.notes).toBe(1);
  });

  it("[TC-PDCOORD-314] a note and an answer are seen each for themselves, and told as such", async () => {
    const { store, told, answer } = inbox([row(1, 5, { answers: 2 })], 6);
    await store.refresh();
    store.see(ref, { answersAt: at(3) });
    expect(store.of(slot)).toMatchObject({ notes: 1, answers: 2 });
    store.see(ref, { notesAt: at(5), answersAt: at(3) });
    expect(store.of(slot)).toMatchObject({ notes: 0, answers: 2 });
    await answer([row(0, 8, { answers: 3, last: { kind: "answer", id: "a8", at: at(8), text: "a" } })], 9);
    store.see(ref, { notesAt: at(9) });
    expect(store.of(slot)).toMatchObject({ answers: 3 });
    store.see(ref, { answersAt: at(8) });
    expect(store.of(slot)).toBeUndefined();
    expect(told[0]).toEqual(["h1/tmux/$1", { answersAt: at(3) }]);
  });

  it("[TC-PDCOORD-288] while the end of its thread is on screen, its newest unseen message takes the older ones along", async () => {
    const { store } = inbox([row(1, 5, { answers: 2 })], 6);
    await store.refresh();
    const stop = store.watch(ref);
    store.see(ref, { notesAt: at(5), answersAt: at(3) });
    expect(store.of(slot)).toBeUndefined();
    stop();
    expect(store.of(slot)).toMatchObject({ notes: 0, answers: 2 });
  });

  it("[TC-PDCOORD-288] the ask stays when its messages are seen", async () => {
    const { store } = inbox([row(2, 5, { waiting: { id: "a1", kind: "question", text: "which?" } })], 6);
    await store.refresh();
    store.see(ref, at(5));
    expect(store.of(slot)).toMatchObject({ notes: 0, last: null, waiting: { id: "a1" } });
  });

  it("[TC-PDCOORD-288] is sent again after a lost request, and not after a refusal", async () => {
    const lost = inbox([row(1, 5)], 6);
    await lost.store.refresh();
    lost.refuse(new ApiError("UNAVAILABLE", "Unavailable", 503));
    lost.store.see(ref, at(5));
    await new Promise((resolve) => setTimeout(resolve));
    lost.refuse(null);
    await lost.store.refresh();
    await Promise.resolve();
    expect(lost.sent).toEqual([at(5)]);

    const refused = inbox([row(1, 5)], 6);
    await refused.store.refresh();
    refused.refuse(new ApiError("FORBIDDEN", "Only a person can use this", 403));
    refused.store.see(ref, at(5));
    await new Promise((resolve) => setTimeout(resolve));
    refused.refuse(null);
    await refused.store.refresh();
    expect(refused.sent).toEqual([]);
  });

  it("[TC-PDCOORD-287] a session that ended is not the one that has its tmux id now", async () => {
    const { store } = inbox([row(2, 5, { ended: true, endedAt: at(5) }), row(1, 6)], 7);
    await store.refresh();
    expect(store.of(slot)?.notes).toBe(1);
    store.see(ref, at(6));
    expect([...store.rows.values()].map(({ endedAt, notes }) => [endedAt, notes])).toEqual([[at(5), 2]]);
  });

  it("[TC-PDCOORD-279] [TC-PDCOORD-291] a session that ends takes along what was seen of it, and the server is told by its new name", async () => {
    const answers = (count: number, second: number, more: Partial<UnseenRow> = {}): UnseenRow =>
      row(0, second, { answers: count, last: { kind: "answer", id: `a${second}`, at: at(second), text: "a" }, ...more });
    for (const ended of [{ ended: true, endedAt: at(20) }, { ended: true, chat: "c1" }]) {
      const { store, heard, told, answer } = inbox([], 0);
      await store.refresh();
      store.see(ref, { answersAt: at(8) });
      await new Promise((resolve) => setTimeout(resolve));
      // Held back for the pace, and the session ends: by its tmux id alone the server does not find it any more.
      store.see(ref, { answersAt: at(9) });
      const key = `h1/tmux/$1@${ended.endedAt ?? "c1"}`;
      await answer([answers(2, 9, ended)], 21);
      expect([heard, store.sessions, [...store.rows.keys()]]).toEqual([[], 0, []]);
      expect(store.seenUpTo({ ...ref, ...ended })).toEqual({ answersAt: at(9) });
      // Its last answer nobody saw is still news, and the only one.
      await answer([answers(3, 19, ended)], 22);
      expect([heard.map((one) => [one.key, one.message?.count]), store.sessions]).toEqual([[[key, 1]], 1]);
      store.see(ref, { answersAt: at(19) });
      expect(store.sessions).toBe(0);
      expect(told).toEqual([["h1/tmux/$1", { answersAt: at(8) }]]);
    }
  });

  it("[TC-PDCOORD-279] what was seen of the next session with its id says nothing about the one that ended", async () => {
    const { store, heard, answer } = inbox([row(1, 5)], 6);
    await store.refresh();
    await answer([row(1, 30), row(1, 5, { ended: true, endedAt: at(10) })], 31);
    store.see(ref, at(30));
    expect([...store.rows.keys()]).toEqual([`h1/tmux/$1@${at(10)}`]);
    expect(heard.map((one) => one.key)).toEqual(["h1/tmux/$1"]);
  });

  it("[TC-PDCOORD-305] two that ended at no known time are two, each named by its AI chat", async () => {
    const lost = (chat: string): UnseenRow => row(0, 5, { answers: 1, ended: true, chat });
    const { store } = inbox([lost("c1"), lost("c2")], 7);
    await store.refresh();
    store.see({ ...ref, chat: "c1" }, at(5));
    expect([...store.rows.values()].map(({ chat }) => chat)).toEqual(["c2"]);
  });
});
