import { afterEach, describe, expect, it } from "bun:test";
import type { MuxSession } from "@pdmux/protocol";

import { HOST_A, HOST_B, ORG, tmux } from "../claims/testing/claims-harness";
import { Host } from "../hosts/host.entity";
import type { ExchangeEnd } from "./note-exchange";
import { SessionNote, SessionNoteMute } from "./session-note.entity";
import { SessionNotesService } from "./session-notes.service";
import { notesHarness, ref, type NotesHarness } from "./testing/notes-harness";

/** When a session's notes say that it ended, and when a host's report may say so (`SessionNotesService.noteHeartbeat`). */

const open: NotesHarness[] = [];
afterEach(async () => {
  for (const harness of open.splice(0)) await harness.close();
});

const A3 = ref(HOST_A, "tmux", "$3");
const B5 = ref(HOST_B, "tmux", "$5");
const B6 = ref(HOST_B, "tmux", "$6");
const deploy = tmux("$5", "deploy");
const release = tmux("$6", "release");

async function harness(): Promise<NotesHarness> {
  const made = await notesHarness(30);
  open.push(made);
  await made.report(HOST_A, [tmux("$3", "billing")]);
  await made.report(HOST_B, [deploy]);
  return made;
}

/** A host's report, as the ingest stores it and then tells the notes, `after` milliseconds later. */
async function beat(h: NotesHarness, hostId: string, sessions: MuxSession[], after = 1000): Promise<void> {
  h.clock.now += after;
  await h.report(hostId, sessions);
  await h.notes.noteHeartbeat(hostId, sessions);
}

async function say(h: NotesHarness, from: typeof A3, to: typeof A3, text: string): Promise<void> {
  h.clock.now += 1000;
  await h.notes.send(ORG, to, await h.notes.sessionSender(ORG, from), text);
}

const end = (found: ExchangeEnd | undefined): unknown => (found?.kind === "session" && !found.hidden ? [found.name, found.ended, found.endedAt] : found);
/** Who sent each note `billing` received, newest first. */
const senders = async (h: NotesHarness): Promise<unknown[]> => (await h.notes.exchange(ORG, A3)).notes.map((note) => [note.text, end(note.from)]);

describe("[TC-PDCOORD-143] a report read before a session started does not end it", () => {
  it("[TC-PDCOORD-143] a new session's note stays a running session's, however late the report without it is handled, and ends with the report that says so", async () => {
    const h = await harness();
    await say(h, B6, A3, "I just started");
    // Read before `release` started: the agent's slowest look took 3.5 seconds, and a stalled tmux repeats its last list.
    for (const late of [3500, 5000]) {
      await beat(h, HOST_B, [deploy], late);
      expect(await senders(h)).toEqual([["I just started", ["$6", false, null]]]);
    }
    await beat(h, HOST_B, [deploy, release]);
    expect(await senders(h)).toEqual([["I just started", ["release", false, null]]]);
    await beat(h, HOST_B, [deploy]);
    expect(await senders(h)).toEqual([["I just started", ["release", true, new Date(h.clock.now).toISOString()]]]);
  });

  it("[TC-PDCOORD-143] a new session that took an ended one's number ends with neither it nor its notes", async () => {
    const h = await harness();
    await say(h, B5, A3, "from the first");
    await beat(h, HOST_B, []);
    const endedAt = new Date(h.clock.now).toISOString();
    await say(h, B5, A3, "from the next");
    await beat(h, HOST_B, []);
    await beat(h, HOST_B, [tmux("$5", "next")]);
    expect(await senders(h)).toEqual([["from the next", ["next", false, null]], ["from the first", ["deploy", true, endedAt]]]);
  });

  it("[TC-PDCOORD-143] a note that comes while a report is handled is not one of the session that report ends, at either end", async () => {
    const h = await harness();
    await say(h, B5, A3, "from the first");
    await say(h, A3, B5, "to the first");
    const endedAt = h.clock.now + 1000;
    let handled = false;
    // The retention is read after the notes that end were looked up and before they are marked.
    const meanwhile = async (): Promise<number> => {
      if (handled) return 30;
      handled = true;
      await h.report(HOST_B, [tmux("$5", "next")]);
      await say(h, B5, A3, "from the next");
      await say(h, A3, B5, "to the next");
      return 30;
    };
    const service = new SessionNotesService(
      h.db.getRepository(SessionNote), h.db.getRepository(SessionNoteMute),
      { get: (organizationId, hostId) => h.db.getRepository(Host).findOneByOrFail({ id: hostId, organizationId }), reported: async () => [] },
      { publishNotesChanged: () => undefined }, meanwhile, () => h.clock.now,
    );
    h.clock.now = endedAt;
    await service.noteHeartbeat(HOST_B, []);
    expect(handled).toBe(true);
    expect((await h.notes.list(ORG, B5)).notes.map((note) => note.text)).toEqual(["to the next"]);
    const texts = async (options: { endedAt?: Date }): Promise<string[]> => (await h.notes.exchange(ORG, B5, options)).notes.map((note) => note.text);
    expect(await texts({})).toEqual(["to the next", "from the next"]);
    expect(await texts({ endedAt: new Date(endedAt) })).toEqual(["to the first", "from the first"]);
  });
});

describe("[TC-PDCOORD-133] one ended session has one end, whatever fails while it is marked", () => {
  it("[TC-PDCOORD-133] a report that fails between the two marks leaves neither, and the next one gives both one time", async () => {
    const h = await harness();
    await say(h, A3, B5, "received");
    await say(h, B5, A3, "sent");
    await h.db.query(`CREATE TRIGGER "full" BEFORE UPDATE OF "senderEndedAt" ON "session_notes" WHEN NEW."senderEndedAt" IS NOT NULL BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    await expect(beat(h, HOST_B, [])).rejects.toThrow("disk full");
    await h.db.query(`DROP TRIGGER "full"`);
    expect((await h.noteRows()).map((row) => [row.sessionEndedAt, row.senderEndedAt])).toEqual([[null, null], [null, null]]);
    await beat(h, HOST_B, []);
    const whole = await h.notes.exchange(ORG, B5, { endedAt: new Date(h.clock.now) });
    expect(whole.notes.map((note) => [note.direction, note.text, note.deliverable])).toEqual([["sent", "sent", true], ["received", "received", false]]);
  });
});
