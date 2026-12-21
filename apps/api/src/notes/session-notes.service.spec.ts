import { afterEach, describe, expect, it } from "bun:test";
import { NOTE_LIMITS } from "@pdmux/core";
import { getMetadataArgsStorage, type QueryRunner } from "typeorm";

import { AppException } from "../common/app-exception";
import { HEARTBEAT_SESSIONS_MAX } from "../automation/off-life";
import { HOST_A, HOST_B, HOST_X, NATIVE_1, native, ORG, OTHER_ORG, tmux } from "../claims/testing/claims-harness";
import { AddSessionNotes1792860000000 } from "../migrations/1792860000000-AddSessionNotes";
import { KeepSessionNotes1797400600000 } from "../migrations/1797400600000-KeepSessionNotes";
import { WakeOnSessionNotes1797400900000 } from "../migrations/1797400900000-WakeOnSessionNotes";
import { AutomatedInputByDefault1797401000000 } from "../migrations/1797401000000-AutomatedInputByDefault";
import { KeepNoteSessionTimes1797402100000 } from "../migrations/1797402100000-KeepNoteSessionTimes";
import { SessionNote, SessionNoteMute } from "./session-note.entity";
import type { NoteSender } from "./session-notes.service";
import { notesHarness, ref, type NotesHarness } from "./testing/notes-harness";

const open: NotesHarness[] = [];
afterEach(async () => {
  for (const harness of open.splice(0)) await harness.close();
});

async function harness(): Promise<NotesHarness> {
  const made = await notesHarness();
  open.push(made);
  await made.report(HOST_A, [tmux("$3", "w3"), tmux("$4", "w4"), native(NATIVE_1, "agent")]);
  await made.report(HOST_B, [tmux("$5", "w5")]);
  return made;
}

const A3 = ref(HOST_A, "tmux", "$3");
const A4 = ref(HOST_A, "tmux", "$4");
const AN = ref(HOST_A, "native", NATIVE_1);
const B5 = ref(HOST_B, "tmux", "$5");
const person: NoteSender = { kind: "person", key: "person:u1", name: "Pat" };
const fromA4: NoteSender = { kind: "session", key: "session:a4", name: "w4 (build-01)" };

async function refusal(promise: Promise<unknown>): Promise<{ code: string; status: number; message: string }> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppException) return { code: error.code, status: error.statusCode, message: error.message };
    throw error;
  }
  throw new Error("expected a refusal");
}

/** The notes a session holds now: a note pushed out stays a while as a hidden row the limit counts. */
async function liveRows(h: NotesHarness): Promise<SessionNote[]> {
  return (await h.noteRows()).filter((row) => row.expiresAt.getTime() > h.clock.now);
}

const someone = (index: number | string): NoteSender => ({ kind: "person", key: `person:u${index}`, name: `u${index}` });
const program = (name: string): NoteSender => ({ kind: "session", key: `session:${name}`, name });

/** The claims service leaves its overlap note without waiting for it. */
async function settled(): Promise<void> {
  for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setTimeout(resolve, 5));
}

describe("[TC-PDCOORD-064] the migration builds the tables the entities declare", () => {
  it("[TC-PDCOORD-064] creates every declared index and check, keeps no column for more than the note, and drops both tables on the way down", async () => {
    const queries: string[] = [];
    const runner = { query: (sql: string): Promise<unknown[]> => (queries.push(sql), Promise.resolve([])), hasTable: async () => false } as unknown as QueryRunner;
    await new AddSessionNotes1792860000000().up(runner);
    const first = queries.join("\n");
    // What a later migration adds to the table is the entity's too.
    await new KeepSessionNotes1797400600000().up(runner);
    await new WakeOnSessionNotes1797400900000().up(runner);
    await new AutomatedInputByDefault1797401000000().up(runner);
    await new KeepNoteSessionTimes1797402100000().up(runner);
    const sql = queries.join("\n");
    const added = (table: string): string[] => [...queries.filter((query) => query.includes(`ALTER TABLE "${table}"`)).join("\n").matchAll(/ADD COLUMN "(\w+)"/g)].map((match) => match[1] ?? "");
    const created = [...sql.matchAll(/CREATE (?:UNIQUE )?INDEX "([^"]+)"/g)].map((match) => match[1] ?? "").sort();
    const declared = getMetadataArgsStorage().indices.filter((index) => index.target === SessionNote).map((index) => index.name ?? "").sort();
    expect(created).toEqual(declared);
    expect(getMetadataArgsStorage().indices.find((index) => index.name === "IDX_session_notes_dedupe")?.unique).toBe(true);
    expect(sql).toContain('CREATE UNIQUE INDEX "IDX_session_notes_dedupe"');
    const checks = getMetadataArgsStorage().checks.filter((check) => check.target === SessionNote).map((check) => check.name).sort();
    expect(checks).toEqual(["CHK_session_notes_kind", "CHK_session_notes_read_by", "CHK_session_notes_sender"]);
    for (const name of checks) expect(sql).toContain(`CONSTRAINT "${name}" CHECK`);
    expect(sql).toMatch(/CONSTRAINT "FK_session_notes_host" FOREIGN KEY \("hostId"\) REFERENCES "hosts"\("id"\) ON DELETE CASCADE/);
    expect(sql).toMatch(/CONSTRAINT "FK_session_note_mutes_host" FOREIGN KEY \("hostId"\) REFERENCES "hosts"\("id"\) ON DELETE CASCADE/);
    const columns = [...first.matchAll(/^\s+"(\w+)" /gm)].map((match) => match[1]);
    expect(columns).toEqual([
      "id", "organizationId", "hostId", "backend", "sessionKey", "senderKind", "senderKey", "senderName", "kind", "text", "dedupeKey", "createdAt", "readAt", "expiresAt",
      "hostId", "backend", "sessionKey", "organizationId", "createdAt",
    ]);
    // The entity's columns are the migration's, so SQLite (built from the entity) and PostgreSQL agree.
    for (const [target, from, to, later] of [[SessionNote, 0, 14, added("session_notes")], [SessionNoteMute, 14, 19, added("session_note_mutes")]] as const) {
      const entity = getMetadataArgsStorage().columns.filter((column) => column.target === target).map((column) => column.propertyName).sort();
      expect(entity).toEqual([...columns.slice(from, to).map(String), ...later].sort());
    }
    queries.length = 0;
    await new AddSessionNotes1792860000000().down(runner);
    expect(queries).toEqual(['DROP TABLE "session_note_mutes"', 'DROP TABLE "session_notes"']);
  });
});

