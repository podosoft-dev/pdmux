import { afterEach, describe, expect, it } from "bun:test";

import { HOST_A, HOST_B, HOST_X, NATIVE_1, native, ORG, OTHER_ORG, tmux } from "../claims/testing/claims-harness";
import { AppException } from "../common/app-exception";
import { Host } from "../hosts/host.entity";
import { fill, NOTICE_COPY } from "../notifications/notice-copy";
import { EXCHANGE_PAGE, EXCHANGE_REVS, EXCHANGES_PAGE, type ExchangeEnd, type ExchangeNote } from "./note-exchange";
import { SessionNote } from "./session-note.entity";
import type { NoteSender, NoteSessionRef } from "./session-notes.service";
import { notesHarness, ref, type NotesHarness } from "./testing/notes-harness";

/** What people read of the notes sessions exchanged (`note-exchange.ts`), over SQLite. PostgreSQL: `integration/workflow-postgres.spec.ts`. */

const open: NotesHarness[] = [];
afterEach(async () => {
  for (const harness of open.splice(0)) await harness.close();
});

const A3 = ref(HOST_A, "tmux", "$3");
const A4 = ref(HOST_A, "tmux", "$4");
const AN = ref(HOST_A, "native", NATIVE_1);
const B5 = ref(HOST_B, "tmux", "$5");
const PAT: NoteSender = { kind: "person", key: "person:u1", name: "Pat" };

interface World extends NotesHarness {
  /** One session leaves another a note, a second after the last. */
  say(from: NoteSessionRef, to: NoteSessionRef, text: string, organizationId?: string): Promise<string>;
  beat(hostId: string, sessions: ReturnType<typeof tmux>[]): Promise<void>;
}

async function world(): Promise<World> {
  const h = await notesHarness(30);
  open.push(h);
  const made: World = Object.assign(h, {
    async say(from: NoteSessionRef, to: NoteSessionRef, text: string, organizationId = ORG) {
      h.clock.now += 1000;
      return (await h.notes.send(organizationId, to, await h.notes.sessionSender(organizationId, from), text)).id;
    },
    async beat(hostId: string, sessions: ReturnType<typeof tmux>[]) {
      h.clock.now += 1000;
      await h.report(hostId, sessions);
      await h.notes.noteHeartbeat(hostId, sessions);
    },
  });
  await made.report(HOST_A, [tmux("$3", "billing"), tmux("$4", "search"), native(NATIVE_1, "docs")]);
  await made.report(HOST_B, [tmux("$5", "deploy")]);
  return made;
}

const nameOf = (end: ExchangeEnd): string => (end.kind === "session" && end.hidden ? "?" : end.name);
const line = (note: ExchangeNote): string => `${nameOf(note.from)} > ${nameOf(note.to)}: ${note.text}`;

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppException) return error.code;
    throw error;
  }
  return "ok";
}

describe("[TC-PDCOORD-125] a session's exchange is what it received and what it sent, in one order", () => {
  it("[TC-PDCOORD-125] gives each note its direction, the other end's name and host, and its time, newest first", async () => {
    const h = await world();
    await h.say(A3, B5, "are you on src/api?");
    await h.say(B5, A3, "yes, until noon");
    await h.say(A4, B5, "not billing's");
    h.clock.now += 1000;
    await h.notes.send(ORG, A3, PAT, "please wait");
    const page = await h.notes.exchange(ORG, A3);
    expect(page.notes.map((note) => [note.direction, line(note)])).toEqual([
      ["received", "Pat > billing: please wait"],
      ["received", "deploy > billing: yes, until noon"],
      ["sent", "billing > deploy: are you on src/api?"],
    ]);
    expect(page).toMatchObject({ next: null, retentionDays: 30 });
    const [, reply] = page.notes;
    expect(reply?.from).toEqual({ kind: "session", hidden: false, key: expect.any(String), hostId: HOST_B, hostLabel: "build-02", backend: "tmux", sessionKey: "$5", name: "deploy", ended: false, endedAt: null });
    expect(reply?.to).toEqual({ kind: "session", hidden: false, key: expect.any(String), hostId: HOST_A, hostLabel: "build-01", backend: "tmux", sessionKey: "$3", name: "billing", ended: false, endedAt: null });
    expect(reply).toMatchObject({ kind: "text", readAt: null, deliverable: true, createdAt: new Date(h.clock.now - 2000).toISOString() });
  });

  it("[TC-PDCOORD-125] a native session and a tmux session are told apart, and a note to itself is one line", async () => {
    const h = await world();
    await h.say(AN, A3, "from the native one");
    await h.say(A3, A3, "to myself");
    expect((await h.notes.exchange(ORG, AN)).notes.map((note) => [note.direction, line(note)])).toEqual([["sent", "docs > billing: from the native one"]]);
    expect((await h.notes.exchange(ORG, A3)).notes.map((note) => [note.direction, note.text])).toEqual([["received", "to myself"], ["received", "from the native one"]]);
  });

  it("[TC-PDCOORD-125] a renamed session is called by its new name where it received, and a sender by the name it had", async () => {
    const h = await world();
    await h.say(B5, A3, "before");
    await h.say(A3, B5, "before");
    await h.beat(HOST_A, [tmux("$3", "invoices"), tmux("$4", "search"), native(NATIVE_1, "docs")]);
    expect((await h.notes.exchange(ORG, A3)).notes.map(line)).toEqual(["billing > deploy: before", "deploy > invoices: before"]);
  });
});

