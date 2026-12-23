import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { PERSONAL_NOTICE_KINDS } from "@pdmux/core";

import { tmux, native, NATIVE_1 } from "../claims/testing/claims-harness";
import { wellFormed } from "../common/text-cut";
import { fill, NOTICE_COPY } from "../notifications/notice-copy";
import { PersonalFeed } from "../notifications/personal-feed";
import { NOTE_CALL_AFTER_MS } from "./note-waiting";
import type { NoteSender } from "./session-notes.service";
import { HOST_A, ORG, callsHarness, closeCalls, doing, writer, type CallsHarness, type CallsProcess } from "./testing/note-calls-harness";
import { ref } from "./testing/notes-harness";

/** `note.waiting`: a note waits in a session that does nothing, and a person is told once. */

// Hundreds of beats against a real database: a slow machine needs more than the default 5 seconds.
setDefaultTimeout(30_000);

const open: CallsHarness[] = [];
afterEach(() => closeCalls(open));

const A3 = ref(HOST_A, "tmux", "$3");
const SECRET = "the note's own words";
const run: NoteSender = { kind: "run", key: "run:1", name: "nightly" };

/** `$3` is an idle CLI since `idleFor` before now, and the feed is read from the start. */
async function harness(): Promise<CallsHarness & { start: string; idle: number }> {
  const h = await callsHarness();
  open.push(h);
  const idle = h.clock.now;
  await h.beat(HOST_A, [doing(tmux("$3", "w3"), "idle", idle)]);
  return Object.assign(h, { start: h.feed.cursor, idle });
}

const items = (h: CallsHarness & { start: string }, on: CallsProcess = h) => on.feed.page(ORG, on === h ? h.start : `${on.feed.epoch}.0`).items;
/** Beats every 5 seconds for `ms`, as an agent sends them. */
async function beats(h: CallsHarness, ms: number, sessions: () => Parameters<CallsHarness["beat"]>[1], on?: CallsProcess): Promise<void> {
  for (let past = 0; past < ms; past += 5_000) {
    h.clock.now += 5_000;
    await h.beat(HOST_A, sessions(), on);
  }
}

describe("[TC-PDCOORD-177] a note that waits in an idle session calls a person once", () => {
  it("[TC-PDCOORD-177] after a minute, for a session's note and for a run's, in the feed and to the operator notifier", async () => {
    for (const from of [writer("w9"), run]) {
      const h = await harness();
      const idle = () => [doing(tmux("$3", "w3"), "idle", h.idle)];
      h.clock.now += 5_000;
      await h.notes.send(ORG, A3, from, SECRET);
      await beats(h, NOTE_CALL_AFTER_MS - 5_000, idle);
      expect(items(h)).toEqual([]);
      await beats(h, 5_000, idle);
      expect(items(h).map((item) => [item.kind, item.hostId, item.session?.key])).toEqual([["note.waiting", HOST_A, "$3"]]);
      expect(h.notified.map((request) => [request.event, request.severity])).toEqual([["note.waiting", "info"]]);
      await beats(h, 10 * 60_000, idle);
      expect(items(h)).toHaveLength(1);
      expect(h.notified).toHaveLength(1);
    }
  });

  it("[TC-PDCOORD-177] not for pdmux's overlap note, a person's own, or a session with notes off", async () => {
    const h = await harness();
    await h.notes.leaveOverlap(ORG, A3, "Two sessions claimed overlapping paths.", "shape", "session:other");
    await h.notes.send(ORG, A3, { kind: "person", key: "person:u1", name: "Pat" }, "from a person");
    await beats(h, 3 * 60_000, () => [doing(tmux("$3", "w3"), "idle", h.idle)]);
    expect(items(h)).toEqual([]);
    await h.notes.send(ORG, A3, writer("w9"), SECRET);
    await h.notes.setAccepting(ORG, A3, false);
    await beats(h, 3 * 60_000, () => [doing(tmux("$3", "w3"), "idle", h.idle)]);
    expect(items(h)).toEqual([]);
    expect(h.notified).toEqual([]);
  });

  it("[TC-PDCOORD-177] counts the minute from when the session went idle, and not while it works, asks, or its subagents do", async () => {
    const h = await harness();
    const since = h.clock.now;
    await h.notes.send(ORG, A3, writer("w9"), SECRET);
    for (const [state, extra] of [["busy", {}], ["waiting", {}], ["draft", {}], ["unknown", {}], ["idle", { background: { agents: 1, others: 0 } }]] as const) {
      await beats(h, 2 * 60_000, () => [doing(tmux("$3", "w3"), state, since, extra)]);
    }
    // An agent that says nothing of the session: it may be working.
    await beats(h, 2 * 60_000, () => [tmux("$3", "w3")]);
    expect(items(h)).toEqual([]);
    const idle = h.clock.now;
    await beats(h, NOTE_CALL_AFTER_MS - 5_000, () => [doing(tmux("$3", "w3"), "idle", idle, { background: { agents: 0, others: 2 } })]);
    expect(items(h)).toEqual([]);
    await beats(h, 5_000, () => [doing(tmux("$3", "w3"), "idle", idle, { background: { agents: 0, others: 2 } })]);
    expect(items(h)).toHaveLength(1);
  });

  it("[TC-PDCOORD-177] in a plain shell and in a native session too, and by the first beat where the agent gives no time", async () => {
    const h = await harness();
    const sessions = () => [doing(tmux("$3", "w3"), "shell", h.idle), { ...native(NATIVE_1), activity: { state: "idle", source: "screen", profile: "codex" } }];
    await h.beat(HOST_A, sessions());
    await h.notes.send(ORG, A3, writer("w9"), SECRET);
    await h.notes.send(ORG, ref(HOST_A, "native", NATIVE_1), writer("w9"), SECRET);
    await beats(h, NOTE_CALL_AFTER_MS - 5_000, sessions);
    expect(items(h)).toEqual([]);
    await beats(h, 5_000, sessions);
    expect(items(h).map((item) => item.session?.key).sort()).toEqual(["$3", NATIVE_1]);
  });
});