describe("[TC-PDCOORD-065] a note is left for a running session of the organization, after its text is cleaned", () => {
  it("[TC-PDCOORD-065] keeps the cleaned text, the sender and a day's life", async () => {
    const h = await harness();
    const note = await h.notes.send(ORG, A3, person, "\u001b[31mrebase first\u001b[0m\r\n");
    expect(note).toMatchObject({ from: { kind: "person", name: "Pat" }, kind: "text", text: "[31mrebase first[0m", read: false });
    const [row] = await h.noteRows();
    expect(row?.expiresAt.getTime()).toBe(h.clock.now + NOTE_LIMITS.ttlSec * 1000);
    expect(row).toMatchObject({ organizationId: ORG, hostId: HOST_A, backend: "tmux", sessionKey: "$3", senderKind: "person", senderKey: "person:u1" });
    expect(h.notesPublished).toEqual([ORG]);
    // A sender's name is cleaned and cut like a note's text.
    await h.notes.send(ORG, A4, { kind: "session", key: "session:x", name: `\u001b]0;x\u0007${"\u{1f600}".repeat(300)}` }, "hi");
    const named = (await h.noteRows()).find((entry) => entry.sessionKey === "$4");
    expect(named?.senderName).toBe(`]0;x${"\u{1f600}".repeat(251)}`);
  });

  it("[TC-PDCOORD-065] refuses a session the host does not report, a host of another organization, and text the rules refuse", async () => {
    const h = await harness();
    expect(await refusal(h.notes.send(ORG, ref(HOST_A, "tmux", "$9"), person, "x"))).toMatchObject({ code: "NOTE_SESSION_NOT_FOUND", status: 404 });
    // A tmux id is not a native session: the backend is part of the name.
    expect((await refusal(h.notes.send(ORG, ref(HOST_A, "native", "$3"), person, "x"))).code).toBe("NOTE_SESSION_NOT_FOUND");
    await h.report(HOST_X, [tmux("$3")]);
    expect((await refusal(h.notes.send(ORG, ref(HOST_X, "tmux", "$3"), person, "x"))).code).toBe("HOST_NOT_FOUND");
    expect((await refusal(h.notes.send(ORG, A3, person, "\u001b\u0007 \n"))).code).toBe("NOTE_EMPTY");
    expect((await refusal(h.notes.send(ORG, A3, person, "\u{1f600}".repeat(1001)))).code).toBe("NOTE_TOO_LONG");
    expect(await h.noteRows()).toEqual([]);
    await h.notes.send(ORG, A3, person, "x");
    await h.notes.send(ORG, AN, person, "native too");
    expect(await h.noteRows()).toHaveLength(2);
  });

  it("[TC-PDCOORD-065] never puts the note's text in a refusal", async () => {
    const h = await harness();
    const secret = "the-deploy-key-is-in-vault";
    for (let index = 0; index < NOTE_LIMITS.perSender; index++) await h.notes.send(ORG, A3, fromA4, `${secret} ${index}`);
    const refusals = [
      await refusal(h.notes.send(ORG, A3, fromA4, secret)),
      await refusal(h.notes.send(ORG, ref(HOST_A, "tmux", "$9"), fromA4, secret)),
      await refusal(h.notes.send(ORG, A3, fromA4, `${secret}\n`.repeat(21))),
    ];
    expect(refusals.map((entry) => entry.code)).toEqual(["NOTE_RATE_LIMITED", "NOTE_SESSION_NOT_FOUND", "NOTE_TOO_MANY_LINES"]);
    expect(JSON.stringify(refusals)).not.toContain(secret);
  });
});

describe("[TC-PDCOORD-066] one sender leaves a session at most ten notes in ten minutes", () => {
  it("[TC-PDCOORD-066] refuses the eleventh, lets another sender and another session through, and again once the window passed", async () => {
    const h = await harness();
    for (let index = 0; index < NOTE_LIMITS.perSender; index++) await h.notes.send(ORG, A3, fromA4, `n${index}`);
    expect(await refusal(h.notes.send(ORG, A3, fromA4, "eleven"))).toMatchObject({ code: "NOTE_RATE_LIMITED", status: 429 });
    await h.notes.send(ORG, A3, person, "a person is another sender");
    await h.notes.send(ORG, B5, fromA4, "another session");
    h.clock.now += NOTE_LIMITS.windowSec * 1000 - 1;
    expect((await refusal(h.notes.send(ORG, A3, fromA4, "not yet"))).code).toBe("NOTE_RATE_LIMITED");
    h.clock.now += 1;
    await h.notes.send(ORG, A3, fromA4, "the window passed");
    // pdmux's own notes are not refused by the window; pdmux keeps its newest ten, as any sender does ([TC-PDCOORD-088]).
    for (let index = 0; index < NOTE_LIMITS.perSender + 1; index++) {
      h.clock.now += 1000;
      await h.notes.send(ORG, B5, { kind: "pdmux", key: null, name: "pdmux" }, `p${index}`);
    }
    expect((await h.noteRows()).filter((row) => row.senderKind === "pdmux").map((row) => row.text)).toEqual(Array.from({ length: NOTE_LIMITS.perSender }, (_, index) => `p${index + 1}`));
  });
});

