import { afterEach, describe, expect, it } from "bun:test";
import type { MuxSession } from "@pdmux/protocol";

import { AgentIngestService } from "../agents/agent-ingest.service";
import { SessionAutomationChoice } from "../automation/session-automation-choice.entity";
import { tmux } from "../claims/testing/claims-harness";
import { Host } from "../hosts/host.entity";
import { NoteWaiting } from "./note-waiting";
import { SessionNote, SessionNoteMute } from "./session-note.entity";
import { HOST_A, closedByDefault, ORG, callsHarness, closeCalls, doing, person, targetOf, writer, type CallsHarness } from "./testing/note-calls-harness";
import { ref } from "./testing/notes-harness";

/** From a host's report to the notice and the wake, over the code that reads every agent's. */

const open: CallsHarness[] = [];
afterEach(() => closeCalls(open));

const A3 = ref(HOST_A, "tmux", "$3");
const MINUTE = 60_000;

/** `$3` idle, allowed to wake, with one note that waits. */
async function harness(): Promise<CallsHarness> {
  const h = await callsHarness();
  open.push(h);
  await h.report(HOST_A, [tmux("$3", "w3")]);
  await h.dispatch.setEnabled(ORG, HOST_A, targetOf(A3), true, person);
  await h.dispatch.setWakeOnNotes(ORG, HOST_A, targetOf(A3), true, person);
  await h.notes.send(ORG, A3, writer("w9"), "for the session");
  return h;
}

/** The host's frame goes through the ingest, as the app has it once `connectNoteCalls` gave it the two. */
function ingestOf(h: CallsHarness, organizationId = ORG): (sessions: MuxSession[]) => Promise<void> {
  const ingest = new AgentIngestService(
    { getById: async () => ({ id: HOST_A, organizationId, label: "build-01" }), applyHeartbeat: (hostId: string, beat: { sessions?: MuxSession[] }) => h.report(hostId, beat.sessions ?? []) } as never,
    { recordHeartbeat: async () => null } as never, {} as never, { resolve: async () => ({ metricStepSec: 10 }) } as never,
    { publish: () => undefined } as never, {} as never, {} as never, {} as never, {} as never,
  );
  ingest.setNoteCalls(h.calls);
  return async (sessions) => {
    const heartbeat = { ts: Math.floor(h.clock.now / 1000), resource: {}, sessions };
    expect(await ingest.handle(HOST_A, { type: "heartbeat", heartbeat }, h.clock.now)).toMatchObject({ ok: true, type: "heartbeat" });
  };
}

/** Reports every 5 seconds for a minute and a half that show `$3` idle. */
async function idle(h: CallsHarness, report: (sessions: MuxSession[]) => Promise<void>): Promise<void> {
  const since = h.clock.now;
  for (const end = h.clock.now + 1.5 * MINUTE; h.clock.now < end; h.clock.now += 5_000) await report([doing(tmux("$3", "w3"), "idle", since)]);
}

describe("[TC-PDCOORD-204] a host's report reaches the notice and the wake, in its own organization alone", () => {
  it("[TC-PDCOORD-204] one notice and one wake for the note that waits", async () => {
    const h = await harness();
    await idle(h, ingestOf(h));
    expect(h.notified.map((notice) => notice.event)).toEqual(["note.waiting"]);
    expect((await h.wakes()).map((row) => [row.hostId, row.sessionKey])).toEqual([[HOST_A, "$3"]]);
  });

  it("[TC-PDCOORD-204] what an organization the host left behind holds for it sets off nothing", async () => {
    const h = await harness();
    // The host is another organization's now, one that is closed by default; the note and the switch were given by the old one.
    await closedByDefault(h, "org-2");
    await h.db.getRepository(Host).update({ id: HOST_A }, { organizationId: "org-2" });
    await idle(h, ingestOf(h, "org-2"));
    expect([h.notified, await h.wakes()]).toEqual([[], []]);
    // Its own switch, with the old organization's note: still nothing of its own waits.
    await h.db.getRepository(SessionAutomationChoice).update({ hostId: HOST_A }, { organizationId: "org-2" });
    await idle(h, ingestOf(h, "org-2"));
    expect([h.notified, await h.wakes()]).toEqual([[], []]);
    // And its own note under the old organization's switch wakes nobody, but a person hears of it.
    await h.db.getRepository(SessionAutomationChoice).update({ hostId: HOST_A }, { organizationId: ORG });
    await h.db.getRepository(SessionNote).update({ hostId: HOST_A }, { organizationId: "org-2" });
    await idle(h, ingestOf(h, "org-2"));
    expect([h.notified.length, await h.wakes()]).toEqual([1, []]);
  });

  it("[TC-PDCOORD-204] the switch is not turned on for a host of another organization", async () => {
    const h = await harness();
    await expect(h.dispatch.setWakeOnNotes("org-2", HOST_A, targetOf(A3), true, person)).rejects.toMatchObject({ code: "HOST_NOT_FOUND" });
  });

  it("[TC-PDCOORD-204] a note read in the moment it would be told of is not told of", async () => {
    const h = await harness();
    const notes = h.db.getRepository(SessionNote);
    const racing = Object.assign(Object.create(notes) as typeof notes, {
      update: async (...args: Parameters<typeof notes.update>) => { await h.notes.ackAll(ORG, A3); return notes.update(...args); },
    });
    const told: unknown[] = [];
    const waiting = new NoteWaiting(racing, h.db.getRepository(SessionNoteMute), { emit: async (notice) => { told.push(notice); }, withdraw: () => undefined }, () => h.clock.now);
    await idle(h, (sessions) => waiting.noteHeartbeat({ id: HOST_A, label: "build-01", organizationId: ORG, reportedAt: h.clock.now / 1000, receivedAt: h.clock.now }, sessions));
    expect(told).toEqual([]);
  });
});