describe("[TC-PDCOORD-178] one note calls a person once, whatever restarts", () => {
  it("[TC-PDCOORD-178] a new process says nothing of a note already told, and tells a newer one", async () => {
    const h = await harness();
    const idle = () => [doing(tmux("$3", "w3"), "idle", h.idle)];
    await h.notes.send(ORG, A3, writer("w9"), SECRET);
    await beats(h, 2 * 60_000, idle);
    expect(items(h)).toHaveLength(1);
    const restarted = h.process();
    await beats(h, 5 * 60_000, idle, restarted);
    expect(items(h, restarted)).toEqual([]);
    expect(restarted.notified).toEqual([]);
    await h.notes.send(ORG, A3, writer("w8"), SECRET);
    await beats(h, 2 * 60_000, idle, restarted);
    expect(items(h, restarted).map((item) => item.text.en.title)).toEqual(["2 notes wait in w3 on build-01"]);
    expect(restarted.notified).toHaveLength(1);
  });

  it("[TC-PDCOORD-178] a newer note has a minute of its own, however long the one already told has waited", async () => {
    const h = await harness();
    const idle = () => [doing(tmux("$3", "w3"), "idle", h.idle)];
    await h.notes.send(ORG, A3, writer("w9"), SECRET);
    await beats(h, 5 * 60_000, idle);
    await h.notes.send(ORG, A3, writer("w8"), SECRET);
    await beats(h, NOTE_CALL_AFTER_MS - 5_000, idle);
    expect(h.notified).toHaveLength(1);
    await beats(h, 5_000, idle);
    expect(h.notified).toHaveLength(2);
  });

  it("[TC-PDCOORD-178] two processes that read the same beats tell it once between them", async () => {
    const h = await harness();
    const other = h.process();
    await h.notes.send(ORG, A3, writer("w9"), SECRET);
    h.clock.now += 2 * NOTE_CALL_AFTER_MS;
    const sessions = [doing(tmux("$3", "w3"), "idle", h.idle)];
    const host = { id: HOST_A, label: "build-01", organizationId: ORG, reportedAt: h.clock.now / 1000, receivedAt: h.clock.now };
    await Promise.all([h.waiting.noteHeartbeat(host, sessions), other.waiting.noteHeartbeat(host, sessions)]);
    expect([...h.notified, ...other.notified]).toHaveLength(1);
  });
});

