import { describe, expect, it, vi } from "vitest";
import { NoteExchanges } from "./note-exchanges.svelte";
import { NoteThread } from "./note-thread.svelte";
import { ReadQueue } from "./read-queue";
import { at, exchange, note, pager, session } from "./testing";
import type { ExchangePage, NotePage, SessionNote } from "./types";

const API = session("api");
const CART = session("web-cart", { sessionKey: "$2" });
const DOCS = session("docs", { sessionKey: "$3" });

/** A server with these notes, oldest first, `size` in a page. `fail` makes the next read fail. */
function server(notes: SessionNote[], size = 50) {
  const state = { notes, fail: false, reads: 0 };
  const cut = pager(() => state.notes, size);
  const read = async (cursor?: string): Promise<NotePage> => {
    state.reads += 1;
    if (state.fail) throw new Error("offline");
    const { page, next } = cut(cursor);
    return { notes: page, next, retentionDays: 30, endedAt: null, asOf: at(0) };
  };
  return { state, read };
}
const run = (from: number, to: number, between = [CART, API]): SessionNote[] =>
  Array.from({ length: to - from + 1 }, (_, i) => note(String(from + i).padStart(3, "0"), between[0]!, between[1]!, { createdAt: at(from + i) }));
const ids = (thread: NoteThread): string[] => thread.notes.map((one) => one.id);

describe("a thread of notes", () => {
  it("[TC-PDCOORD-131] reads one page, then the next older ones where they belong, and says when there are no more", async () => {
    const { read, state } = server(run(1, 120));
    const thread = new NoteThread({ read });
    expect(thread.status).toBe("reading");
    await thread.refresh();
    expect([ids(thread)[0], ids(thread).at(-1), thread.hasOlder, thread.older, thread.retentionDays]).toEqual(["071", "120", true, null, 30]);
    expect(state.reads).toBe(1);
    await thread.readOlder();
    expect([ids(thread)[0], ids(thread).length]).toEqual(["021", 100]);
    await thread.readOlder();
    expect([ids(thread)[0], ids(thread).length, thread.hasOlder]).toEqual(["001", 120, false]);
  });

  it("[TC-PDCOORD-131] never says empty when the read failed, and keeps what it has when a later one does", async () => {
    const { read, state } = server(run(1, 3));
    state.fail = true;
    const thread = new NoteThread({ read });
    await thread.refresh();
    expect([thread.status, thread.notes.length]).toEqual(["failed", 0]);
    state.fail = false;
    await thread.retry();
    expect([thread.status, thread.notes.length]).toEqual(["ready", 3]);
    state.fail = true;
    await thread.refresh();
    expect([thread.status, thread.notes.length]).toEqual(["ready", 3]);
  });

  it("[TC-PDCOORD-131] says an older page could not be read and leaves the button to try again", async () => {
    const { read, state } = server(run(1, 60));
    const thread = new NoteThread({ read });
    await thread.refresh();
    state.fail = true;
    await thread.readOlder();
    expect([thread.olderFailed, thread.hasOlder, thread.notes.length, thread.readingOlder]).toEqual([true, true, 50, false]);
    state.fail = false;
    await thread.readOlder();
    expect([thread.olderFailed, thread.notes.length]).toEqual([false, 60]);
  });

  it("[TC-PDCOORD-132] shows a new note, a read mark and a deletion, down to the oldest note shown and no further", async () => {
    const { read, state } = server(run(1, 120));
    const thread = new NoteThread({ read });
    await thread.refresh();
    await thread.readOlder();
    thread.seen();
    state.notes = [...state.notes.filter((one) => one.id !== "100").map((one) => (one.id === "119" ? { ...one, readAt: at(121), readBy: "session" as const } : one)), ...run(121, 122, [API, CART])];
    state.reads = 0;
    await thread.refresh();
    expect([ids(thread)[0], ids(thread).at(-1), ids(thread).includes("100"), thread.fresh]).toEqual(["021", "122", false, 2]);
    expect(thread.notes.find((one) => one.id === "119")?.readAt).toBe(at(121));
    expect(state.reads).toBe(3);
    thread.seen();
    expect(thread.fresh).toBe(0);
    // What the last page had past the oldest note shown waits for a person to ask: a notice adds no older note.
    await thread.refresh();
    expect([ids(thread)[0], state.reads, thread.hasOlder]).toEqual(["021", 6, true]);
    await thread.readOlder();
    expect([ids(thread)[0], state.reads, thread.hasOlder]).toEqual(["001", 6, false]);
  });

  it("[TC-PDCOORD-126] finds a pair's notes among a session's others, and counts what is left of them", async () => {
    // One note with the cart for every nine with the docs.
    const all = Array.from({ length: 400 }, (_, i) => note(String(i).padStart(3, "0"), i % 10 === 0 ? CART : DOCS, API, { createdAt: at(i) }));
    const { read, state } = server(all);
    const last = all[390]!;
    const thread = new NoteThread({ read, keep: (one) => one.from.kind === "session" && !one.from.hidden && one.from.name === "web-cart", known: [last], total: { notes: 40, asOf: last.createdAt } });
    await thread.refresh();
    expect([thread.notes.length, thread.older, state.reads]).toEqual([20, 20, 4]);
    // A note that came since is not one of those counted: there are as many older ones as before.
    state.notes = [...all, note("400", CART, API, { createdAt: at(400) })];
    await thread.refresh();
    expect([thread.notes.length, thread.older]).toEqual([21, 20]);
    await thread.readOlder();
    expect([thread.notes.length, thread.older, thread.hasOlder]).toEqual([41, 0, false]);
  });

  it("[TC-PDCOORD-126] shows a rare pair's last note at once, and stops reading after a few pages", async () => {
    const all = run(0, 999, [DOCS, API]);
    all[2] = note("002", CART, API, { createdAt: at(2) });
    const { read, state } = server(all);
    const thread = new NoteThread({ read, keep: (one) => one.from === CART, known: [all[2]!], total: { notes: 2, asOf: all[2]!.createdAt } });
    await thread.refresh();
    expect([ids(thread), state.reads, thread.hasOlder]).toEqual([["002"], 10, true]);
  });
});

