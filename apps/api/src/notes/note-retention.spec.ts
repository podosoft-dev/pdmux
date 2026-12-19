import { afterEach, describe, expect, it } from "bun:test";
import { NOTE_LIMITS } from "@pdmux/core";
import { getMetadataArgsStorage, type QueryRunner } from "typeorm";

import { HOST_A, HOST_B, HOST_X, ORG, OTHER_ORG, tmux } from "../claims/testing/claims-harness";
import { AppException } from "../common/app-exception";
import { Host } from "../hosts/host.entity";
import { KeepSessionNotes1797400600000 } from "../migrations/1797400600000-KeepSessionNotes";
import { SessionNote } from "./session-note.entity";
import { SessionNotesService, type NoteSender } from "./session-notes.service";
import { notesHarness, ref, type NotesHarness } from "./testing/notes-harness";

/**
 * A note's second life: what people keep for the organization's retention, and that nothing of it
 * reaches a session (`note-lifetime.ts`).
 */

const open: NotesHarness[] = [];
afterEach(async () => {
  for (const harness of open.splice(0)) await harness.close();
});

const DAY = 24 * 60 * 60 * 1000;
const A3 = ref(HOST_A, "tmux", "$3");
const A4 = ref(HOST_A, "tmux", "$4");
const B5 = ref(HOST_B, "tmux", "$5");
const person = (id: string): NoteSender => ({ kind: "person", key: `person:${id}`, name: id });
const program = (name: string): NoteSender => ({ kind: "session", key: `session:${name}`, name });
const ABOUT_B5 = `session:${HOST_B}/tmux/$5`;

async function harness(days = 30): Promise<NotesHarness> {
  const made = await notesHarness(days);
  open.push(made);
  await made.report(HOST_A, [tmux("$3", "w3"), tmux("$4", "w4")]);
  await made.report(HOST_B, [tmux("$5", "w5")]);
  return made;
}

/** The host's report, as the ingest stores it and then tells the notes. */
async function beat(h: NotesHarness, hostId: string, sessions: ReturnType<typeof tmux>[]): Promise<void> {
  await h.report(hostId, sessions);
  await h.notes.noteHeartbeat(hostId, sessions);
}

/** The texts people read: every session's exchange, the ended ones too. */
async function read(h: NotesHarness): Promise<string[]> {
  const texts = new Map<string, string>();
  for (const { last } of (await h.notes.exchanges(ORG)).exchanges) {
    const { to } = last;
    if (to.kind !== "session" || to.hidden || !to.hostId || !to.backend || !to.sessionKey) throw new Error("these notes are all to a session one sees");
    const page = await h.notes.exchange(ORG, ref(to.hostId, to.backend, to.sessionKey), to.endedAt ? { endedAt: new Date(to.endedAt) } : {});
    for (const note of page.notes) texts.set(note.id, note.text);
  }
  return [...texts.values()];
}

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppException) return error.code;
    throw error;
  }
  return "ok";
}