describe("[TC-PDCOORD-087] the limit holds when one sender sends in parallel", () => {
  it("[TC-PDCOORD-087] takes exactly ten of thirty parallel sends, refuses the rest by the limit, and the next sender still gets through", async () => {
    const h = await harness();
    const outcomes = await Promise.allSettled(Array.from({ length: 30 }, (_, index) => h.notes.send(ORG, A3, fromA4, `p${index} \u{1f600}`)));
    const accepted = outcomes.filter((outcome) => outcome.status === "fulfilled");
    const refused = outcomes.flatMap((outcome) => (outcome.status === "rejected" && outcome.reason instanceof AppException ? [outcome.reason.code] : []));
    expect(accepted).toHaveLength(NOTE_LIMITS.perSender);
    expect(refused).toEqual(Array.from({ length: 30 - NOTE_LIMITS.perSender }, () => "NOTE_RATE_LIMITED"));
    expect((await h.noteRows()).filter((row) => row.senderKey === fromA4.key)).toHaveLength(NOTE_LIMITS.perSender);
    // A refusal does not hold up the next send to the session.
    await h.notes.send(ORG, A3, person, "after the refusals");
    // Parallel senders to one session all get through, and none of them is lost.
    await Promise.all(Array.from({ length: 5 }, (_, index) => h.notes.send(ORG, A3, { kind: "session", key: `session:p${index}`, name: `p${index}` }, `from p${index}`)));
    expect((await h.noteRows()).filter((row) => row.sessionKey === "$3")).toHaveLength(NOTE_LIMITS.perSender + 6);
  });
});

describe("[TC-PDCOORD-088] one sender keeps at most ten of a session's notes, so it cannot push out the others", () => {
  it("[TC-PDCOORD-088] a sender's next note past ten removes its own oldest, and every other sender's notes stay", async () => {
    const h = await harness();
    for (let index = 0; index < 4; index++) {
      h.clock.now += 1000;
      await h.notes.send(ORG, A3, { kind: "session", key: `session:o${index}`, name: `o${index}` }, `other ${index}`);
    }
    h.clock.now += 1000;
    await h.notes.send(ORG, A3, { kind: "pdmux", key: null, name: "pdmux" }, "overlap");
    // An hour of the most a sender may send: six windows of ten.
    for (let window = 0; window < 6; window++) {
      for (let index = 0; index < NOTE_LIMITS.perSender; index++) {
        h.clock.now += 1000;
        await h.notes.send(ORG, A3, fromA4, `w${window}n${index}`);
      }
      h.clock.now += NOTE_LIMITS.windowSec * 1000;
    }
    const rows = (await liveRows(h)).filter((row) => row.sessionKey === "$3");
    expect(rows.filter((row) => row.senderKey === fromA4.key).map((row) => row.text)).toEqual(Array.from({ length: NOTE_LIMITS.perSender }, (_, index) => `w5n${index}`));
    expect(rows.filter((row) => row.senderKey !== fromA4.key).map((row) => row.text)).toEqual(["other 0", "other 1", "other 2", "other 3", "overlap"]);
    // pdmux is one sender too: its eleventh note removes its own first.
    for (let index = 0; index < NOTE_LIMITS.perSender; index++) {
      h.clock.now += 1000;
      await h.notes.send(ORG, A3, { kind: "pdmux", key: null, name: "pdmux" }, `pdmux ${index}`);
    }
    const after = (await liveRows(h)).filter((row) => row.sessionKey === "$3");
    expect(after.filter((row) => row.senderKind === "pdmux").map((row) => row.text)).toEqual(Array.from({ length: NOTE_LIMITS.perSender }, (_, index) => `pdmux ${index}`));
    expect(after.filter((row) => row.senderKey?.startsWith("session:o")).map((row) => row.text)).toEqual(["other 0", "other 1", "other 2", "other 3"]);
  });
});

describe("[TC-PDCOORD-067] a session keeps at most fifty notes: thirty from sessions and runs, ten from people, ten from pdmux", () => {
  it("[TC-PDCOORD-067] drops the oldest of each kind past its room, and only that session's", async () => {
    const h = await harness();
    expect(NOTE_LIMITS.fromPrograms + NOTE_LIMITS.fromPeople + NOTE_LIMITS.fromPdmux).toBe(NOTE_LIMITS.live);
    await h.notes.send(ORG, B5, person, "elsewhere");
    for (let index = 0; index < NOTE_LIMITS.fromPrograms + 2; index++) {
      h.clock.now += 1000;
      const kind = index % 2 === 0 ? "session" : "run";
      await h.notes.send(ORG, A3, { kind, key: `${kind}:s${index}`, name: `s${index}` }, `n${index}`);
    }
    for (let index = 0; index < NOTE_LIMITS.fromPeople; index++) {
      h.clock.now += 1000;
      await h.notes.send(ORG, A3, someone(index), `u${index}`);
    }
    for (let index = 0; index < NOTE_LIMITS.fromPdmux + 1; index++) {
      h.clock.now += 1000;
      await h.notes.leaveOverlap(ORG, A3, `overlap ${index}`, `overlap:${index}`, `session:o${index}`);
    }
    const kept = (await liveRows(h)).filter((row) => row.sessionKey === "$3");
    expect(kept).toHaveLength(NOTE_LIMITS.live);
    const programs = kept.filter((row) => row.senderKind === "session" || row.senderKind === "run").map((row) => row.text);
    expect(programs).toEqual(Array.from({ length: NOTE_LIMITS.fromPrograms }, (_, index) => `n${index + 2}`));
    expect(kept.filter((row) => row.senderKind === "person")).toHaveLength(NOTE_LIMITS.fromPeople);
    expect(kept.filter((row) => row.senderKind === "pdmux").map((row) => row.text)).toEqual(Array.from({ length: NOTE_LIMITS.fromPdmux }, (_, index) => `overlap ${index + 1}`));
    expect((await h.noteRows()).filter((row) => row.sessionKey === "$5").map((row) => row.text)).toEqual(["elsewhere"]);
  });
});