describe("[TC-PDCOORD-126] the organization's exchanges are grouped by their two ends, the latest first", () => {
  it("[TC-PDCOORD-126] puts both directions in one entry, with the last note and the counts", async () => {
    const h = await world();
    await h.say(A3, B5, "one");
    await h.say(B5, A3, "two");
    await h.say(A4, A3, "other pair");
    await h.say(A3, B5, "three");
    await h.notes.ack(ORG, A3, [(await h.notes.list(ORG, A3)).notes[0]?.id ?? ""]);
    h.clock.now += 1000;
    await h.notes.send(ORG, A4, PAT, "from a person");
    await h.notes.leaveOverlap(ORG, B5, "billing overlaps you", "shape", "session:x");
    const { exchanges, next, retentionDays } = await h.notes.exchanges(ORG);
    expect(exchanges.map((entry) => [line(entry.last), entry.notes, entry.unread]).sort()).toEqual([
      ["Pat > search: from a person", 1, 1],
      ["billing > deploy: three", 3, 2],
      ["pdmux > deploy: billing overlaps you", 1, 1],
      ["search > billing: other pair", 1, 1],
    ].sort());
    expect(exchanges.slice(2).map((entry) => entry.last.text)).toEqual(["three", "other pair"]);
    expect([next, retentionDays]).toEqual([null, 30]);
  });

  it("[TC-PDCOORD-126] a search finds a note's words or a session's name, and an entry keeps its whole count", async () => {
    const h = await world();
    await h.say(A3, B5, "Rebase src/API first");
    await h.say(B5, A3, "done");
    await h.say(A4, AN, "100% of a_b, not a\\b");
    const found = async (q: string): Promise<string[]> => (await h.notes.exchanges(ORG, { q })).exchanges.map((entry) => `${entry.last.text} (${entry.notes})`);
    expect(await found("rebase SRC")).toEqual(["done (2)"]);
    expect(await found("billing")).toEqual(["done (2)"]);
    expect(await found("  DOCS ")).toEqual(["100% of a_b, not a\\b (1)"]);
    expect(await found("nothing like it")).toEqual([]);
    expect(await found("   ")).toHaveLength(2);
    // `%`, `_` and the escape are letters, and a quote ends nothing.
    expect(await found("%")).toEqual(["100% of a_b, not a\\b (1)"]);
    expect(await found("a_b")).toEqual(["100% of a_b, not a\\b (1)"]);
    expect(await found("d_ne")).toEqual([]);
    expect(await found("a\\b")).toEqual(["100% of a_b, not a\\b (1)"]);
    expect(await found("' OR '1'='1")).toEqual([]);
    // The name a session has now, after a rename.
    await h.beat(HOST_A, [tmux("$3", "invoices"), tmux("$4", "search"), native(NATIVE_1, "docs")]);
    expect(await found("invoices")).toEqual(["done (2)"]);
  });

  it("[TC-PDCOORD-126] the next session with a tmux id starts an entry of its own", async () => {
    const h = await world();
    await h.say(A3, B5, "from the first");
    await h.beat(HOST_A, [tmux("$4", "search")]);
    await h.beat(HOST_A, [tmux("$3", "second"), tmux("$4", "search")]);
    await h.say(A3, B5, "from the second");
    const { exchanges } = await h.notes.exchanges(ORG);
    expect(exchanges.map((entry) => [line(entry.last), entry.notes])).toEqual([["second > deploy: from the second", 1], ["billing > deploy: from the first", 1]]);
  });
});

describe("[TC-PDCOORD-127] a sent note says whether and when it was read, and looking marks nothing", () => {
  it("[TC-PDCOORD-127] gives readAt once the receiving session read it, and leaves every other note unread however often a person looks", async () => {
    const h = await world();
    const read = await h.say(A3, B5, "read");
    await h.say(A3, B5, "not read");
    h.clock.now += 60_000;
    await h.notes.ack(ORG, B5, [read]);
    const readAt = new Date(h.clock.now).toISOString();
    h.clock.now += 60_000;
    const before = await h.noteRows();
    for (let look = 0; look < 2; look++) {
      expect((await h.notes.exchange(ORG, A3)).notes.map((note) => [note.text, note.readAt])).toEqual([["not read", null], ["read", readAt]]);
      await h.notes.exchange(ORG, B5);
      await h.notes.exchanges(ORG, { q: "read" });
    }
    expect(await h.noteRows()).toEqual(before);
    expect((await h.notes.list(ORG, B5)).unread).toBe(1);
  });

  it("[TC-PDCOORD-127] tells a session that read its note from a person who marked it read, and an older row says neither", async () => {
    const h = await world();
    const [bySession, byPerson, older] = [await h.say(A3, B5, "session"), await h.say(A3, B5, "person"), await h.say(A3, B5, "older")];
    await h.notes.ack(ORG, B5, [bySession], "session");
    await h.notes.ack(ORG, B5, [byPerson]);
    // Read before the server kept who did.
    await h.db.getRepository(SessionNote).update({ id: older }, { readAt: new Date(h.clock.now) });
    await h.say(A3, B5, "all");
    const marks = async (): Promise<[string, boolean, string | null][]> =>
      (await h.notes.exchange(ORG, A3)).notes.map((note) => [note.text, note.readAt !== null, note.readBy]);
    expect(await marks()).toEqual([["all", false, null], ["older", true, null], ["person", true, "person"], ["session", true, "session"]]);
    // "Mark all read" is a person's, and changes none of the earlier marks.
    expect(await h.notes.ackAll(ORG, B5)).toBe(1);
    expect(await marks()).toEqual([["all", true, "person"], ["older", true, null], ["person", true, "person"], ["session", true, "session"]]);
    expect((await h.notes.exchanges(ORG)).exchanges[0]?.last.readBy).toBe("person");
  });

  it("[TC-PDCOORD-127] an overlap note that is new again is read by nobody yet", async () => {
    const h = await world();
    await h.notes.leaveOverlap(ORG, A3, "v1", "shape:1", "session:x");
    await h.notes.ackAll(ORG, A3);
    h.clock.now += 10 * 60_000;
    await h.notes.leaveOverlap(ORG, A3, "v2", "shape:2", "session:x");
    expect((await h.notes.exchange(ORG, A3)).notes.map((note) => [note.text, note.readAt, note.readBy])).toEqual([["v2", null, null]]);
  });

  it("[TC-PDCOORD-127] a note that was never read says so after its delivery is over, and is no longer unread", async () => {
    const h = await world();
    await h.say(A3, B5, "too late");
    h.clock.now += 2 * 24 * 60 * 60 * 1000;
    expect((await h.notes.exchange(ORG, A3)).notes.map((note) => [note.readAt, note.deliverable])).toEqual([[null, false]]);
    expect((await h.notes.exchanges(ORG)).exchanges.map((entry) => [entry.notes, entry.unread])).toEqual([[1, 0]]);
  });
});