describe("[TC-PDCOORD-136] a note stays for people until the retention is over, whatever ended its delivery", () => {
  it("[TC-PDCOORD-136] a note a day old, one pushed out and one whose session ended all keep their text, and go thirty days after they were sent", async () => {
    const h = await harness();
    const start = h.clock.now;
    await h.notes.send(ORG, A3, person("pat"), "a day old");
    await h.notes.send(ORG, B5, person("pat"), "its session ends");
    // pdmux's eleventh note pushes out its first, which has no sender a limit counts.
    for (let index = 0; index <= NOTE_LIMITS.fromPdmux; index++) {
      h.clock.now += 1000;
      await h.notes.leaveOverlap(ORG, A4, `overlap ${index}`, `shape:${index}`, `session:other-${index}`);
    }
    for (let index = 0; index <= NOTE_LIMITS.perPerson; index++) {
      h.clock.now += 1000;
      await h.notes.send(ORG, A4, person("sam"), `sam ${index}`);
    }
    await beat(h, HOST_B, [tmux("$6", "w6")]);
    h.clock.now = start + NOTE_LIMITS.ttlSec * 1000 + 60_000;
    expect(await h.notes.sweep()).toBe(0);
    const all = [
      "a day old", "its session ends",
      ...Array.from({ length: NOTE_LIMITS.fromPdmux + 1 }, (_, index) => `overlap ${index}`),
      ...Array.from({ length: NOTE_LIMITS.perPerson + 1 }, (_, index) => `sam ${index}`),
    ];
    expect((await read(h)).sort()).toEqual([...all].sort());
    expect(await h.notes.counts(ORG)).toEqual([]);

    h.clock.now = start + 30 * DAY - 1;
    expect(await h.notes.sweep()).toBe(0);
    expect(await read(h)).toHaveLength(all.length);
    h.clock.now = start + 30 * DAY;
    expect(await h.notes.sweep()).toBe(2);
    expect(await read(h)).toHaveLength(all.length - 2);
    expect(h.notesPublished.at(-1)).toBe(ORG);
    h.clock.now = start + 31 * DAY;
    await h.notes.sweep();
    expect(await h.noteRows()).toEqual([]);
  });

  it("[TC-PDCOORD-136] a shorter retention takes effect at the next sweep, and only for notes whose delivery is over", async () => {
    const h = await harness();
    const start = h.clock.now;
    await h.notes.send(ORG, A3, person("pat"), "ten days old");
    h.clock.now = start + 8 * DAY;
    await h.notes.send(ORG, A3, person("pat"), "two days old");
    h.clock.now = start + 10 * DAY;
    await h.notes.send(ORG, A3, person("pat"), "now");
    expect(await h.notes.sweep()).toBe(0);
    h.retention.days = 7;
    expect(await h.notes.sweep()).toBe(1);
    expect((await h.noteRows()).map((row) => row.text)).toEqual(["two days old", "now"]);
    // 0: what a session can still receive is all that is left, and all that is read.
    h.retention.days = 0;
    expect(await read(h)).toEqual(["now"]);
    expect(await h.notes.sweep()).toBe(1);
    expect((await h.noteRows()).map((row) => row.text)).toEqual(["now"]);
    expect((await h.notes.list(ORG, A3)).notes.map((note) => note.text)).toEqual(["now"]);
  });

  it("[TC-PDCOORD-136] with 0, a note pushed out loses its text at once and its row goes with its sender's window", async () => {
    const h = await harness(0);
    for (let index = 0; index <= NOTE_LIMITS.perPerson; index++) await h.notes.send(ORG, A3, person("pat"), `n${index}`);
    const rows = await h.noteRows();
    expect(rows.filter((row) => row.text === "")).toHaveLength(1);
    expect(await read(h)).toHaveLength(NOTE_LIMITS.perPerson);
    // Turned on later, the retention brings nothing back, and does not keep the empty row either.
    h.retention.days = 30;
    expect(await read(h)).toHaveLength(NOTE_LIMITS.perPerson);
    h.clock.now += NOTE_LIMITS.windowSec * 1000;
    expect(await h.notes.sweep()).toBe(1);
    expect(await h.noteRows()).toHaveLength(NOTE_LIMITS.perPerson);
  });

  it("[TC-PDCOORD-136] turned to 0, the next sweep takes the text of a note pushed out, still counts it for its sender, and takes an ended session's at once", async () => {
    const h = await harness();
    for (let index = 0; index < NOTE_LIMITS.perSender; index++) await h.notes.send(ORG, A3, person("pat"), `n${index}`);
    await h.notes.send(ORG, B5, person("pat"), "its session ended");
    await beat(h, HOST_B, []);
    expect((await h.noteRows()).filter((row) => row.text !== "")).toHaveLength(NOTE_LIMITS.perSender + 1);
    h.retention.days = 0;
    expect(await h.notes.sweep()).toBe(1);
    expect((await h.noteRows()).filter((row) => row.text !== "")).toHaveLength(NOTE_LIMITS.perPerson);
    expect(await code(h.notes.send(ORG, A3, person("pat"), "eleven"))).toBe("NOTE_RATE_LIMITED");
  });

  it("[TC-PDCOORD-136] an overlap note rewritten in place stays one note", async () => {
    const h = await harness();
    for (let revision = 0; revision < 5; revision++) {
      await h.notes.leaveOverlap(ORG, A3, `w5 overlaps you, revision ${revision}`, `shape:${revision}`, ABOUT_B5);
      h.clock.now += NOTE_LIMITS.overlapUnreadSec * 1000;
    }
    expect(await read(h)).toEqual(["w5 overlaps you, revision 4"]);
    expect(await h.noteRows()).toHaveLength(1);
  });

  it("[TC-PDCOORD-136] tells the screens when a note runs out, though its row stays", async () => {
    const h = await harness();
    await h.notes.send(ORG, A3, person("pat"), "unread");
    await h.notes.sweep();
    const heard = h.notesPublished.length;
    h.clock.now += NOTE_LIMITS.ttlSec * 1000;
    expect(await h.notes.sweep()).toBe(0);
    expect(h.notesPublished.slice(heard)).toEqual([ORG]);
    h.clock.now += 60_000;
    await h.notes.sweep();
    expect(h.notesPublished.slice(heard)).toEqual([ORG]);
  });

  it("[TC-PDCOORD-136] each organization's own retention decides its notes", async () => {
    const h = await harness();
    await h.report(HOST_X, [tmux("$1")]);
    await h.notes.send(ORG, A3, person("pat"), "kept");
    await h.notes.send(OTHER_ORG, ref(HOST_X, "tmux", "$1"), person("kim"), "theirs");
    h.clock.now += 2 * DAY;
    const own = h.db.getRepository(SessionNote);
    const asked: string[] = [];
    const service = new SessionNotesService(own, null as never, null as never, { publishNotesChanged: () => undefined }, async (scope) => (asked.push(scope), scope === ORG ? 30 : 1), () => h.clock.now);
    expect(await service.sweep()).toBe(1);
    expect((await h.noteRows()).map((row) => row.text)).toEqual(["kept"]);
    expect(asked.sort()).toEqual([ORG, OTHER_ORG]);
  });
});