describe("[TC-PDCOORD-099] no kind of sender pushes out another kind's notes", () => {
  it("[TC-PDCOORD-099] five sessions sending all they may keep a person's unread note and pdmux's overlap note", async () => {
    const h = await harness();
    await h.notes.send(ORG, A3, person, "please look at the failing test first");
    h.clock.now += 1000;
    await h.notes.leaveOverlap(ORG, A3, "w5 overlaps you on src/**", "overlap:a", `session:${HOST_B}/tmux/$5`);
    // Five senders, ten notes each, over two windows: a hundred notes against a room of thirty.
    for (let window = 0; window < 2; window++) {
      for (let sender = 0; sender < 5; sender++) {
        for (let index = 0; index < NOTE_LIMITS.perSender; index++) {
          h.clock.now += 1000;
          await h.notes.send(ORG, A3, { kind: "session", key: `session:f${sender}`, name: `f${sender}` }, `w${window} f${sender} n${index}`);
        }
      }
      h.clock.now += NOTE_LIMITS.windowSec * 1000;
    }
    const rows = (await liveRows(h)).filter((row) => row.sessionKey === "$3");
    expect(rows.filter((row) => row.senderKind === "person").map((row) => [row.text, row.readAt])).toEqual([["please look at the failing test first", null]]);
    expect(rows.filter((row) => row.senderKind === "pdmux").map((row) => row.text)).toEqual(["w5 overlaps you on src/**"]);
    const programs = rows.filter((row) => row.senderKind === "session");
    expect(programs).toHaveLength(NOTE_LIMITS.fromPrograms);
    // The newest thirty: the last three senders of the second window, ten each.
    expect(programs.map((row) => row.text)).toEqual(
      [2, 3, 4].flatMap((sender) => Array.from({ length: NOTE_LIMITS.perSender }, (_, index) => `w1 f${sender} n${index}`)),
    );
  });
});

describe("[TC-PDCOORD-100] pdmux keeps one overlap note about each other session, and updates it in place", () => {
  it("[TC-PDCOORD-100] ten overlaps with one session leave one note about it, and the note about another session stays", async () => {
    const h = await harness();
    const aboutB5 = `session:${HOST_B}/tmux/$5`;
    await h.notes.leaveOverlap(ORG, A3, "w4 overlaps you", "overlap:w4", `session:${HOST_A}/tmux/$4`);
    const published = h.notesPublished.length;
    for (let revision = 1; revision <= 10; revision++) {
      h.clock.now += 1000;
      await h.notes.leaveOverlap(ORG, A3, `w5 overlaps you, revision ${revision}`, `overlap:b5-${revision}`, aboutB5);
    }
    const overlaps = (await h.noteRows()).filter((row) => row.kind === "overlap");
    expect(overlaps.map((row) => row.text)).toEqual(["w4 overlaps you", "w5 overlaps you, revision 10"]);
    expect(h.notesPublished.length - published).toBe(10);
    // The same overlap in the same words again is no change and says nothing.
    await h.notes.leaveOverlap(ORG, A3, "w5 overlaps you, revision 10", "overlap:b5-10", aboutB5);
    expect((await h.noteRows()).filter((row) => row.kind === "overlap").map((row) => row.text)).toEqual(["w4 overlaps you", "w5 overlaps you, revision 10"]);
    expect(h.notesPublished.length - published).toBe(10);
    // The note about a session is per session the note is for: the same session elsewhere gets its own.
    await h.notes.leaveOverlap(ORG, A4, "w5 overlaps you too", "overlap:b5-10", aboutB5);
    expect((await h.noteRows()).filter((row) => row.sessionKey === "$4").map((row) => row.text)).toEqual(["w5 overlaps you too"]);
  });

  it("[TC-PDCOORD-100] an overlap note that expired and was not swept yet is left again by the same overlap", async () => {
    const h = await harness();
    const aboutB5 = `session:${HOST_B}/tmux/$5`;
    await h.notes.leaveOverlap(ORG, A3, "w5 overlaps you", "overlap:same", aboutB5);
    h.clock.now += NOTE_LIMITS.ttlSec * 1000;
    await h.notes.leaveOverlap(ORG, A3, "w5 overlaps you", "overlap:same", aboutB5);
    expect((await liveRows(h)).map((row) => [row.text, row.readAt])).toEqual([["w5 overlaps you", null]]);
    expect(await h.noteRows()).toHaveLength(1);
  });

  it("[TC-PDCOORD-100] a claim changed ten times leaves its neighbour one note, which the session reads as new", async () => {
    const h = await harness();
    await h.service.set(ORG, A3, { repo: "acme/app", paths: ["src/**"], stage: "implement" });
    await h.service.set(ORG, A4, { repo: "acme/app", paths: ["src/b.ts"], stage: "plan" });
    await settled();
    await h.notes.ackAll(ORG, A3);
    for (let round = 0; round < 10; round++) {
      h.clock.now += 1000;
      await h.service.set(ORG, B5, { repo: "acme/app", paths: [`src/a${round}.ts`], stage: "plan" });
      await settled();
    }
    const notes = (await h.notes.read(ORG, A3)).notes.filter((note) => note.kind === "overlap");
    expect(notes).toHaveLength(2);
    expect(notes.find((note) => note.text.includes("w4"))?.read).toBe(true);
    const fromB5 = notes.find((note) => note.text.includes("w5"));
    expect(fromB5?.read).toBe(false);
    expect(fromB5?.text).toContain("src/a9.ts");
  });
});