describe("[TC-PDCOORD-128] only notes with an end the reader can see, and nothing about the other end", () => {
  const HIDDEN: ExchangeEnd = { kind: "session", hidden: true };

  /** `deploy` on HOST_B wrote to `billing`, then its host moved to the other organization. */
  async function moved(): Promise<World> {
    const h = await world();
    await h.say(B5, A3, "from deploy");
    await h.say(A3, B5, "to deploy");
    await h.db.getRepository(Host).update({ id: HOST_B }, { organizationId: OTHER_ORG });
    return h;
  }

  it("[TC-PDCOORD-128] an end on a host outside the organization is a session one cannot see: no name, host or id", async () => {
    const h = await moved();
    const page = await h.notes.exchange(ORG, A3);
    expect(page.notes.map((note) => [note.text, note.direction, note.from.kind === "session" && note.from.hidden, note.to.kind === "session" && note.to.hidden])).toEqual([
      ["to deploy", "sent", false, true], ["from deploy", "received", true, false],
    ]);
    expect(page.notes[1]?.from).toEqual(HIDDEN);
    expect(page.notes[0]?.to).toEqual(HIDDEN);
    const all = JSON.stringify([page, await h.notes.exchanges(ORG)]);
    for (const secret of [HOST_B, "build-02", "$5"]) expect(all).not.toContain(secret);
    expect(all.replaceAll("from deploy", "").replaceAll("to deploy", "")).not.toContain("deploy");
  });

  it("[TC-PDCOORD-128] the hidden end's name finds nothing, and its sessions are one end, not several", async () => {
    const h = await world();
    await h.beat(HOST_B, [tmux("$5", "deploy"), tmux("$6", "secret-launch")]);
    await h.say(B5, A3, "first");
    await h.say(ref(HOST_B, "tmux", "$6"), A3, "second");
    await h.say(A3, ref(HOST_B, "tmux", "$6"), "third");
    expect((await h.notes.exchanges(ORG, { q: "secret-launch" })).exchanges).toHaveLength(1);
    expect((await h.notes.exchanges(ORG)).exchanges).toHaveLength(2);
    await h.db.getRepository(Host).update({ id: HOST_B }, { organizationId: OTHER_ORG });
    expect((await h.notes.exchanges(ORG, { q: "secret-launch" })).exchanges).toEqual([]);
    expect((await h.notes.exchanges(ORG, { q: "build-02" })).exchanges).toEqual([]);
    expect((await h.notes.exchanges(ORG)).exchanges.map((entry) => [entry.last.text, entry.notes])).toEqual([["third", 3]]);
  });

  it("[TC-PDCOORD-128] the other organization reads none of it, though it has the host now, and its own notes stay its own", async () => {
    const h = await moved();
    await h.report(HOST_X, [tmux("$1", "theirs")]);
    await h.say(ref(HOST_X, "tmux", "$1"), ref(HOST_X, "tmux", "$1"), "their own", OTHER_ORG);
    expect((await h.notes.exchanges(OTHER_ORG)).exchanges.map((entry) => entry.last.text)).toEqual(["their own"]);
    expect((await h.notes.exchange(OTHER_ORG, B5)).notes).toEqual([]);
    expect((await h.notes.exchanges(ORG, { q: "their own" })).exchanges).toEqual([]);
    // A session of a host one cannot see is not asked about, as on every other note route.
    expect(await code(h.notes.exchange(ORG, B5))).toBe("HOST_NOT_FOUND");
    expect(await code(h.notes.exchange(OTHER_ORG, A3))).toBe("HOST_NOT_FOUND");
  });

  it("[TC-PDCOORD-128] a note with both ends on hosts outside the organization is not given at all", async () => {
    const h = await moved();
    await h.db.getRepository(Host).update({ id: HOST_A }, { organizationId: OTHER_ORG });
    expect((await h.notes.exchanges(ORG)).exchanges).toEqual([]);
    expect((await h.notes.exchanges(OTHER_ORG)).exchanges).toEqual([]);
  });
});