describe("[TC-PDCOORD-137] a kept note never reaches a session, nor the next one with its tmux id", () => {
  /** A session that held one of everything, ended; the next session of its host has the same tmux id. */
  async function reused(): Promise<{ h: NotesHarness; old: string[] }> {
    const h = await harness();
    for (let index = 0; index < NOTE_LIMITS.perSender; index++) await h.notes.send(ORG, A3, program("busy"), `busy ${index}`);
    for (let index = 0; index < NOTE_LIMITS.fromPeople; index++) await h.notes.send(ORG, A3, person(`u${index}`), `u${index}`);
    await h.notes.leaveOverlap(ORG, A3, "w5 overlaps you", "shape:same", ABOUT_B5);
    const old = (await h.noteRows()).map((row) => row.id);
    expect((await h.notes.list(ORG, A3)).unread).toBe(21);
    await beat(h, HOST_A, [tmux("$4", "w4")]);
    await beat(h, HOST_A, [tmux("$3", "the next one"), tmux("$4", "w4")]);
    expect(await h.noteRows()).toHaveLength(21);
    return { h, old };
  }

  it("[TC-PDCOORD-137] the next session lists, counts and marks none of them", async () => {
    const { h, old } = await reused();
    expect(await h.notes.list(ORG, A3)).toEqual({ notes: [], unread: 0, more: 0 });
    expect(await h.notes.list(ORG, A3, { unreadOnly: true })).toEqual({ notes: [], unread: 0, more: 0 });
    expect(await h.notes.list(ORG, A3, { limit: 0 })).toEqual({ notes: [], unread: 0, more: 0 });
    expect(await h.notes.read(ORG, A3, { newest: true })).toEqual({ notes: [], unread: 0, more: 0, accepting: true });
    expect(await h.notes.counts(ORG)).toEqual([]);
    expect(await h.notes.ack(ORG, A3, old)).toBe(0);
    expect(await h.notes.ackAll(ORG, A3)).toBe(0);
    expect((await h.noteRows()).every((row) => row.readAt === null)).toBe(true);
  });

  it("[TC-PDCOORD-137] they take none of its rooms, none of a sender's limit, and no overlap note's place", async () => {
    const { h } = await reused();
    // The sender was at its limit for the earlier session, a minute ago.
    for (let index = 0; index < NOTE_LIMITS.perSender; index++) await h.notes.send(ORG, A3, program("busy"), `again ${index}`);
    expect(await code(h.notes.send(ORG, A3, program("busy"), "eleven"))).toBe("NOTE_RATE_LIMITED");
    // Ten people filled the earlier session's room.
    expect(await code(h.notes.send(ORG, A3, person("newcomer"), "hello"))).toBe("ok");
    // The same overlap, in the same words: a new note for a new session.
    await h.notes.leaveOverlap(ORG, A3, "w5 overlaps you", "shape:same", ABOUT_B5);
    const listed = await h.notes.list(ORG, A3);
    expect(listed.unread).toBe(NOTE_LIMITS.perSender + 2);
    expect(listed.notes.filter((note) => note.kind === "overlap").map((note) => note.read)).toEqual([false]);
    expect(await h.noteRows()).toHaveLength(21 + NOTE_LIMITS.perSender + 2);
  });

  it("[TC-PDCOORD-137] a note a day old or pushed out leaves the running session's list, counts and rooms, as without a retention", async () => {
    const h = await harness();
    for (let index = 0; index <= NOTE_LIMITS.perPerson; index++) {
      h.clock.now += 1000;
      await h.notes.send(ORG, A3, person("pat"), `n${index}`);
    }
    expect((await h.notes.list(ORG, A3)).notes.map((note) => note.text)).toEqual(["n1", "n2", "n3"]);
    expect(await h.notes.counts(ORG)).toEqual([{ ...A3, unread: 3, muted: false }]);
    await h.notes.leaveOverlap(ORG, A3, "w5 overlaps you", "shape:same", ABOUT_B5);
    h.clock.now += NOTE_LIMITS.ttlSec * 1000;
    expect(await h.notes.list(ORG, A3)).toEqual({ notes: [], unread: 0, more: 0 });
    expect(await h.notes.ackAll(ORG, A3)).toBe(0);
    // The overlap note that ran out holds the dedupe index no longer, whether or not the sweep has come by.
    await h.notes.leaveOverlap(ORG, A3, "w5 overlaps you", "shape:same", ABOUT_B5);
    expect((await h.notes.list(ORG, A3)).notes.map((note) => note.text)).toEqual(["w5 overlaps you"]);
    for (let index = 0; index < NOTE_LIMITS.fromPeople; index++) expect(await code(h.notes.send(ORG, A3, person(`u${index}`), "room"))).toBe("ok");
    expect(await h.noteRows()).toHaveLength(NOTE_LIMITS.perPerson + 1 + 2 + NOTE_LIMITS.fromPeople);
  });

  it("[TC-PDCOORD-137] a note pushed out after the session printed it is still marked read by that session", async () => {
    const h = await harness();
    const first = await h.notes.send(ORG, A3, person("pat"), "printed, then pushed out");
    for (let index = 0; index < NOTE_LIMITS.perPerson; index++) {
      h.clock.now += 1000;
      await h.notes.send(ORG, A3, person("pat"), `n${index}`);
    }
    expect((await h.notes.list(ORG, A3)).notes.map((note) => note.id)).not.toContain(first.id);
    expect(await h.notes.ack(ORG, A3, [first.id])).toBe(1);
  });
});