describe("[TC-PDCOORD-104] the overlap note is unread again only when the overlap changed, at most once in ten minutes", () => {
  const aboutB5 = `session:${HOST_B}/tmux/$5`;
  const overlapRow = async (h: NotesHarness) => (await h.noteRows()).find((row) => row.kind === "overlap");

  it("[TC-PDCOORD-104] new words follow quietly, a new overlap inside ten minutes too, and one after that is new again", async () => {
    const h = await harness();
    const start = h.clock.now;
    await h.notes.leaveOverlap(ORG, A3, "v1", "overlap:one", aboutB5);
    await h.notes.ackAll(ORG, A3);
    const first = await overlapRow(h);
    h.clock.now += 60_000;
    await h.notes.leaveOverlap(ORG, A3, "v1, with its issue changed", "overlap:one", aboutB5);
    h.clock.now += 60_000;
    await h.notes.leaveOverlap(ORG, A3, "v2", "overlap:two", aboutB5);
    const quiet = await overlapRow(h);
    expect([quiet?.id, quiet?.text, quiet?.readAt === null, quiet?.createdAt.getTime()]).toEqual([first?.id, "v2", false, start]);
    // Ten minutes on, the same overlap is still not new.
    h.clock.now = start + NOTE_LIMITS.overlapUnreadSec * 1000;
    const published = h.notesPublished.length;
    await h.notes.leaveOverlap(ORG, A3, "v2", "overlap:two", aboutB5);
    expect(h.notesPublished.length).toBe(published);
    expect((await overlapRow(h))?.readAt).not.toBeNull();
    // A changed overlap after ten minutes is new again, and starts the next ten.
    await h.notes.leaveOverlap(ORG, A3, "v3", "overlap:three", aboutB5);
    const loud = await overlapRow(h);
    expect([loud?.id, loud?.text, loud?.readAt, loud?.createdAt.getTime()]).toEqual([first?.id, "v3", null, h.clock.now]);
    await h.notes.ackAll(ORG, A3);
    h.clock.now += NOTE_LIMITS.overlapUnreadSec * 1000 - 1;
    await h.notes.leaveOverlap(ORG, A3, "v4", "overlap:four", aboutB5);
    expect([(await overlapRow(h))?.text, (await overlapRow(h))?.readAt === null]).toEqual(["v4", false]);
  });

  it("[TC-PDCOORD-104] fifty claim changes of the other session, a minute apart, make the note new five times, and an issue changed alone never", async () => {
    const h = await harness();
    await h.service.set(ORG, A3, { repo: "acme/app", paths: ["src/**"], stage: "implement" });
    await h.service.set(ORG, B5, { repo: "acme/app", issue: "PD-0", paths: ["src/a0.ts"], stage: "plan" });
    await settled();
    await h.notes.ackAll(ORG, A3);
    let told = 0;
    for (let round = 1; round <= 50; round++) {
      h.clock.now += 60_000;
      await h.service.set(ORG, B5, { repo: "acme/app", issue: `PD-${round}`, paths: [`src/a${round % 2}.ts`], stage: "plan" });
      await settled();
      if ((await h.notes.list(ORG, A3, { limit: 0 })).unread > 0) told++;
      await h.notes.ackAll(ORG, A3);
    }
    expect(told).toBe(5);
    for (let round = 51; round <= 70; round++) {
      h.clock.now += 60_000;
      await h.service.set(ORG, B5, { repo: "acme/app", issue: `PD-${round}`, paths: ["src/a0.ts"], stage: "plan" });
      await settled();
      expect((await h.notes.list(ORG, A3, { limit: 0 })).unread).toBe(0);
    }
    expect((await overlapRow(h))?.text).toContain("PD-70");
    // Seventy claim changes, each settled: longer than the default five seconds.
  }, 30_000);
});

describe("[TC-PDCOORD-101] a person's note goes only for that person's own newer note", () => {
  it("[TC-PDCOORD-101] people fill their room; a newcomer is refused and nothing of theirs goes, and a person there replaces their own oldest", async () => {
    const h = await harness();
    // Three people with three each and a fourth with one: ten, the room, none of them the newcomer's.
    const senders = [0, 0, 0, 1, 1, 1, 2, 2, 2, 3];
    for (const [index, sender] of senders.entries()) {
      h.clock.now += 1000;
      await h.notes.send(ORG, A3, someone(sender), `u${sender} n${index}`);
    }
    const people = async () => (await liveRows(h)).filter((row) => row.senderKind === "person" && row.sessionKey === "$3").map((row) => row.text);
    const full = await people();
    expect(full).toHaveLength(NOTE_LIMITS.fromPeople);
    const newcomer = await refusal(h.notes.send(ORG, A3, someone(4), "one more"));
    expect(newcomer).toMatchObject({ code: "NOTE_PEOPLE_FULL", status: 409 });
    expect(newcomer.message).not.toContain("one more");
    expect(await people()).toEqual(full);
    // Sessions and pdmux have rooms of their own, and the full one does not refuse them.
    await h.notes.send(ORG, A3, fromA4, "a session still gets through");
    await h.notes.leaveOverlap(ORG, A3, "pdmux too", "overlap:p", "session:x");
    // A person with a note there replaces their own oldest, never another person's.
    h.clock.now += 1000;
    await h.notes.send(ORG, A3, someone(3), "u3 again");
    expect(await people()).toEqual([...full.filter((text) => text !== "u3 n9"), "u3 again"]);
    h.clock.now += 1000;
    await h.notes.send(ORG, A3, someone(0), "u0 again");
    expect(await people()).toEqual([...full.filter((text) => text !== "u3 n9" && text !== "u0 n0"), "u3 again", "u0 again"]);
    // Once a person's note expires, there is room for another person.
    h.clock.now += NOTE_LIMITS.ttlSec * 1000;
    await h.notes.send(ORG, A3, someone(4), "after a day");
  });
});

describe("[TC-PDCOORD-102] one person keeps at most three notes in a session, so one person cannot fill the room", () => {
  it("[TC-PDCOORD-102] one person's ten notes in one window keep their newest three, and a second, third and fourth person still leave one", async () => {
    const h = await harness();
    expect(NOTE_LIMITS.perPerson).toBe(3);
    for (let index = 0; index < NOTE_LIMITS.perSender; index++) {
      h.clock.now += 1000;
      await h.notes.send(ORG, A3, someone(1), `u1 n${index}`);
    }
    const people = async () => (await liveRows(h)).filter((row) => row.senderKind === "person").map((row) => [row.senderKey, row.text]);
    expect(await people()).toEqual([7, 8, 9].map((index) => ["person:u1", `u1 n${index}`]));
    for (const index of [2, 3, 4]) {
      h.clock.now += 1000;
      await h.notes.send(ORG, A3, someone(index), `from u${index}`);
    }
    expect((await people()).map(([key]) => key)).toEqual(["person:u1", "person:u1", "person:u1", "person:u2", "person:u3", "person:u4"]);
  });

  it("[TC-PDCOORD-102] a person's fourth note takes the place of their own oldest, unread, and the others' notes stay as they were", async () => {
    const h = await harness();
    for (const index of [0, 1, 2]) {
      h.clock.now += 1000;
      await h.notes.send(ORG, A3, someone(1), `u1 n${index}`);
    }
    h.clock.now += 1000;
    await h.notes.send(ORG, A3, someone(2), "from u2");
    await h.notes.ackAll(ORG, A3);
    h.clock.now += 1000;
    const fourth = await h.notes.send(ORG, A3, someone(1), "u1 n3");
    const listed = await h.notes.list(ORG, A3);
    expect(listed.notes.map((note) => [note.text, note.read])).toEqual([["u1 n1", true], ["u1 n2", true], ["from u2", true], ["u1 n3", false]]);
    expect(listed.notes.at(-1)?.id).toBe(fourth.id);
    expect(listed.unread).toBe(1);
  });
});

