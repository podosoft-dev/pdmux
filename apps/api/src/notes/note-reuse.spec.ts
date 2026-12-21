import { afterEach, describe, expect, it } from "bun:test";
import type { MuxSession } from "@pdmux/protocol";

import { AgentIngestService } from "../agents/agent-ingest.service";
import { HOST_A, HOST_B, ORG, tmux } from "../claims/testing/claims-harness";
import { Host } from "../hosts/host.entity";
import { notesHarness, ref, type NotesHarness } from "./testing/notes-harness";

const open: NotesHarness[] = [];
afterEach(async () => {
  for (const h of open.splice(0)) await h.close();
});

const sender = ref(HOST_A, "tmux", "$0");
const target = ref(HOST_B, "tmux", "$0");
const first = { ...tmux("$0", "build"), createdAt: 1_797_000_000 };
const next = { ...first, createdAt: first.createdAt + 60 };

async function harness(session: MuxSession = first): Promise<NotesHarness> {
  const h = await notesHarness(30);
  open.push(h);
  await h.report(HOST_A, [first]);
  await h.report(HOST_B, [session]);
  return h;
}

async function beat(h: NotesHarness, sessions: MuxSession[]): Promise<void> {
  h.clock.now += 5000;
  await h.report(HOST_B, sessions);
  await h.notes.noteHeartbeat(HOST_B, sessions);
}

const send = async (h: NotesHarness, text: string, from = sender, to = target): Promise<string> =>
  (await h.notes.send(ORG, to, await h.notes.sessionSender(ORG, from), text)).id;