describe("the list of pairs", () => {
  const nth = (n: number) => exchange(note(String(n).padStart(3, "0"), session(`s${n}`, { sessionKey: `$${n + 10}` }), API, { createdAt: at(n) }));
  function pairs(count: number, size = 30) {
    const state = { all: Array.from({ length: count }, (_, i) => nth(i + 1)), fail: false };
    const cut = pager(() => state.all.map((one) => ({ ...one, id: one.last.id })), size);
    const read = vi.fn(async (_words: string, cursor?: string): Promise<ExchangePage> => {
      if (state.fail) throw new Error("offline");
      const { page, next } = cut(cursor);
      return { exchanges: page, next, retentionDays: 30 };
    });
    return { state, read };
  }

  it("[TC-PDCOORD-131] reads thirty pairs and then the next, and reads all it shows again when something changed", async () => {
    const { read, state } = pairs(50);
    const list = new NoteExchanges("", read);
    await list.refresh();
    expect([list.pairs.length, list.hasMore]).toEqual([30, true]);
    await list.more();
    expect([list.pairs.length, list.hasMore]).toEqual([50, false]);
    state.all.push(nth(51));
    await list.refresh();
    expect([list.pairs.length, list.pairs[0]?.last.id]).toEqual([51, "051"]);
    expect(read.mock.calls.every(([words]) => words === "")).toBe(true);
  });

  it("[TC-PDCOORD-131] says it could not read, not that there is nothing", async () => {
    const { read, state } = pairs(0);
    state.fail = true;
    const list = new NoteExchanges("words", read);
    await list.refresh();
    expect(list.status).toBe("failed");
    state.fail = false;
    await list.retry();
    expect([list.status, list.pairs.length, list.retentionDays]).toEqual(["ready", 0, 30]);
    expect(read).toHaveBeenLastCalledWith("words");
  });
});

describe("the read queue", () => {
  it("[TC-PDCOORD-132] runs one read at a time, in order, and one refresh for all asked while it waits", async () => {
    const queue = new ReadQueue();
    const log: string[] = [];
    let release = (): void => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    void queue.add(async () => {
      log.push("older starts");
      await held;
      log.push("older ends");
    });
    const refresh = async (): Promise<void> => void log.push("refresh");
    const both = [queue.refresh(refresh), queue.refresh(refresh)];
    await Promise.resolve();
    release();
    await Promise.all(both);
    expect(log).toEqual(["older starts", "older ends", "refresh"]);
    await queue.refresh(refresh);
    expect(log.at(-1)).toBe("refresh");
    expect(log).toHaveLength(4);
  });
});