describe("[TC-PDCOORD-103] a sender's limit counts the notes it had pushed out or replaced", () => {
  it("[TC-PDCOORD-103] a person who replaced their own notes still sends at most ten in the window", async () => {
    const h = await harness();
    for (let index = 0; index < NOTE_LIMITS.perSender; index++) {
      h.clock.now += 1000;
      await h.notes.send(ORG, A3, someone(1), `u1 n${index}`);
    }
    expect((await liveRows(h)).filter((row) => row.senderKey === "person:u1")).toHaveLength(NOTE_LIMITS.perPerson);
    expect(await refusal(h.notes.send(ORG, A3, someone(1), "eleven"))).toMatchObject({ code: "NOTE_RATE_LIMITED", status: 429 });
    h.clock.now += NOTE_LIMITS.windowSec * 1000;
    await h.notes.send(ORG, A3, someone(1), "the window passed");
  });

  it("[TC-PDCOORD-103] a session others pushed out stays held to ten in the window, and the sweep keeps its hidden notes, without their text, until then", async () => {
    const h = await harness();
    const start = h.clock.now;
    for (let index = 0; index < NOTE_LIMITS.perSender; index++) {
      h.clock.now += 1000;
      await h.notes.send(ORG, A3, program("x"), `x n${index}`);
    }
    for (const name of ["o1", "o2", "o3"]) {
      for (let index = 0; index < NOTE_LIMITS.perSender; index++) {
        h.clock.now += 1000;
        await h.notes.send(ORG, A3, program(name), `${name} n${index}`);
      }
    }
    expect((await liveRows(h)).filter((row) => row.senderKey === "session:x")).toEqual([]);
    const hidden = (await h.noteRows()).filter((row) => row.senderKey === "session:x");
    expect(hidden.map((row) => row.text)).toEqual(Array.from({ length: NOTE_LIMITS.perSender }, () => ""));
    expect(await refusal(h.notes.send(ORG, A3, program("x"), "still in the window"))).toMatchObject({ code: "NOTE_RATE_LIMITED" });
    expect(await h.notes.sweep()).toBe(0);
    h.clock.now = start + 1000 * NOTE_LIMITS.perSender + NOTE_LIMITS.windowSec * 1000;
    expect(await h.notes.sweep()).toBe(NOTE_LIMITS.perSender);
    expect((await h.noteRows()).filter((row) => row.senderKey === "session:x")).toEqual([]);
    await h.notes.send(ORG, A3, program("x"), "the window passed");
  });
});

describe("[TC-PDCOORD-105] the note being sent is never the one pushed out", () => {
  it("[TC-PDCOORD-105] a note sent by a server whose clock is behind stays, and the oldest of the others goes", async () => {
    const h = await harness();
    for (const name of ["s0", "s1", "s2"]) {
      for (let index = 0; index < NOTE_LIMITS.perSender; index++) {
        h.clock.now += 1000;
        await h.notes.send(ORG, A3, program(name), `${name} n${index}`);
      }
    }
    // The worker and the API are two processes; one's clock can be a minute behind the other's.
    h.clock.now -= 60_000;
    const late = await h.notes.send(ORG, A3, program("late"), "from a clock behind");
    const kept = (await liveRows(h)).filter((row) => row.senderKind === "session");
    expect(kept.map((row) => row.id)).toContain(late.id);
    expect(kept).toHaveLength(NOTE_LIMITS.fromPrograms);
    expect(kept.map((row) => row.text)).not.toContain("s0 n0");
  });

  it("[TC-PDCOORD-105] with equal times the note sent stays and the others go in a fixed order, the first id first", async () => {
    const h = await harness();
    for (const name of ["s0", "s1", "s2"]) {
      for (let index = 0; index < NOTE_LIMITS.perSender; index++) await h.notes.send(ORG, A3, program(name), `${name} n${index}`);
    }
    let held = new Set((await liveRows(h)).map((row) => row.id));
    for (let index = 0; index < NOTE_LIMITS.perSender; index++) {
      const sent = await h.notes.send(ORG, A3, program("same"), `same n${index}`);
      const first = [...held].sort()[0]!;
      const now = new Set((await liveRows(h)).map((row) => row.id));
      expect([...now].sort()).toEqual([...held].filter((id) => id !== first).concat(sent.id).sort());
      held = now;
    }
  });
});

describe("[TC-PDCOORD-106] a note that is no longer live takes no room", () => {
  it("[TC-PDCOORD-106] a sender's notes pushed out leave its room to the live ones, also when they are newer than others'", async () => {
    const h = await harness();
    const sendTen = async (name: string, label = name) => {
      for (let index = 0; index < NOTE_LIMITS.perSender; index++) {
        h.clock.now += 1000;
        await h.notes.send(ORG, A3, program(name), `${label} n${index}`);
      }
    };
    // s1's notes are the oldest; s0's first ten, hidden by its own next ten, are newer than them.
    await sendTen("s1");
    await sendTen("s0", "s0 first");
    h.clock.now += NOTE_LIMITS.windowSec * 1000;
    await sendTen("s0", "s0 second");
    await sendTen("s2");
    const kept = (await liveRows(h)).map((row) => row.text);
    expect(kept).toEqual(["s1", "s0 second", "s2"].flatMap((label) => Array.from({ length: NOTE_LIMITS.perSender }, (_, index) => `${label} n${index}`)));
  });

  it("[TC-PDCOORD-106] a person's replaced notes leave the people's room to other people", async () => {
    const h = await harness();
    for (let index = 0; index < NOTE_LIMITS.perSender; index++) {
      h.clock.now += 1000;
      await h.notes.send(ORG, A3, someone(0), `u0 n${index}`);
    }
    for (let index = 1; index <= NOTE_LIMITS.fromPeople - NOTE_LIMITS.perPerson; index++) await h.notes.send(ORG, A3, someone(index), `from u${index}`);
    expect((await liveRows(h)).filter((row) => row.senderKind === "person")).toHaveLength(NOTE_LIMITS.fromPeople);
    expect((await refusal(h.notes.send(ORG, A3, someone(99), "full now"))).code).toBe("NOTE_PEOPLE_FULL");
  });
});