describe("[TC-PDCOORD-179] a note that was read calls nobody, and takes back the notice it had", () => {
  it("[TC-PDCOORD-179] nothing is told when the session reads it or starts working within the minute", async () => {
    const h = await harness();
    const note = await h.notes.send(ORG, A3, writer("w9"), SECRET);
    await beats(h, 30_000, () => [doing(tmux("$3", "w3"), "idle", h.idle)]);
    await h.notes.ack(ORG, A3, [note.id], "session");
    await beats(h, 3 * 60_000, () => [doing(tmux("$3", "w3"), "idle", h.idle)]);
    await h.notes.send(ORG, A3, writer("w9"), SECRET);
    await beats(h, 30_000, () => [doing(tmux("$3", "w3"), "idle", h.idle)]);
    const working = h.clock.now;
    await beats(h, 3 * 60_000, () => [doing(tmux("$3", "w3"), "busy", working)]);
    expect(items(h)).toEqual([]);
    expect(h.notified).toEqual([]);
  });

  it("[TC-PDCOORD-179] after it was told: read, marked by a person, worked on, or ended, the feed gives its id as taken back", async () => {
    const ends: ((h: CallsHarness & { idle: number }) => Promise<Parameters<CallsHarness["beat"]>[1]>)[] = [
      async (h) => (await h.notes.ack(ORG, A3, (await h.noteRows()).map((row) => row.id), "session"), [doing(tmux("$3", "w3"), "idle", h.idle)]),
      async (h) => (await h.notes.ackAll(ORG, A3), [doing(tmux("$3", "w3"), "idle", h.idle)]),
      async (h) => [doing(tmux("$3", "w3"), "busy", h.clock.now)],
      async () => [],
    ];
    for (const end of ends) {
      const h = await harness();
      await h.notes.send(ORG, A3, writer("w9"), SECRET);
      await beats(h, 2 * 60_000, () => [doing(tmux("$3", "w3"), "idle", h.idle)]);
      const [item] = items(h);
      const read = h.feed.page(ORG, h.start);
      expect([item?.kind, read.withdrawn]).toEqual(["note.waiting", undefined]);
      const told: string[] = [];
      h.feed.addChannel({ deliver: () => undefined, withdraw: (scope, id) => told.push(`${scope} ${id}`) });
      h.clock.now += 5_000;
      await h.beat(HOST_A, await end(h));
      // A client that has the item closes it; one that comes later never gets it.
      expect(h.feed.page(ORG, read.cursor)).toMatchObject({ items: [], withdrawn: [item?.id] });
      expect(items(h)).toEqual([]);
      expect(told).toEqual([`${ORG} ${item?.id}`]);
      await beats(h, 3 * 60_000, () => [doing(tmux("$3", "w3"), "idle", h.idle)]);
      expect(items(h)).toEqual([]);
    }
  });

  it("[TC-PDCOORD-179] a newer note's notice replaces the one that stood, so one session has one", async () => {
    const h = await harness();
    const idle = () => [doing(tmux("$3", "w3"), "idle", h.idle)];
    await h.notes.send(ORG, A3, writer("w9"), SECRET);
    await beats(h, 2 * 60_000, idle);
    const [first] = items(h);
    await h.notes.send(ORG, A3, writer("w8"), SECRET);
    await beats(h, 2 * 60_000, idle);
    expect(items(h).map((item) => item.text.en.title)).toEqual(["2 notes wait in w3 on build-01"]);
    expect(h.feed.page(ORG, h.start).withdrawn).toEqual([first?.id ?? ""]);
  });

  it("[TC-PDCOORD-179] the feed keeps what it took back for each reader's own cursor, and nothing of an item it never had", () => {
    const feed = new PersonalFeed({ epoch: "e" });
    const add = (id: string) => feed.add(ORG, { id, kind: "note.waiting", hostId: null, hostName: null, session: null, url: "/terminals", text: { en: { title: "", body: "" }, ko: { title: "", body: "" } } });
    add("n1");
    const mid = feed.cursor;
    expect([feed.withdraw(ORG, "n1"), feed.withdraw(ORG, "n1"), feed.withdraw(ORG, "other"), feed.withdraw("org-b", "n1")]).toEqual([true, false, false, false]);
    expect(feed.page(ORG, mid)).toEqual({ items: [], cursor: feed.cursor, withdrawn: ["n1"] });
    expect(feed.page(ORG, feed.cursor)).toEqual({ items: [], cursor: feed.cursor });
    expect(feed.page("org-b", mid).withdrawn).toBeUndefined();
  });

  it("[TC-PDCOORD-179] an item taken back is gone from the feed while others stay in it", () => {
    const feed = new PersonalFeed({ epoch: "e" });
    const start = feed.cursor;
    for (const id of ["n1", "n2", "n3"]) feed.add(ORG, { id, kind: "note.waiting", hostId: null, hostName: null, session: null, url: "/terminals", text: { en: { title: "", body: "" }, ko: { title: "", body: "" } } });
    expect([feed.withdraw(ORG, "n2"), feed.withdraw(ORG, "n2")]).toEqual([true, false]);
    const page = feed.page(ORG, start);
    expect([page.items.map((item) => item.id), page.withdrawn]).toEqual([["n1", "n3"], ["n2"]]);
  });
});