describe("[TC-PDCOORD-426] a reader with older pages open is told which of their notes changed", () => {
  /** The `rev` of every note of the whole exchange, and what the newest page of one note says of those under it. */
  async function told(h: World) {
    const all = await h.notes.exchange(ORG, A3);
    const page = await h.notes.exchange(ORG, A3, { limit: 1, since: new Date(all.notes.at(-1)!.createdAt) });
    expect(page.revs).toBe(all.notes.slice(1).map((note) => note.rev).join(""));
    expect(page.revsNext).toBeNull();
    return new Map(all.notes.map((note) => [note.text, [note.rev.slice(0, 6), note.rev.slice(6, 11), note.rev.slice(11)] as const]));
  }

  it("[TC-PDCOORD-426] a note's own part changes with its text and its reading, and the part of its ends with an end that ended", async () => {
    const h = await world();
    const first = await h.say(B5, A3, "first");
    await h.say(B5, A3, "second");
    await h.say(A4, A3, "third");
    const before = await told(h);
    for (const parts of before.values()) expect(parts.map((part) => part.length)).toEqual([6, 5, 5]);
    expect(new Set([...before.values()].map(([name]) => name)).size).toBe(3);
    expect(await told(h)).toEqual(before);

    await h.notes.ack(ORG, A3, [first]);
    const read = await told(h);
    expect([read.get("first")![1] === before.get("first")![1], read.get("first")![2] === before.get("first")![2]]).toEqual([false, true]);
    expect(read.get("second")).toEqual(before.get("second")!);

    await h.beat(HOST_B, [tmux("$9", "other")]);
    const ended = await told(h);
    // Both of that session, alike; not the one of another.
    expect(ended.get("first")![2]).toBe(ended.get("second")![2]);
    expect(ended.get("second")![2]).not.toBe(before.get("second")![2]);
    expect(ended.get("second")![1]).toBe(before.get("second")![1]);
    expect(ended.get("third")).toEqual(before.get("third")!);

    await h.db.getRepository(SessionNote).update({ id: first }, { text: "first, later" });
    const words = await told(h);
    expect([words.get("first, later")![0], words.get("first, later")![1] === read.get("first")![1]]).toEqual([read.get("first")![0], false]);
  });

  it("[TC-PDCOORD-426] says nothing of a note under the page that is older than asked, or without being asked", async () => {
    const h = await world();
    for (const text of ["1", "2", "3", "4"]) await h.say(B5, A3, text);
    const { notes } = await h.notes.exchange(ORG, A3);
    expect((await h.notes.exchange(ORG, A3, { limit: 2, since: new Date(notes[2]!.createdAt) })).revs).toBe(notes[2]!.rev);
    expect((await h.notes.exchange(ORG, A3, { limit: 2, since: new Date(notes[0]!.createdAt) })).revs).toBe("");
    expect((await h.notes.exchange(ORG, A3, { limit: 2 })).revs).toBeUndefined();
  });

  it("[TC-PDCOORD-426] speaks of a limited number in one answer, and goes on from there without a gap", async () => {
    const h = await world();
    const sender = await h.notes.sessionSender(ORG, B5);
    const total = EXCHANGE_REVS + 20;
    const rows = Array.from({ length: total }, (_, index) => ({
      organizationId: ORG, ...A3, senderKind: "session" as const, senderKey: sender.key, senderName: sender.name, senderSessionName: "deploy",
      kind: "text" as const, text: `n${index}`, createdAt: new Date(h.clock.now - index * 1000), readAt: null, expiresAt: new Date(h.clock.now + 60_000),
    }));
    for (let start = 0; start < total; start += 100) await h.db.getRepository(SessionNote).insert(rows.slice(start, start + 100));
    // Not from the rows: an insert writes into them.
    const since = new Date(h.clock.now - (total - 1) * 1000);
    const first = await h.notes.exchange(ORG, A3, { limit: 1, since });
    expect(first.revs).toHaveLength(EXCHANGE_REVS * 16);
    const rest = await h.notes.exchange(ORG, A3, { limit: 1, since, cursor: first.revsNext! });
    const all = [...first.notes.map((note) => note.rev), first.revs, ...rest.notes.map((note) => note.rev), rest.revs].join("");
    expect([all.length, new Set(all.match(/.{16}/gu)).size, rest.revsNext]).toEqual([total * 16, total, null]);
  });
});

describe("[TC-PDCOORD-131] a page holds a fixed number and the next one goes on from it", () => {
  it("[TC-PDCOORD-131] reads a long exchange to its end, each note once, notes of one time included", async () => {
    const h = await world();
    const sender = await h.notes.sessionSender(ORG, B5);
    const total = EXCHANGE_PAGE * 2 + 3;
    await h.db.getRepository(SessionNote).insert(Array.from({ length: total }, (_, index) => ({
      organizationId: ORG, ...A3, senderKind: "session" as const, senderKey: sender.key, senderName: sender.name, senderSessionName: "deploy",
      // Three notes to a time, so pages end inside one.
      kind: "text" as const, text: `n${index}`, createdAt: new Date(h.clock.now - Math.floor(index / 3) * 1000), readAt: null, expiresAt: new Date(h.clock.now + 60_000),
    })));
    const seen: string[] = [];
    const sizes: number[] = [];
    let cursor: string | undefined;
    do {
      const page = await h.notes.exchange(ORG, A3, cursor === undefined ? {} : { cursor });
      sizes.push(page.notes.length);
      seen.push(...page.notes.map((note) => note.text));
      cursor = page.next ?? undefined;
    } while (cursor !== undefined);
    expect(sizes).toEqual([EXCHANGE_PAGE, EXCHANGE_PAGE, 3]);
    expect(new Set(seen).size).toBe(total);
  });

  it("[TC-PDCOORD-131] pages the organization's exchanges the same way, with a search too", async () => {
    const h = await world();
    const total = EXCHANGES_PAGE + 2;
    await h.db.getRepository(SessionNote).insert(Array.from({ length: total * 2 }, (_, index) => ({
      organizationId: ORG, ...A3, senderKind: "person" as const, senderKey: `person:u${index % total}`, senderName: `person ${index % total}`,
      kind: "text" as const, text: `n${index}`, createdAt: new Date(h.clock.now - index * 1000), readAt: null, expiresAt: new Date(h.clock.now + 60_000),
    })));
    for (const q of [undefined, "person"]) {
      const first = await h.notes.exchanges(ORG, q === undefined ? {} : { q });
      expect(first.exchanges).toHaveLength(EXCHANGES_PAGE);
      const second = await h.notes.exchanges(ORG, { ...(q === undefined ? {} : { q }), cursor: first.next ?? "" });
      expect(second.exchanges).toHaveLength(2);
      expect(second.next).toBeNull();
      const all = [...first.exchanges, ...second.exchanges];
      expect(all.map((entry) => entry.last.text)).toEqual(Array.from({ length: total }, (_, index) => `n${index}`));
      expect(all.every((entry) => entry.notes === 2)).toBe(true);
    }
  });

  it("[TC-PDCOORD-131] says how long notes are kept, also when there are none, and refuses a cursor it did not give", async () => {
    const h = await world();
    expect(await h.notes.exchange(ORG, A3)).toEqual({ notes: [], next: null, retentionDays: 30, endedAt: null, asOf: new Date(h.clock.now).toISOString() });
    h.retention.days = 0;
    expect(await h.notes.exchanges(ORG)).toEqual({ exchanges: [], next: null, retentionDays: 0 });
    for (const cursor of ["", "x", Buffer.from("1.2").toString("base64url"), Buffer.from(`1.${HOST_A}' OR 1=1`).toString("base64url")]) {
      expect([cursor, await code(h.notes.exchange(ORG, A3, { cursor })), await code(h.notes.exchanges(ORG, { cursor }))]).toEqual([cursor, "INVALID_CURSOR", "INVALID_CURSOR"]);
    }
  });
});