describe("[TC-PDCOORD-068] a session lists its live notes oldest first, and marks them read", () => {
  it("[TC-PDCOORD-068] lists at most the limit, counts what is unread and what is left, and counts alone with a limit of 0", async () => {
    const h = await harness();
    for (let index = 0; index < 25; index++) {
      h.clock.now += 1000;
      await h.notes.send(ORG, A3, { kind: "session", key: `session:s${index}`, name: `s${index}` }, `n${index}`);
    }
    const first = await h.notes.list(ORG, A3);
    expect(first.notes.map((note) => note.text)).toEqual(Array.from({ length: 20 }, (_, index) => `n${index}`));
    expect(first).toMatchObject({ unread: 25, more: 5 });
    expect(await h.notes.list(ORG, A3, { limit: 0 })).toEqual({ notes: [], unread: 25, newestAt: new Date(h.clock.now).toISOString(), more: 25 });
    expect(await h.notes.list(ORG, A3, { limit: 99 })).toMatchObject({ more: 5 });

    expect(await h.notes.ack(ORG, A3, first.notes.slice(0, 3).map((note) => note.id))).toBe(3);
    // Marking again marks nothing, and nobody else's notes are marked by naming their ids.
    const heard = h.notesPublished.length;
    expect(await h.notes.ack(ORG, A3, [first.notes[0]?.id ?? ""])).toBe(0);
    expect(h.notesPublished).toHaveLength(heard);
    await h.notes.send(ORG, B5, person, "for B5");
    const forB5 = (await h.notes.list(ORG, B5)).notes[0]?.id ?? "";
    expect(await h.notes.ack(ORG, A3, [forB5])).toBe(0);
    expect(await h.notes.ack(OTHER_ORG, B5, [forB5])).toBe(0);
    expect((await h.notes.list(ORG, B5)).unread).toBe(1);

    const unread = await h.notes.list(ORG, A3, { unreadOnly: true });
    expect(unread).toMatchObject({ unread: 22, more: 2 });
    expect(unread.notes[0]?.text).toBe("n3");
    const all = await h.notes.list(ORG, A3);
    expect(all.notes.slice(0, 4).map((note) => note.read)).toEqual([true, true, true, false]);
    // Another organization reads nothing of this session.
    expect(await h.notes.list(OTHER_ORG, A3)).toEqual({ notes: [], unread: 0, more: 0 });
  });

  it("[TC-PDCOORD-068] stops listing a note once it expired, and the sweep removes it", async () => {
    const h = await harness();
    await h.notes.send(ORG, A3, person, "older");
    h.clock.now += 60_000;
    await h.notes.send(ORG, A3, person, "long");
    h.clock.now += NOTE_LIMITS.ttlSec * 1000 - 60_000;
    expect((await h.notes.list(ORG, A3)).notes.map((note) => note.text)).toEqual(["long"]);
    expect(await h.notes.sweep()).toBe(1);
    expect((await h.noteRows()).map((row) => row.text)).toEqual(["long"]);
    expect(await h.notes.sweep()).toBe(0);
  });
});

describe("[TC-PDCOORD-078] a person sees a session's newest notes and marks every unread one read", () => {
  it("[TC-PDCOORD-078] lists the newest in the order they came, counts the older ones, and marks the ones not listed too", async () => {
    const h = await harness();
    for (let index = 0; index < 25; index++) {
      h.clock.now += 1000;
      await h.notes.send(ORG, A3, { kind: "session", key: `session:s${index}`, name: `s${index}` }, `n${index}`);
    }
    await h.notes.send(ORG, B5, person, "for B5");
    const seen = await h.notes.read(ORG, A3, { newest: true });
    expect(seen.notes.map((note) => note.text)).toEqual(Array.from({ length: 20 }, (_, index) => `n${index + 5}`));
    expect(seen).toMatchObject({ unread: 25, more: 5, accepting: true });

    const heard = h.notesPublished.length;
    expect(await h.notes.ackAll(ORG, A3)).toBe(25);
    expect(h.notesPublished).toHaveLength(heard + 1);
    expect((await h.notes.list(ORG, A3)).unread).toBe(0);
    // Nothing left: no notice. Another session's and another organization's notes stay as they were.
    expect(await h.notes.ackAll(ORG, A3)).toBe(0);
    expect(h.notesPublished).toHaveLength(heard + 1);
    expect(await h.notes.ackAll(OTHER_ORG, B5)).toBe(0);
    expect((await h.notes.list(ORG, B5)).unread).toBe(1);
  });

  it("[TC-PDCOORD-078] leaves an expired note as it was", async () => {
    const h = await harness();
    await h.notes.send(ORG, A3, person, "older");
    h.clock.now += NOTE_LIMITS.ttlSec * 1000;
    expect(await h.notes.ackAll(ORG, A3)).toBe(0);
  });
});