describe("[TC-PDCOORD-214] tmux gives the next session the same number between two reports", () => {
  it("[TC-PDCOORD-214] ends both sides of the old exchange, even with the same name and no report without the number", async () => {
    const h = await harness();
    const old = await send(h, "old");
    const reply = await send(h, "from old", target, sender);
    await h.notes.setAccepting(ORG, target, false);
    await beat(h, [next]);
    const endedAt = new Date(h.clock.now);
    expect(await h.notes.read(ORG, target)).toEqual({ notes: [], unread: 0, more: 0, accepting: true });
    expect(await h.notes.ack(ORG, target, [old], "session")).toBe(0);
    expect(await h.notes.sent(ORG, target, [reply], 20)).toEqual({ notes: [], more: 0 });
    expect((await h.notes.sent(ORG, sender, [old], 20)).notes).toMatchObject([{ fate: "ended", at: endedAt.toISOString(), toName: "build" }]);
    await expect(h.notes.replyTarget(ORG, target, old)).rejects.toMatchObject({ code: "NOTE_NOT_FOUND" });
    await expect(h.notes.replyTarget(ORG, sender, reply)).rejects.toMatchObject({ code: "NOTE_SESSION_NOT_FOUND" });
    expect((await h.notes.exchange(ORG, target, { endedAt })).notes.map((note) => note.id).sort()).toEqual([old, reply].sort());
    const current = await send(h, "new");
    expect((await h.notes.list(ORG, target)).notes.map((note) => note.id)).toEqual([current]);
    expect(await h.notes.ackAll(ORG, target)).toBe(1);
  });

  it("[TC-PDCOORD-214] a rename and a missing time leave the old notes and mute alone, including after upgrading the agent", async () => {
    const h = await harness(tmux("$0"));
    const old = await send(h, "old");
    await h.notes.setAccepting(ORG, target, false);
    for (const session of [tmux("$0", "legacy"), first, { ...first, name: "renamed" }, tmux("$0", "renamed")]) {
      await beat(h, [session]);
      expect(await h.notes.read(ORG, target)).toMatchObject({ unread: 1, accepting: false });
      expect((await h.notes.sent(ORG, sender, [old], 20)).notes[0]?.toName).toBe(session.name);
    }
    await beat(h, [next]);
    expect(await h.notes.read(ORG, target)).toMatchObject({ unread: 0, accepting: true });
    expect((await h.notes.sent(ORG, sender, [old], 20)).notes[0]).toMatchObject({ fate: "ended", toName: "renamed" });
  });

  it("[TC-PDCOORD-214] a capped report still proves replacement, and a report being handled leaves new notes alone", async () => {
    const h = await harness();
    const old = await send(h, "old");
    const reply = await send(h, "from old", target, sender);
    // The new report was stored but the notes have not yet heard of it.
    const sessions = [next, ...Array.from({ length: 255 }, (_, i) => tmux(`$${i + 1}`))];
    await h.report(HOST_B, sessions);
    expect((await h.notes.list(ORG, target)).unread).toBe(0);
    expect(await h.notes.ack(ORG, target, [old], "session")).toBe(0);
    expect(await h.notes.ackAll(ORG, target)).toBe(0);
    expect((await h.notes.sent(ORG, target, undefined, 20)).notes).toHaveLength(0);
    await expect(h.notes.replyTarget(ORG, target, old)).rejects.toMatchObject({ code: "NOTE_NOT_FOUND" });
    await expect(h.notes.replyTarget(ORG, sender, reply)).rejects.toMatchObject({ code: "NOTE_SESSION_NOT_FOUND" });
    const mine = await send(h, "mine");
    const sent = await send(h, "from new", target, sender);
    await h.notes.setAccepting(ORG, target, false);
    await h.notes.noteHeartbeat(HOST_B, sessions);
    expect((await h.notes.list(ORG, target)).notes.map((note) => note.id)).toEqual([mine]);
    expect((await h.notes.sent(ORG, target, undefined, 20)).notes.map((note) => note.id)).toEqual([sent]);
    expect((await h.notes.sent(ORG, sender, [old], 20)).notes[0]?.fate).toBe("ended");
    expect(await h.notes.isMuted(target)).toBe(true);
  });

  it("[TC-PDCOORD-214] zero retention removes the old note without deleting a new one", async () => {
    const h = await harness();
    h.retention.days = 0;
    await send(h, "old");
    await h.report(HOST_B, [next]);
    const mine = await send(h, "mine");
    await h.notes.noteHeartbeat(HOST_B, [next]);
    expect((await h.noteRows()).map((note) => note.id)).toEqual([mine]);
  });

  it("[TC-PDCOORD-214] updates to an overlap on the new session cannot rewrite the old exchange", async () => {
    const h = await harness();
    await h.notes.leaveOverlap(ORG, target, "first overlap", "same", "session:x");
    await h.notes.setAccepting(ORG, target, false);
    await h.report(HOST_B, [next]);
    expect((await h.notes.targets(ORG, HOST_B, {}, 2)).targets).toContainEqual({ ...target, name: next.name, hostLabel: "build-02" });
    await h.notes.leaveOverlap(ORG, target, "next overlap", "same", "session:x");
    await h.notes.noteHeartbeat(HOST_B, [next]);
    expect((await h.notes.list(ORG, target)).notes.map((note) => note.text)).toEqual(["next overlap"]);
    expect((await h.notes.exchange(ORG, target, { endedAt: new Date(h.clock.now) })).notes.map((note) => note.text)).toEqual(["first overlap"]);
  });

  it("[TC-PDCOORD-214] on upgrade, the previous stored report identifies an older row with no time of its own", async () => {
    const h = await harness(tmux("$0"));
    await send(h, "legacy");
    await h.report(HOST_B, [first]);
    const ingest = new AgentIngestService(
      { getById: (id: string) => h.db.getRepository(Host).findOneByOrFail({ id }),
        applyHeartbeat: (id: string, report: { sessions: MuxSession[] }) => h.report(id, report.sessions) } as never,
      { recordHeartbeat: async () => null } as never, {} as never, { resolve: async () => ({ metricStepSec: 10 }) } as never,
      { publish: () => undefined } as never, {} as never, {} as never, {} as never, {} as never,
    );
    ingest.setNotes(h.notes);
    const heartbeat = { ts: Math.floor(h.clock.now / 1000), resource: {}, sessions: [next] };
    expect(await ingest.handle(HOST_B, { type: "heartbeat", heartbeat })).toMatchObject({ ok: true });
    expect((await h.notes.list(ORG, target)).unread).toBe(0);
  });
});