describe("[TC-PDCOORD-133] a note outlives the session that sent it, under the name it had", () => {
  it("[TC-PDCOORD-133] a note from before the session names were kept says the sender's without the host it was stored with, and the receiver's key", async () => {
    const h = await world();
    const id = await h.say(B5, A3, "from an older server");
    const rows = h.db.getRepository(SessionNote);
    expect((await rows.findOneByOrFail({ id })).senderName).toBe("deploy (build-02)");
    await rows.update({ id }, { sessionName: null, senderSessionName: null });
    const ends = async (): Promise<unknown[]> => (await h.notes.exchange(ORG, A3)).notes.map(({ from, to }) => [nameOf(from), nameOf(to)]);
    expect(await ends()).toEqual([["deploy", "$3"]]);
    // The host's next report names the receiver.
    await h.beat(HOST_A, [tmux("$3", "billing"), tmux("$4", "search"), native(NATIVE_1, "docs")]);
    expect(await ends()).toEqual([["deploy", "billing"]]);
  });

  it("[TC-PDCOORD-133] a sender whose host was removed keeps its name, without a host, and is found by it", async () => {
    const h = await world();
    await h.say(B5, A3, "from a host that is gone");
    await h.db.getRepository(Host).delete({ id: HOST_B });
    const [note] = (await h.notes.exchange(ORG, A3)).notes;
    expect(note?.from).toEqual({ kind: "session", hidden: false, key: expect.any(String), hostId: null, hostLabel: null, backend: null, sessionKey: null, name: "deploy", ended: true, endedAt: null });
    expect((await h.notes.exchanges(ORG, { q: "deploy" })).exchanges.map((entry) => entry.last.from)).toEqual([note!.from]);
  });

  it("[TC-PDCOORD-133] the receiver's exchange keeps the sender's name and says when it ended, and the next session with its id is another", async () => {
    const h = await world();
    await h.say(B5, A3, "from deploy");
    await h.beat(HOST_B, []);
    const endedAt = new Date(h.clock.now).toISOString();
    await h.beat(HOST_B, [tmux("$5", "someone else")]);
    await h.say(B5, A3, "from someone else");
    const page = await h.notes.exchange(ORG, A3);
    expect(page.notes.map((note) => [line(note), note.from.kind === "session" && !note.from.hidden ? note.from.endedAt : "?", note.deliverable])).toEqual([
      ["someone else > billing: from someone else", null, true],
      ["deploy > billing: from deploy", endedAt, true],
    ]);
  });

  it("[TC-PDCOORD-133] the ended session's own exchange is read with the time it ended, both directions, and the running one's has none of it", async () => {
    const h = await world();
    await h.say(B5, A3, "sent");
    await h.say(A3, B5, "received");
    await h.beat(HOST_B, []);
    const endedAt = new Date(h.clock.now);
    await h.beat(HOST_B, [tmux("$5", "someone else")]);
    expect((await h.notes.exchange(ORG, B5)).notes).toEqual([]);
    expect((await h.notes.exchange(ORG, B5, { endedAt })).notes.map((note) => [note.direction, note.text, note.deliverable])).toEqual([["received", "received", false], ["sent", "sent", true]]);
  });

  it("[TC-PDCOORD-133] a report that cannot say a session ended marks none: the list at its cap, and tmux alone for a native session", async () => {
    const h = await world();
    await h.say(AN, B5, "native");
    await h.beat(HOST_A, [tmux("$3", "billing")]);
    const [note] = (await h.notes.exchange(ORG, B5)).notes;
    expect(note?.from.kind === "session" && !note.from.hidden && note.from.endedAt).toBeNull();
    await h.beat(HOST_A, [native("cccccccc-cccc-4ccc-8ccc-cccccccccccc")]);
    const [after] = (await h.notes.exchange(ORG, B5)).notes;
    expect(after?.from.kind === "session" && !after.from.hidden && after.from.endedAt).toBe(new Date(h.clock.now).toISOString());
  });
});

