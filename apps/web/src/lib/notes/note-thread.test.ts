import { describe, expect, it, vi } from "vitest";
import { NoteThread } from "./note-thread.svelte";
import { ReadQueue } from "./read-queue";
import { at, note, pager, revised, session } from "./testing";
import type { NotePage, SessionNote } from "./types";

const API = session("api");
const CART = session("web-cart", { sessionKey: "$2" });
const DOCS = session("docs", { sessionKey: "$3" });

/** A server with these notes, oldest first, `size` in a page. `fail` makes the next read fail. */
function server(notes: SessionNote[], size = 50) {
  const state = { notes, fail: false, reads: 0 };
  const cut = pager(() => state.notes, size);
  // As a server that knows no sizes: these threads get the pages it gives.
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
    thread.seen();
    expect(thread.fresh).toBe(0);
    // A notice adds no older note: those wait for a person to ask.
    await thread.refresh();
    expect([ids(thread)[0], thread.hasOlder]).toEqual(["021", true]);
    await thread.readOlder();
    expect([ids(thread)[0], thread.hasOlder]).toEqual(["001", false]);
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

describe("a thread read again while older pages are shown", () => {
  /** The route over notes that change: read, taken back, past their time. Every request is kept with its size. */
  function changing(notes: SessionNote[], days = 30, revs = false) {
    const state = { notes, days, now: 1_000, asked: [] as string[], fail: false, revs, most: 500 };
    const kept = (one: SessionNote): boolean => one.deliverable || Date.parse(one.createdAt) > Date.parse(at(state.now)) - state.days * 86_400_000;
    const cut = pager(() => state.notes.filter(kept), 50);
    // `revs`: whether it says what changed under a page, as a server does that knows `since`.
    const read = async (cursor?: string, limit?: number, since?: string): Promise<NotePage> => {
      state.asked.push(`${cursor ? "older" : "newest"} ${limit}`);
      if (state.fail) throw new Error("offline");
      const { page, next } = cut(cursor, limit);
      return structuredClone({ ...(state.revs ? revised(state.notes.filter(kept), page, next, since, state.most) : { notes: page }), next, retentionDays: state.days, endedAt: null, asOf: at(state.now) });
    };
    const change = (id: string, to: Partial<SessionNote>): void => void (state.notes = state.notes.map((one) => (one.id === id ? { ...one, ...to } : one)));
    return { state, read, change, kept };
  }
  const old = (from: number, to: number): SessionNote[] => run(from, to).map((one) => ({ ...one, readAt: one.createdAt, readBy: "session" as const, deliverable: false }));
  async function opened(read: (cursor?: string, limit?: number, since?: string) => Promise<NotePage>, older = 3): Promise<NoteThread> {
    const thread = new NoteThread({ read });
    await thread.refresh();
    for (let step = 0; step < older; step += 1) await thread.readOlder();
    return thread;
  }

  it("[TC-PDCOORD-416] asks for one small page when a note comes, whatever is shown above", async () => {
    const { read, state } = changing(old(1, 300));
    const thread = await opened(read);
    expect(state.asked).toEqual(["newest 20", "older 20", "older 20", "older 20"]);
    state.asked = [];
    state.notes = [...state.notes, ...run(301, 301)];
    await thread.refresh();
    expect(state.asked).toEqual(["newest 20"]);
    expect([ids(thread).length, ids(thread)[0], ids(thread).at(-1)]).toEqual([81, "221", "301"]);
  });

  it("[TC-PDCOORD-416] reads what a session may have read since again, and only as far as that goes", async () => {
    const { read, state, change } = changing(old(1, 300));
    change("250", { readAt: null, readBy: null, deliverable: true });
    change("245", { readAt: null, readBy: null, deliverable: true });
    const thread = await opened(read);
    change("250", { readAt: at(900), readBy: "session", deliverable: false });
    state.asked = [];
    await thread.refresh();
    // The page that ended above 260 is known: the two stand in the 16 notes under it.
    expect(state.asked).toEqual(["newest 20", "older 16"]);
    expect(thread.notes.find((one) => one.id === "250")?.readAt).toBe(at(900));
    change("245", { readAt: at(901), readBy: "person", deliverable: false });
    await thread.refresh();
    expect(thread.notes.find((one) => one.id === "245")?.readBy).toBe("person");
    state.asked = [];
    await thread.refresh();
    expect(state.asked).toEqual(["newest 20"]);
    expect(ids(thread)).toHaveLength(80);
  });

  it("[TC-PDCOORD-416] lets go of a note that was taken back and of those whose time is over", async () => {
    const { read, state, change } = changing(old(1, 300), 1);
    change("240", { readAt: null, readBy: null, deliverable: true });
    const thread = await opened(read);
    state.notes = state.notes.filter((one) => one.id !== "240");
    // A day after the 230th: what was left until then is over.
    state.now = 230 + 24 * 60;
    await thread.refresh();
    expect([ids(thread).includes("240"), ids(thread)[0], ids(thread).length]).toEqual([false, "231", 69]);
  });

  it("[TC-PDCOORD-416] misses and doubles nothing when more than a page came while it was away", async () => {
    const { read, state } = changing(old(1, 100));
    const thread = await opened(read, 1);
    state.fail = true;
    await thread.refresh();
    state.fail = false;
    state.notes = [...state.notes, ...old(101, 145)];
    await thread.refresh();
    expect(ids(thread)).toEqual(state.notes.slice(60).map((one) => one.id));
    // So much that reading up to what was shown would take too long: the thread starts from the newest, without a gap.
    state.notes = [...state.notes, ...old(146, 999)];
    state.asked = [];
    await thread.refresh();
    expect(state.asked).toHaveLength(10);
    while (thread.hasOlder) await thread.readOlder();
    expect(ids(thread)).toEqual(state.notes.map((one) => one.id));
  });

  it("[TC-PDCOORD-416] finds a note of the same time as the newest shown, also where a page ends between the two", async () => {
    const tied = (id: string): SessionNote => ({ ...old(50, 50)[0]!, id });
    const { read, state } = changing([...old(1, 49), tied("050b")]);
    const thread = await opened(read, 0);
    state.notes = [...state.notes, tied("050a"), ...old(51, 69)];
    await thread.refresh();
    expect(ids(thread).slice(-21)).toEqual(["050a", "050b", ...old(51, 69).map((one) => one.id)]);
  });

  it("[TC-PDCOORD-416] has one sender, not two, once a session whose older notes are shown has ended", async () => {
    const { read, state } = changing(old(1, 100));
    const thread = await opened(read);
    const ended = session("web-cart", { sessionKey: "$2", ended: true, endedAt: at(500) });
    state.notes = state.notes.map((one) => ({ ...one, from: ended }));
    await thread.refresh();
    expect(new Set(thread.notes.map((one) => JSON.stringify(one.from)))).toEqual(new Set([JSON.stringify(ended)]));
  });

  it("[TC-PDCOORD-416] reads all that is shown again when it may read differently, and after the kept days changed", async () => {
    const { read, state } = changing(old(1, 300));
    const thread = await opened(read);
    state.notes = state.notes.map((one) => ({ ...one, text: `ko ${one.id}` }));
    thread.again();
    state.asked = [];
    await thread.refresh();
    expect(state.asked).toEqual(["newest 50", "older 50"]);
    expect(thread.notes.every((one) => one.text.startsWith("ko"))).toBe(true);
    await thread.refresh();
    expect(state.asked.slice(2)).toEqual(["newest 20"]);
    state.days = 60;
    state.asked = [];
    await thread.refresh();
    expect(state.asked).toEqual(["newest 20", "newest 50", "older 50"]);
  });

  it.each([
    ["[TC-PDCOORD-416]", "waits for a session", false],
    ["[TC-PDCOORD-426]", "changed, as the server says,", true],
  ])("%s shows what the server has, whatever happened between two reads, where what %s is read again", async (_tc, _what, revs) => {
    let seed = 7;
    const random = (below: number): number => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % below;
    };
    // The fake server that says what changed takes longer: 1.9 s for 12 rounds.
    for (let round = 0; round < (revs ? 12 : 60); round += 1) {
      const { read, state, change, kept } = changing(old(1, 120), 1, revs);
      state.most = 30;
      state.now = 121;
      const thread = await opened(read, random(5));
      let id = 121;
      for (let step = 0; step < 25; step += 1) {
        for (let more = random(random(4) === 0 ? 70 : 3); more > 0; more -= 1) {
          // Some of one time, with ids in no order.
          const [one] = run(state.now, state.now);
          state.notes = [...state.notes, { ...one!, id: `${random(900) + 100}-${(id += 1)}` }];
          if (random(3) > 0) state.now += 1;
        }
        const waiting = state.notes.filter((one) => one.deliverable);
        const some = waiting[random(waiting.length || 1)];
        if (some && random(2)) change(some.id, { readAt: at(state.now), readBy: "session", deliverable: false });
        else if (some && random(3) === 0) state.notes = state.notes.filter((one) => one.id !== some.id);
        if (random(12) === 0) state.notes = state.notes.map((one) => (one.readAt ? one : { ...one, readAt: at(state.now), readBy: "person", deliverable: false }));
        if (random(6) === 0) state.now += random(600);
        // What only a server that says so lets a reader know: another text of a read note, a renamed end, a deletion.
        if (revs && random(4) === 0) {
          const any = state.notes[random(state.notes.length)]!;
          if (random(2)) change(any.id, { text: `other ${step}` });
          else state.notes = state.notes.filter((one) => one.id !== any.id);
        }
        if (revs && random(8) === 0) {
          const from = session("web-cart", { sessionKey: "$2", ended: true, endedAt: at(state.now) });
          state.notes = state.notes.map((one) => (random(3) ? { ...one, from } : one));
        }
        if (random(4) === 0) {
          state.fail = true;
          await (random(2) ? thread.refresh() : thread.readOlder());
          state.fail = false;
        }
        if (random(3) === 0) await thread.readOlder();
        await thread.refresh();
        const there = pagerOrder(state.notes.filter(kept));
        const shown = thread.notes;
        expect(shown.map((one) => one.id)).toEqual(there.slice(there.length - shown.length).map((one) => one.id));
        expect(shown.map((one) => one.readAt)).toEqual(there.slice(there.length - shown.length).map((one) => one.readAt));
        if (revs) {
          const says = ({ text, from, to }: SessionNote) => JSON.stringify([text, from, to]);
          expect((shown as SessionNote[]).map(says)).toEqual(there.slice(there.length - shown.length).map(says));
        }
        expect(shown.length === there.length || thread.hasOlder).toBe(true);
      }
    }
  });
  it("[TC-PDCOORD-426] asks for one small page when a note comes, also with one in each open page that waits to be read", async () => {
    const waiting = old(1, 300).map((one, index) => (index % 20 === 5 ? { ...one, readAt: null, readBy: null, deliverable: true } : one));
    const { read, state, change } = changing(waiting, 30, true);
    const thread = await opened(read, 9);
    state.asked = [];
    state.notes = [...state.notes, ...run(301, 301)];
    await thread.refresh();
    expect(state.asked).toEqual(["newest 20"]);
    // One of them was read: that one alone is read again.
    change("246", { readAt: at(900), readBy: "session", deliverable: false });
    state.asked = [];
    await thread.refresh();
    expect([state.asked.length, state.asked[0], thread.notes.find((one) => one.id === "246")?.readBy]).toEqual([2, "newest 20", "session"]);
  });

  it("[TC-PDCOORD-426] a sender that ended has ended on every note shown, by one small request at most", async () => {
    // The sender's last note is the 200th: the newest page says nothing of it.
    const { read, state } = changing([...old(1, 200), ...old(201, 300).map((one) => ({ ...one, from: DOCS }))], 30, true);
    const thread = await opened(read, 10);
    const ended = session("web-cart", { sessionKey: "$2", ended: true, endedAt: at(500) });
    state.notes = state.notes.map((one) => (one.from === DOCS ? one : { ...one, from: ended }));
    state.asked = [];
    await thread.refresh();
    expect(thread.notes.filter((one) => one.id <= "200").map((one) => one.from)).toEqual(Array.from({ length: 120 }, () => ended));
    expect(state.asked).toEqual(["newest 20", "older 1"]);
    state.asked = [];
    await thread.refresh();
    expect(state.asked).toEqual(["newest 20"]);
  });

  it("[TC-PDCOORD-426] takes the new text of a note read long ago, and lets go of those that went with their host", async () => {
    const { read, state, change } = changing(old(1, 300), 30, true);
    const thread = await opened(read, 9);
    change("150", { kind: "overlap", text: "src/b" });
    state.notes = state.notes.filter((one) => Number(one.id) % 7 !== 0);
    state.asked = [];
    await thread.refresh();
    expect(thread.notes.find((one) => one.id === "150")?.text).toBe("src/b");
    expect(ids(thread)).toEqual(state.notes.slice(-ids(thread).length).map((one) => one.id));
    expect([ids(thread)[0], state.asked.length]).toEqual(["101", 2]);
  });

  it("[TC-PDCOORD-426] asks on where more notes are shown than one answer speaks of", async () => {
    const { read, state, change } = changing(old(1, 300), 30, true);
    const thread = await opened(read, 9);
    state.most = 50;
    change("110", { text: "other" });
    await thread.refresh();
    expect([thread.notes.find((one) => one.id === "110")?.text, ids(thread).length]).toEqual(["other", 200]);
  });

  it("[TC-PDCOORD-426] keeps what it shows when the server it reads from starts to say what changed", async () => {
    const { read, state, change } = changing(old(1, 100));
    const thread = await opened(read);
    state.revs = true;
    change("030", { text: "other" });
    await thread.refresh();
    expect([ids(thread).length, thread.notes.find((one) => one.id === "030")?.text]).toEqual([100, "other"]);
    state.asked = [];
    await thread.refresh();
    expect(state.asked).toEqual(["newest 20"]);
  });
  const pagerOrder = (notes: SessionNote[]): SessionNote[] => [...notes].sort((a, b) => (`${a.createdAt} ${a.id}` < `${b.createdAt} ${b.id}` ? -1 : 1));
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