describe("[TC-PDCOORD-138] a host that goes takes the notes its sessions received, whatever the retention", () => {
  async function exchanged(): Promise<NotesHarness> {
    const h = await harness();
    await h.notes.send(ORG, B5, await h.notes.sessionSender(ORG, A3), "to the host that goes");
    await h.notes.send(ORG, B5, person("pat"), "its session ended first");
    await h.notes.send(ORG, A3, await h.notes.sessionSender(ORG, B5), "from the host that goes");
    await beat(h, HOST_B, []);
    expect(await h.noteRows()).toHaveLength(3);
    return h;
  }

  it("[TC-PDCOORD-138] removed: its notes go with the row, and what its sessions sent stays with the receiver", async () => {
    const h = await exchanged();
    await h.db.getRepository(Host).delete({ id: HOST_B });
    expect((await h.noteRows()).map((row) => row.text)).toEqual(["from the host that goes"]);
  });

  it("[TC-PDCOORD-138] moved out of the organization: the same, at once", async () => {
    const h = await exchanged();
    await h.db.getRepository(Host).update({ id: HOST_B }, { organizationId: OTHER_ORG });
    await h.notes.hostLeft(HOST_B, ORG);
    expect((await h.noteRows()).map((row) => row.text)).toEqual(["from the host that goes"]);
  });

  it("[TC-PDCOORD-138] a note that landed while the host moved goes at the next sweep", async () => {
    const h = await exchanged();
    await h.db.getRepository(Host).update({ id: HOST_B }, { organizationId: OTHER_ORG });
    expect(await h.notes.sweep()).toBe(2);
    expect((await h.noteRows()).map((row) => row.text)).toEqual(["from the host that goes"]);
  });
});