describe("[TC-PDCOORD-069] a person turns a session's notes off and on", () => {
  it("[TC-PDCOORD-069] refuses new notes while off and keeps the ones it has; pdmux's overlap note is left out quietly", async () => {
    const h = await harness();
    await h.notes.send(ORG, A3, person, "before");
    await h.notes.setAccepting(ORG, A3, false);
    await h.notes.setAccepting(ORG, A3, false);
    expect(await h.muteRows()).toHaveLength(1);
    expect(await refusal(h.notes.send(ORG, A3, fromA4, "while off"))).toMatchObject({ code: "NOTE_TARGET_OFF", status: 409 });
    await h.notes.leaveOverlap(ORG, A3, "overlap", "claim.overlap:k", "session:x");
    expect((await h.noteRows()).map((row) => row.text)).toEqual(["before"]);
    expect(await h.notes.read(ORG, A3)).toMatchObject({ unread: 1, accepting: false });
    expect(await h.notes.counts(ORG)).toEqual([{ hostId: HOST_A, backend: "tmux", sessionKey: "$3", unread: 1, muted: true }]);
    await h.notes.setAccepting(ORG, A3, true);
    await h.notes.send(ORG, A3, fromA4, "after");
    expect(await h.notes.read(ORG, A3)).toMatchObject({ unread: 2, accepting: true });
    expect((await refusal(h.notes.setAccepting(OTHER_ORG, A3, false))).code).toBe("HOST_NOT_FOUND");
    expect((await refusal(h.notes.read(OTHER_ORG, A3))).code).toBe("HOST_NOT_FOUND");
  });

  it("[TC-PDCOORD-069] counts unread notes per session for the screens, and only the organization's", async () => {
    const h = await harness();
    await h.notes.send(ORG, A3, person, "one");
    await h.notes.send(ORG, A3, person, "two");
    await h.notes.send(ORG, B5, person, "read later");
    await h.notes.ack(ORG, B5, (await h.notes.list(ORG, B5)).notes.map((note) => note.id));
    expect(await h.notes.counts(ORG)).toEqual([{ hostId: HOST_A, backend: "tmux", sessionKey: "$3", unread: 2, muted: false }]);
    expect(await h.notes.counts(OTHER_ORG)).toEqual([]);
  });
});

describe("[TC-PDCOORD-070] a session's notes end with the session, and a host's with the host", () => {
  it("[TC-PDCOORD-070] a heartbeat without the session ends its notes and its switch, not those of the others", async () => {
    const h = await harness();
    await h.notes.send(ORG, A3, person, "for w3");
    await h.notes.send(ORG, A4, person, "for w4");
    await h.notes.send(ORG, AN, person, "for the native session");
    await h.notes.setAccepting(ORG, A3, false);
    await h.notes.noteHeartbeat(HOST_A, [tmux("$4"), native(NATIVE_1)]);
    expect((await h.noteRows()).map((row) => row.text).sort()).toEqual(["for the native session", "for w4"]);
    expect(await h.muteRows()).toEqual([]);
    expect(h.notesPublished.at(-1)).toBe(ORG);
  });

  it("[TC-PDCOORD-070] a list at the protocol's cap ends nothing, and native sessions end only when the list names any", async () => {
    const h = await harness();
    await h.notes.send(ORG, A3, person, "for w3");
    await h.notes.send(ORG, AN, person, "for the native session");
    await h.notes.noteHeartbeat(HOST_A, Array.from({ length: HEARTBEAT_SESSIONS_MAX }, (_, index) => tmux(`$${index + 100}`)));
    expect(await h.noteRows()).toHaveLength(2);
    // An agent without native sessions answered for tmux alone.
    await h.notes.noteHeartbeat(HOST_A, [tmux("$4")]);
    expect((await h.noteRows()).map((row) => row.text)).toEqual(["for the native session"]);
    await h.notes.noteHeartbeat(HOST_A, [tmux("$4"), native("cccccccc-cccc-4ccc-8ccc-cccccccccccc")]);
    expect(await h.noteRows()).toEqual([]);
  });

  it("[TC-PDCOORD-070] a host that moves to another organization takes none of its notes along", async () => {
    const h = await harness();
    await h.notes.send(ORG, A3, person, "stays behind");
    await h.notes.setAccepting(ORG, A4, false);
    await h.notes.send(ORG, B5, person, "another host");
    await h.notes.hostLeft(HOST_A, ORG);
    expect((await h.noteRows()).map((row) => row.text)).toEqual(["another host"]);
    expect(await h.muteRows()).toEqual([]);
  });
});

describe("[TC-PDCOORD-072] an overlap leaves pdmux's note for the session whose claim was there first", () => {
  it("[TC-PDCOORD-072] once per overlap, as information from pdmux", async () => {
    const h = await harness();
    await h.service.set(ORG, A3, { repo: "acme/app", issue: "PD-1", paths: ["src/**"], stage: "implement" });
    await h.service.set(ORG, B5, { repo: "acme/app", issue: "PD-2", paths: ["src/lib/**"], stage: "plan" });
    await settled();
    const listed = await h.notes.list(ORG, A3);
    expect(listed.notes).toHaveLength(1);
    expect(listed.notes[0]).toMatchObject({ from: { kind: "pdmux", name: "pdmux" }, kind: "overlap" });
    expect(listed.notes[0]?.text).toContain("acme/app");
    expect(listed.notes[0]?.text).toContain("w5");
    // The session that just claimed is told by its own answer, not by a note.
    expect((await h.notes.list(ORG, B5)).notes).toEqual([]);
    // The same claim again changes nothing; a claim changed without changing the overlap keeps the note as read
    // as it was, in place ([TC-PDCOORD-104]).
    await h.service.set(ORG, B5, { repo: "acme/app", issue: "PD-2", paths: ["src/lib/**"], stage: "plan" });
    await settled();
    expect((await h.notes.list(ORG, A3)).notes).toHaveLength(1);
    await h.notes.ackAll(ORG, A3);
    const [before] = (await h.noteRows()).filter((row) => row.kind === "overlap");
    await h.service.set(ORG, B5, { repo: "acme/app", issue: "PD-2", paths: ["src/lib/**"], stage: "implement" });
    await settled();
    const [after] = (await h.noteRows()).filter((row) => row.kind === "overlap");
    expect((await h.noteRows()).filter((row) => row.kind === "overlap")).toHaveLength(1);
    expect(after?.id).toBe(before?.id ?? "");
    expect(after?.dedupeKey).toBe(before?.dedupeKey ?? "");
    expect(after?.readAt).not.toBeNull();
  });

  it("[TC-PDCOORD-072] cuts a long overlap sentence on a character boundary", async () => {
    const h = await harness();
    await h.notes.leaveOverlap(ORG, A3, `${"a".repeat(NOTE_LIMITS.text - 1)}\u{1f600}\u{1f600}`, "claim.overlap:long", "session:x");
    const [row] = await h.noteRows();
    expect(row?.text).toBe(`${"a".repeat(NOTE_LIMITS.text - 1)}\u{1f600}`);
  });
});