describe("[TC-PDCOORD-144] a reader stays with the session they opened, whoever has its tmux id now", () => {
  const iso = (time: number): string => new Date(time).toISOString();

  for (const ways of [["received", "sent"], ["received"], ["sent"]] as const) {
    it(`[TC-PDCOORD-144] with the notes it ${ways.join(" and ")}: those and when it ended, not the next one's, nor when that one ends too`, async () => {
      const h = await world();
      const texts = async (at?: Date): Promise<unknown[]> => {
        const page = await h.notes.exchange(ORG, B5, at ? { at } : {});
        return [page.endedAt, ...page.notes.map((note) => note.text)];
      };
      for (const way of ways) await (way === "sent" ? h.say(B5, A3, way) : h.say(A3, B5, way));
      const mine = [...ways].reverse();
      h.clock.now += 1000;
      const opened = new Date((await h.notes.exchange(ORG, B5)).asOf);
      expect([opened.getTime(), await texts(opened)]).toEqual([h.clock.now, [null, ...mine]]);
      await h.beat(HOST_B, []);
      const endedAt = iso(h.clock.now);
      await h.beat(HOST_B, [tmux("$5", "someone else")]);
      await h.say(A3, B5, "for someone else");
      await h.say(B5, A3, "from someone else");
      h.clock.now += 1000;
      const next = new Date(h.clock.now);
      for (let ended = 0; ended < 2; ended += 1) {
        expect(await texts(opened)).toEqual([endedAt, ...mine]);
        await h.beat(HOST_B, []);
      }
      // Who opened the next one has that one.
      expect((await texts(next)).slice(1)).toEqual(["from someone else", "for someone else"]);
      expect(await texts()).toEqual([null]);
    });
  }
});

describe("[TC-PDCOORD-145] an entry counts the notes of its two ends, whatever those are called", () => {
  const sam = (id: string, name = "Sam"): NoteSender => ({ kind: "person", key: `person:${id}`, name });
  const keyOf = (end: ExchangeEnd): string => (end.kind === "session" && end.hidden ? "hidden" : end.key);
  const pairOf = (note: ExchangeNote): string => [keyOf(note.from), keyOf(note.to)].sort().join(" ");
  /** Each entry's count beside the notes of the session that carry the same two keys. */
  const counts = async (h: World): Promise<[number, string[]][]> => {
    const all = (await h.notes.exchange(ORG, A3)).notes;
    return (await h.notes.exchanges(ORG)).exchanges.map((entry) => [entry.notes, all.filter((note) => pairOf(note) === pairOf(entry.last)).map((note) => note.text)]);
  };

  it("[TC-PDCOORD-145] a renamed sender is one, and two of one name are two: people, runs, and sessions whose hosts were removed", async () => {
    const h = await world();
    await h.beat(HOST_B, [tmux("$5", "deploy"), tmux("$6", "deploy")]);
    const send = async (from: NoteSender, text: string): Promise<void> => {
      h.clock.now += 1000;
      await h.notes.send(ORG, A3, from, text);
    };
    await send(sam("u1"), "p1");
    await send(sam("u2"), "p2");
    await send(sam("u1", "Samantha"), "p3");
    await send({ kind: "run", key: "run:r1", name: "Nightly" }, "r1");
    await send({ kind: "run", key: "run:r2", name: "Nightly" }, "r2");
    await h.say(B5, A3, "s1");
    await h.say(ref(HOST_B, "tmux", "$6"), A3, "s2");
    await h.say(A3, B5, "s3");
    await h.beat(HOST_B, [tmux("$5", "release"), tmux("$6", "deploy")]);
    await h.say(B5, A3, "s4");
    expect(await counts(h)).toEqual([[3, ["s4", "s3", "s1"]], [1, ["s2"]], [1, ["r2"]], [1, ["r1"]], [2, ["p3", "p1"]], [1, ["p2"]]]);
    // What its sessions received goes with the host; what they sent stays, and still as two senders.
    await h.db.getRepository(Host).delete({ id: HOST_B });
    expect((await counts(h)).slice(0, 2)).toEqual([[2, ["s4", "s1"]], [1, ["s2"]]]);
  });

  it("[TC-PDCOORD-145] the next session with a tmux id has another key, and a key gives no id and is another organization's own", async () => {
    const h = await world();
    await h.say(B5, A3, "first");
    await h.beat(HOST_B, []);
    await h.beat(HOST_B, [tmux("$5", "deploy")]);
    await h.say(B5, A3, "next");
    h.clock.now += 1000;
    await h.notes.send(ORG, A3, sam("u-of-sam"), "from Sam");
    await h.report(HOST_X, [tmux("$1", "theirs")]);
    await h.notes.send(OTHER_ORG, ref(HOST_X, "tmux", "$1"), sam("u-of-sam"), "there");
    const keys = (await h.notes.exchange(ORG, A3)).notes.map((note) => keyOf(note.from));
    expect(new Set(keys).size).toBe(3);
    expect(keys.every((key) => /^[0-9a-f]{32}$/.test(key))).toBe(true);
    expect((await h.notes.exchanges(OTHER_ORG)).exchanges.map((entry) => keyOf(entry.last.from))).not.toContain(keys[0]);
  });
});

