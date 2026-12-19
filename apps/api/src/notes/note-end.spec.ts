import { afterEach, describe, expect, it } from "bun:test";
import type { MuxSession } from "@pdmux/protocol";

import { AgentIngestService } from "../agents/agent-ingest.service";
import { HOST_A, HOST_B, native, NATIVE_1, NATIVE_2, ORG, tmux } from "../claims/testing/claims-harness";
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
const AN = ref(HOST_A, "native", NATIVE_1);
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

describe("[TC-PDCOORD-199] a host's last native session takes its notes and its claims with it", () => {
  /** The host's frame, through the code that reads every agent's: what a beat says must reach both. */
  async function reported(h: NotesHarness, over: { sessions: MuxSession[]; nativeListed?: boolean }): Promise<void> {
    const ingest = new AgentIngestService(
      { getById: async () => ({ id: HOST_A, organizationId: ORG, label: "build-01" }), applyHeartbeat: (hostId: string, beat: { sessions?: MuxSession[] }) => h.report(hostId, beat.sessions ?? []) } as never,
      { recordHeartbeat: async () => null } as never, {} as never, { resolve: async () => ({ metricStepSec: 10 }) } as never,
      { publish: () => undefined } as never, {} as never, {} as never, {} as never, {} as never,
    );
    ingest.setClaims(h.service);
    ingest.setNotes(h.notes);
    h.clock.now += 5000;
    const heartbeat = { ts: Math.floor(h.clock.now / 1000), resource: {}, ...over };
    expect(await ingest.handle(HOST_A, { type: "heartbeat", heartbeat })).toMatchObject({ ok: true, type: "heartbeat" });
  }
  const left = async (h: NotesHarness): Promise<unknown> => ({ notes: (await h.notes.list(ORG, AN)).unread, claims: (await h.rows()).length });

  it("[TC-PDCOORD-199] on the next report whose engine answered, and not on one that does not say so", async () => {
    const h = await harness();
    const billing = tmux("$3", "billing");
    await reported(h, { sessions: [billing, native(NATIVE_1, "agent")], nativeListed: true });
    await say(h, A3, AN, "for the last native session");
    await h.service.set(ORG, AN, { repo: "acme/app", paths: ["src/**"], stage: "implement" });
    expect(await left(h)).toEqual({ notes: 1, claims: 1 });
    // An older agent, or an engine that did not answer: nothing is known, so nothing ends.
    await reported(h, { sessions: [billing] });
    await reported(h, { sessions: [billing], nativeListed: false });
    expect(await left(h)).toEqual({ notes: 1, claims: 1 });
    await reported(h, { sessions: [billing], nativeListed: true });
    expect(await left(h)).toEqual({ notes: 0, claims: 0 });
    expect((await h.notes.exchange(ORG, A3)).notes.map((note) => end(note.to))).toEqual([["agent", true, new Date(h.clock.now).toISOString()]]);
  });

  it("[TC-PDCOORD-200] a report that says an engine did not answer ends nothing, though it names another native session", async () => {
    const h = await harness();
    const billing = tmux("$3", "billing");
    await reported(h, { sessions: [billing, native(NATIVE_1, "agent"), native(NATIVE_2, "other")], nativeListed: true });
    await say(h, A3, AN, "for a session of the engine that stalls");
    await h.service.set(ORG, AN, { repo: "acme/app", paths: ["src/**"], stage: "implement" });
    await reported(h, { sessions: [billing, native(NATIVE_2, "other")], nativeListed: false });
    expect(await left(h)).toEqual({ notes: 1, claims: 1 });
    // An older agent says nothing: a list that names a native session is the engine's answer, as before.
    await reported(h, { sessions: [billing, native(NATIVE_2, "other")] });
    expect(await left(h)).toEqual({ notes: 0, claims: 0 });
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