describe("[TC-PDCOORD-139] the migration that keeps notes adds to the table and changes no note's life", () => {
  it("[TC-PDCOORD-139] adds nullable columns and the entity's indexes and check, writes no row, and takes out on the way down what it added", async () => {
    const queries: string[] = [];
    const runner = { query: (sql: string): Promise<unknown[]> => (queries.push(sql.replace(/\s+/g, " ").trim()), Promise.resolve([])) } as unknown as QueryRunner;
    await new KeepSessionNotes1797400600000().up(runner);
    const added = [...queries.join("\n").matchAll(/ADD COLUMN "(\w+)" ([\w()]+)(,|$)/gm)].map((match) => match[1] ?? "");
    expect(added).toEqual(["sessionName", "sessionEndedAt", "senderSessionName", "senderEndedAt", "senderUnreported", "readBy", "textKo"]);
    expect(queries.join("\n")).not.toMatch(/NOT NULL,|DEFAULT/);
    // No row is marked ended, read or expired.
    expect(queries.filter((sql) => /^(UPDATE|DELETE|INSERT)/.test(sql))).toEqual([]);
    const indexes = getMetadataArgsStorage().indices.filter((index) => index.target === SessionNote);
    for (const sql of queries.filter((entry) => entry.startsWith("CREATE INDEX"))) {
      const declared = indexes.find((index) => sql.startsWith(`CREATE INDEX "${index.name}" `));
      expect([sql, declared?.where ?? null]).toEqual([sql, / WHERE (.+)$/.exec(sql)?.[1] ?? null]);
    }
    queries.length = 0;
    await new KeepSessionNotes1797400600000().down(runner);
    const dropped = [...queries.join("\n").matchAll(/DROP COLUMN "(\w+)"/g)].map((match) => match[1] ?? "");
    expect(dropped.sort()).toEqual([...added].sort());
    expect(queries.some((sql) => /^(UPDATE|DELETE)/.test(sql))).toBe(false);
  });
});