describe("[TC-PDCOORD-142] pdmux's overlap notice reads in the reader's language, and a session receives what it did", () => {
  /** The notice `billing` on build-01 is left when `deploy` on build-02 claims paths in its claim. */
  const ENGLISH = "Two sessions claimed overlapping paths in acme/app: deploy on build-02 (PD-2) and billing on build-01 (PD-1). Overlapping: src/lib/** \u2194 src/**. A claim is only a signal; nothing was stopped.";
  const ko = NOTICE_COPY.ko.claim;
  const KOREAN = fill(ko.overlap.message, {
    repo: "acme/app", pairs: "src/lib/** \u2194 src/**",
    first: fill(ko.sideIssue, { session: "deploy", host: "build-02", issue: "PD-2" }), second: fill(ko.sideIssue, { session: "billing", host: "build-01", issue: "PD-1" }),
  });
  /** Words of the Korean sentence alone, right after the repository's name. */
  const PHRASE = /^acme\/app( .+?):/.exec(KOREAN)?.[1] ?? "";
  const KO = { locale: "ko" } as const;
  const EN = { locale: "en" } as const;

  const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));
  const row = async (h: World): Promise<SessionNote> => {
    const rows = (await h.noteRows()).filter((one) => one.kind === "overlap");
    expect(rows).toHaveLength(1);
    return rows[0]!;
  };
  const shown = async (h: World, language: { locale?: "en" | "ko" } = {}): Promise<string[]> => (await h.notes.exchange(ORG, A3, language)).notes.map((note) => note.text);
  const listed = async (h: World, language: { locale?: "en" | "ko" } = {}): Promise<string[]> => (await h.notes.exchanges(ORG, language)).exchanges.map((entry) => entry.last.text);
  const found = async (h: World, q: string, language: { locale?: "en" | "ko" }): Promise<number> => (await h.notes.exchanges(ORG, { q, ...language })).exchanges.length;

  async function overlapped(repo = "acme/app"): Promise<World> {
    const h = await world();
    await h.service.set(ORG, A3, { repo, issue: "PD-1", paths: ["src/**"], stage: "implement" });
    await h.service.set(ORG, B5, { repo, issue: "PD-2", paths: ["src/lib/**"], stage: "plan" });
    await settled();
    return h;
  }

  it("[TC-PDCOORD-142] a Korean screen reads it in Korean on both reads, every other reader as it is stored", async () => {
    const h = await overlapped();
    expect([await shown(h, KO), await listed(h, KO)]).toEqual([[KOREAN], [KOREAN]]);
    for (const language of [EN, {}]) expect([await shown(h, language), await listed(h, language)]).toEqual([[ENGLISH], [ENGLISH]]);
  });

  it("[TC-PDCOORD-142] the session receives the English sentence and nothing more, through its agent, the panel's old read and MCP's", async () => {
    const h = await overlapped();
    const view = { id: (await row(h)).id, from: { kind: "pdmux", name: "pdmux" }, kind: "overlap", text: ENGLISH, createdAt: new Date(h.clock.now).toISOString(), read: false };
    expect(await h.notes.list(ORG, A3)).toEqual({ notes: [view], unread: 1, newestAt: view.createdAt, more: 0 } as never);
    expect((await h.notes.read(ORG, A3)).notes).toEqual([view] as never);
  });

  it("[TC-PDCOORD-142] what a person, a session or a run wrote is the same on every screen", async () => {
    const h = await world();
    await h.say(B5, A3, "from deploy");
    h.clock.now += 1000;
    await h.notes.send(ORG, A3, PAT, "from Pat");
    for (const language of [KO, EN, {}]) expect(await shown(h, language)).toEqual(["from Pat", "from deploy"]);
  });

  it("[TC-PDCOORD-142] a notice from before this shows its stored sentence, and has both languages once the same overlap is said again", async () => {
    const h = await overlapped();
    const { id } = await row(h);
    await h.db.getRepository(SessionNote).update({ id }, { textKo: null });
    await h.notes.ackAll(ORG, A3);
    expect([await shown(h, KO), await listed(h, KO)]).toEqual([[ENGLISH], [ENGLISH]]);
    expect([await found(h, "claimed overlapping", KO), await found(h, PHRASE, KO)]).toEqual([1, 0]);
    const heard = h.notesPublished.length;
    await h.service.set(ORG, B5, { repo: "acme/app", issue: "PD-2", paths: ["src/lib/**"], stage: "implement" });
    await settled();
    expect([(await row(h)).id, await shown(h, KO), await shown(h, EN)]).toEqual([id, [KOREAN], [ENGLISH]]);
    // The session has read it, and its words did not change: only the screens read it again.
    expect([(await h.notes.list(ORG, A3)).unread, h.notesPublished.length]).toEqual([0, heard + 1]);
  });

  it("[TC-PDCOORD-142] updated in place, both languages follow: quietly, as a new overlap, and when there is no Korean", async () => {
    const h = await overlapped();
    const { id } = await row(h);
    const claim = async (issue: string, path: string): Promise<void> => {
      await h.service.set(ORG, B5, { repo: "acme/app", issue, paths: [path], stage: "plan" });
      await settled();
    };
    // The same overlap with another issue changes the words alone.
    await claim("PD-70", "src/lib/**");
    expect([await shown(h, KO), await shown(h, EN)]).toEqual([[KOREAN.replace("PD-2", "PD-70")], [ENGLISH.replace("PD-2", "PD-70")]]);
    // Ten minutes on, another overlap makes the note new again.
    h.clock.now += 10 * 60_000;
    await claim("PD-70", "src/web/**");
    expect((await row(h)).createdAt.getTime()).toBe(h.clock.now);
    for (const [language, words] of [[KO, KOREAN], [EN, ENGLISH]] as const) expect(await shown(h, language)).toEqual([words.replace("PD-2", "PD-70").replace("src/lib/**", "src/web/**")]);
    await h.notes.leaveOverlap(ORG, A3, "said in English alone", "overlap:other", `session:${HOST_B}/tmux/$5`);
    expect([(await row(h)).id, await shown(h, KO)]).toEqual([id, ["said in English alone"]]);
  });

  it("[TC-PDCOORD-142] a search finds the sentence on the screen and the stored one, and no words of a language that is not shown", async () => {
    const h = await overlapped("acme/a_b");
    const side = fill(ko.sideIssue, { session: "deploy", host: "build-02", issue: "PD-2" });
    expect([PHRASE.length > 10, ENGLISH.includes(PHRASE), ENGLISH.includes(side)]).toEqual([true, false, false]);
    for (const q of [PHRASE, side]) expect([q, await found(h, q, KO), await found(h, q, EN), await found(h, q, {})]).toEqual([q, 1, 0, 0]);
    for (const q of ["Claimed OVERLAPPING", "deploy on build-02"]) expect([q, await found(h, q, KO), await found(h, q, EN)]).toEqual([q, 1, 1]);
    // Typed signs are themselves in either sentence.
    for (const [q, hits] of [[`a_b${PHRASE}`, 1], [`axb${PHRASE}`, 0], [`${PHRASE.slice(0, 4)}%${PHRASE.slice(-4)}`, 0], ["acme_a", 0]] as const) expect([q, await found(h, q, KO)]).toEqual([q, hits]);
  });

  it("[TC-PDCOORD-142] an entry says whether its last note is the one found, by the stored sentence and by a name too", async () => {
    const h = await overlapped();
    const inLast = async (q: string, language: { locale?: "en" | "ko" } = KO): Promise<boolean[]> => (await h.notes.exchanges(ORG, { q, ...language })).exchanges.map((entry) => entry.foundInLast);
    for (const q of [PHRASE, "claimed overlapping", "billing"]) expect([q, await inLast(q)]).toEqual([q, [true]]);
    await h.notes.leaveOverlap(ORG, A3, "another one", "shape", "session:other");
    h.clock.now += 1000;
    await h.notes.leaveOverlap(ORG, A3, "the last one", "shape:2", "session:third");
    expect([await inLast("claimed overlapping"), await inLast("the last", EN), await inLast("billing")]).toEqual([[false], [true], [true]]);
    expect((await h.notes.exchanges(ORG)).exchanges.map((entry) => entry.foundInLast)).toEqual([true]);
  });

  it("[TC-PDCOORD-142] about a session one can no longer see, Korean says and finds what the stored sentence does, no more", async () => {
    const h = await overlapped();
    await h.db.getRepository(Host).update({ id: HOST_B }, { organizationId: OTHER_ORG });
    for (const name of ["deploy", "build-02", "PD-2", "$5", HOST_B]) {
      expect([name, (await shown(h, KO))[0]?.includes(name), await found(h, name, KO)]).toEqual([name, ENGLISH.includes(name), await found(h, name, EN)]);
    }
  });

  it("[TC-PDCOORD-142] when its length cuts a name out of the stored sentence, there is no Korean one to say the name", async () => {
    const long = (letter: string, length: number): string => letter.repeat(length);
    const h = await world();
    // Every name as long as it may be.
    await h.db.getRepository(Host).update({ id: HOST_B }, { label: long("h", 64) });
    await h.beat(HOST_A, [tmux("$3", `${long("r", 246)}-receiver`)]);
    await h.beat(HOST_B, [tmux("$5", long("s", 255))]);
    const claim = (ref: NoteSessionRef, issue: string, paths: string[]) => h.service.set(ORG, ref, { repo: long("a", 200), issue, paths, stage: "plan" });
    await claim(A3, long("i", 200), ["src/**"]);
    await claim(B5, long("j", 200), ["src/lib/**"]);
    await settled();
    const stored = (await row(h)).text;
    expect([[...stored].length, stored.includes("-receiver")]).toEqual([1000, false]);
    expect([await shown(h, KO), await found(h, `-receiver${ko.side.split("{session}")[1]}`, KO), (await row(h)).textKo]).toEqual([[stored], 0, null]);
  });

  it("[TC-PDCOORD-142] paths alone past the length leave both sentences, each cut on its own", async () => {
    const h = await world();
    const folder = (name: string): string => `${name}/${"deep/".repeat(50)}**`;
    for (const session of [A3, B5]) await h.service.set(ORG, session, { repo: "acme/app", paths: ["a", "b", "c"].map(folder), stage: "plan" });
    await settled();
    const sizes = [await shown(h, KO), await shown(h, EN)].map(([text = ""]) => [text.slice(0, 8), [...text].length]);
    expect(sizes).toEqual([["acme/app", 1000], ["Two sess", 1000]]);
  });

  it("[TC-PDCOORD-142] both sentences are cleaned alike: a path may hold what a screen acts on or a database refuses", async () => {
    const h = await world();
    // The escape and the mark that turns the text around go in the cleaner alone; the cut that follows it takes the other two.
    const odd = "a\u001b[31m\u202eb\u0000 \ud83d";
    await h.notes.leaveOverlap(ORG, A3, `${odd} overlaps`, "shape:odd", "session:odd", `${odd} in Korean`);
    const row = (await h.noteRows()).find((one) => one.text.endsWith("overlaps"));
    expect(row).toMatchObject({ text: "a[31mb \ufffd overlaps", textKo: "a[31mb \ufffd in Korean" });
  });

  it("[TC-PDCOORD-142] the Korean words go when the note's do", async () => {
    const h = await world();
    for (let index = 0; index < 11; index += 1) {
      h.clock.now += 1000;
      await h.notes.leaveOverlap(ORG, A3, `overlap ${index}`, `shape:${index}`, `session:o${index}`, `in Korean ${index}`);
    }
    // The oldest was pushed out and is kept for people, until the organization keeps none.
    expect((await shown(h, KO)).at(-1)).toBe("in Korean 0");
    h.retention.days = 0;
    await h.notes.sweep();
    expect((await h.noteRows()).filter((one) => one.text === "").map((one) => one.textKo)).toEqual([null]);
  });
});