describe("[TC-PDCOORD-180] the notice names the sessions and never says what the note says", () => {
  it("[TC-PDCOORD-180] the session, its host and the sender are in both languages; the text is nowhere", async () => {
    const h = await harness();
    await h.notes.send(ORG, A3, writer("w9"), SECRET);
    await beats(h, 2 * 60_000, () => [doing(tmux("$3", "w3"), "idle", h.idle)]);
    const [item] = items(h);
    expect(item?.text.en).toEqual({
      title: "A note waits in w3 on build-01",
      body: "The session w3 on build-01 has an unread note. From: w9 (build-02). It may stay unread until somebody types there.",
    });
    const names = { session: "w3", host: "build-01", sender: "w9 (build-02)" };
    const { title, message } = NOTICE_COPY.ko.note.waiting;
    expect(item?.text.ko).toEqual({ title: fill(title, names), body: fill(message, names) });
    for (const name of Object.values(names)) expect(item?.text.ko.body).toContain(name);
    expect(JSON.stringify([item, h.notified])).not.toContain(SECRET);
  });

  it("[TC-PDCOORD-180] a name is one line of plain text, never a placeholder, and is cut between characters", async () => {
    const h = await harness();
    const long = `${"a".repeat(79)}\u{1F4C1}b`;
    await h.notes.send(ORG, A3, { kind: "session", key: "session:x", name: long }, SECRET);
    const named = { ...tmux("$3"), name: "{host} \u202Eevil\u0007 <b>" };
    await beats(h, 2 * 60_000, () => [doing(named, "idle", h.idle)]);
    const [item] = items(h);
    expect(item?.text.en.title).toBe("A note waits in {host} evil <b> on build-01");
    expect(item?.text.en.body).toContain(`From: ${"a".repeat(79)}\u{1F4C1}….`);
    const body = item?.text.en.body ?? "";
    expect(wellFormed(body)).toBe(body);
  });
});

describe("[TC-PDCOORD-181] a waiting note is not something a person must answer", () => {
  it("[TC-PDCOORD-181] it comes as its own kind, and not as a session that waits or an approval, which the count reads", async () => {
    const h = await harness();
    await h.notes.send(ORG, A3, writer("w9"), SECRET);
    await beats(h, 2 * 60_000, () => [doing(tmux("$3", "w3"), "idle", h.idle)]);
    expect(items(h).map((item) => item.kind)).toEqual(["note.waiting"]);
    expect(h.notified.map((request) => request.event)).toEqual(["note.waiting"]);
  });
});

describe("[TC-PDCOORD-182] a device can choose this kind, and a click can find the session", () => {
  it("[TC-PDCOORD-182] the item has a kind of its own and the session's key, host and name", async () => {
    const h = await harness();
    await h.notes.send(ORG, A3, writer("w9"), SECRET);
    await beats(h, 2 * 60_000, () => [doing(tmux("$3", "w3"), "idle", h.idle)]);
    const [item] = items(h);
    expect(PERSONAL_NOTICE_KINDS).toContain("note.waiting");
    expect(item).toMatchObject({ kind: "note.waiting", hostId: HOST_A, hostName: "build-01", session: { key: "$3", name: "w3", program: "claude" }, url: "/terminals" });
  });
});
