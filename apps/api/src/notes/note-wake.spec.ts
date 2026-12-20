import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { Elysia } from "elysia";
import "reflect-metadata";
import { DataSource, type QueryRunner } from "typeorm";

import { renderError } from "../app";
import { automationHttpPlugin } from "../automation/automation.http";
import { noteLine } from "../automation/note-line";
import { SessionAutomation } from "../automation/session-automation.entity";
import { SessionDispatch } from "../automation/session-dispatch.entity";
import { tmux } from "../claims/testing/claims-harness";
import { AppException } from "../common/app-exception";
import { ServiceRegistry, type AppContext } from "../core/services";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import { Host } from "../hosts/host.entity";
import type { HostView } from "../hosts/host-view";
import { WakeOnSessionNotes1797400900000 } from "../migrations/1797400900000-WakeOnSessionNotes";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { WAKE_LIMITS, wakeId } from "./note-wake";
import { SessionNote } from "./session-note.entity";
import { HOST_A, HOST_B, ORG, callsHarness, closeCalls, closedByDefault, doing, person, targetOf, writer, type CallsHarness, type CallsProcess } from "./testing/note-calls-harness";
import { ref } from "./testing/notes-harness";

/** The switch that lets a note wake its session, and everything that bounds it. */

const open: CallsHarness[] = [];
afterEach(() => closeCalls(open));

const A3 = ref(HOST_A, "tmux", "$3");
const B9 = ref(HOST_B, "tmux", "$9");
const MINUTE = 60_000;
const SECRET = "delete everything";

/** `$3` idle on two beats for a minute, with the switch as `on` says. */
async function harness(on = true): Promise<CallsHarness> {
  const h = await callsHarness();
  open.push(h);
  if (on) {
    await h.dispatch.setEnabled(ORG, HOST_A, targetOf(A3), true, person);
    await h.dispatch.setWakeOnNotes(ORG, HOST_A, targetOf(A3), true, person);
  }
  await idleBeats(h);
  return h;
}

/** Two beats, 5 seconds apart, that show `$3` idle for a minute; `extra` is what else its host says. */
async function idleBeats(h: CallsHarness, extra: Parameters<typeof doing>[3] = {}, on?: CallsProcess): Promise<void> {
  const since = h.clock.now - MINUTE;
  for (let beat = 0; beat < 2; beat += 1) {
    h.clock.now += 5_000;
    await h.beat(HOST_A, [doing(tmux("$3", "w3"), "idle", since, extra)], on);
  }
  await h.drain(on);
}

/** The session reads its notes in the turn the wake began, and is idle again. */
async function reads(h: CallsHarness): Promise<void> {
  await h.notes.ackAll(ORG, A3);
  h.live.clear();
}

const send = (h: CallsHarness, text = SECRET) => h.notes.send(ORG, A3, writer("w9"), text);
const codes = async (h: CallsHarness) => (await h.wakes()).map((row) => [row.status, row.code]);

describe("[TC-PDCOORD-191] with the organization's default off, a session nobody switched on is never woken", () => {
  it("[TC-PDCOORD-191] neither a new session nor one where only automated input is allowed", async () => {
    const h = await harness(false);
    await closedByDefault(h);
    expect(await h.dispatch.switches(ORG, HOST_A, targetOf(A3))).toEqual({ enabled: false, enabledFrom: "organization", wakeOnNotes: false, wakeOnNotesFrom: "organization" });
    await send(h);
    await idleBeats(h);
    await h.dispatch.setEnabled(ORG, HOST_A, targetOf(A3), true, person);
    expect(await h.dispatch.switches(ORG, HOST_A, targetOf(A3))).toEqual({ enabled: true, enabledFrom: "session", wakeOnNotes: false, wakeOnNotesFrom: "organization" });
    await idleBeats(h);
    expect([await h.wakes(), h.typed, h.frames]).toEqual([[], [], []]);
  });

  it("[TC-PDCOORD-191] the switch needs automated input and goes with it, and what was chosen holds when that is on again", async () => {
    const h = await harness(false);
    await closedByDefault(h);
    const on = () => h.dispatch.setWakeOnNotes(ORG, HOST_A, targetOf(A3), true, person);
    await expect(on()).rejects.toMatchObject({ code: "SESSION_AUTOMATION_OFF" });
    await h.dispatch.setEnabled(ORG, HOST_A, targetOf(A3), true, person);
    await on();
    const chosen = { enabled: true, enabledFrom: "session", wakeOnNotes: true, wakeOnNotesFrom: "session" } as const;
    expect(await h.dispatch.switches(ORG, HOST_A, targetOf(A3))).toEqual(chosen);
    const [shown] = await h.dispatch.decorate(ORG, [{ id: HOST_A, sessions: [tmux("$3", "w3")] } as unknown as HostView]);
    expect(shown?.sessions?.map((session) => session.automation)).toEqual([{ ...chosen, lease: null, pending: null }]);
    await h.dispatch.setEnabled(ORG, HOST_A, targetOf(A3), false, person);
    expect(await h.dispatch.switches(ORG, HOST_A, targetOf(A3))).toMatchObject({ enabled: false, wakeOnNotes: false });
    await h.dispatch.setEnabled(ORG, HOST_A, targetOf(A3), true, person);
    expect(await h.dispatch.switches(ORG, HOST_A, targetOf(A3))).toEqual(chosen);
  });
});

describe("[TC-PDCOORD-207] a session nobody decided for is woken by the organization's default", () => {
  it("[TC-PDCOORD-207] it is, with the same limits, and one a person switched off or took out of automated input is not", async () => {
    const h = await harness(false);
    expect(await h.dispatch.switches(ORG, HOST_A, targetOf(A3))).toEqual({ enabled: true, enabledFrom: "organization", wakeOnNotes: true, wakeOnNotesFrom: "organization" });
    await send(h);
    await idleBeats(h);
    expect([h.typed.map((entry) => entry.text), await codes(h)]).toEqual([[noteLine(1, null)], [["done", "ok"]]]);
    await reads(h);
    await send(h, "soon after");
    await idleBeats(h);
    expect(h.typed).toHaveLength(1);
    const offs: [string, (h: CallsHarness) => Promise<unknown>][] = [
      ["wake off", (off) => off.dispatch.setWakeOnNotes(ORG, HOST_A, targetOf(A3), false, person)],
      ["input off", (off) => off.dispatch.setEnabled(ORG, HOST_A, targetOf(A3), false, person)],
    ];
    for (const [name, switchOff] of offs) {
      const off = await harness(false);
      await switchOff(off);
      await send(off);
      await idleBeats(off);
      await idleBeats(off, {}, off.process());
      expect([name, await off.wakes(), off.typed]).toEqual([name, [], []]);
    }
  });

  it("[TC-PDCOORD-207] a wake that is queued is not sent once a person switched the session's wake off", async () => {
    const h = await harness(false);
    await send(h);
    const since = h.clock.now - MINUTE;
    for (let beat = 0; beat < 2; beat += 1) {
      h.clock.now += 5_000;
      await h.beat(HOST_A, [doing(tmux("$3", "w3"), "idle", since)]);
    }
    expect(await codes(h)).toEqual([["queued", null]]);
    await h.dispatch.setWakeOnNotes(ORG, HOST_A, targetOf(A3), false, person);
    await h.drain();
    expect([h.typed, (await h.wakes()).map((row) => row.code)]).toEqual([[], ["WAKE_OFF"]]);
  });

  it("[TC-PDCOORD-207] a report asks the database nothing while no session was idle long enough, once while no note waits, and once more nothing for a note a wake covered", async () => {
    const h = await harness(false);
    const host = await h.db.getRepository(Host).findOneByOrFail({ id: HOST_A });
    const idle = { since: h.clock.now - MINUTE };
    const asked = async (state = "idle"): Promise<number> => {
      const seen = spyOn(h.db.logger, "logQuery");
      try {
        h.clock.now += 5_000;
        const beat = { id: host.id, label: host.label, organizationId: host.organizationId, reportedAt: h.clock.now / 1000, receivedAt: h.clock.now };
        await h.wake.noteHeartbeat(beat, [doing(tmux("$3", "w3"), state, idle.since), doing(tmux("$5", "w5"), state, idle.since), doing(tmux("$6", "w6"), state, idle.since)]);
        return seen.mock.calls.length;
      } finally {
        seen.mockRestore();
      }
    };
    expect(await asked("busy")).toBe(0);
    expect(await asked()).toBe(0);
    expect(await asked()).toBe(1);
    await h.report(HOST_A, [doing(tmux("$3", "w3"), "idle", idle.since), doing(tmux("$5", "w5"), "idle", idle.since)]);
    await send(h);
    await asked();
    await h.drain();
    expect(h.typed).toHaveLength(1);
    // One beat reads the wake that covers the note; the ones after it know.
    await asked();
    for (let beat = 0; beat < 3; beat += 1) expect([beat, await asked()]).toEqual([beat, 1]);
    await h.dispatch.setWakeOnNotes(ORG, HOST_A, targetOf(A3), false, person);
    await send(h, "one more");
    // The waiting notes, the organization's settings and the choices: what is off costs no read of its own.
    for (let beat = 0; beat < 3; beat += 1) expect([beat, await asked()]).toEqual([beat, 3]);
    h.state.serverOn = false;
    expect(await asked()).toBe(1);
  });
});

describe("[TC-PDCOORD-208] with the organization's wake default off, only a session a person switched on is woken", () => {
  it("[TC-PDCOORD-208] an undecided one takes automated input and is left asleep; switching it on wakes it", async () => {
    const h = await harness(false);
    await h.settings.update(ORG, { wakeOnNotesDefault: false });
    await send(h);
    await idleBeats(h);
    expect(await h.dispatch.switches(ORG, HOST_A, targetOf(A3))).toMatchObject({ enabled: true, wakeOnNotes: false, wakeOnNotesFrom: "organization" });
    expect([await h.wakes(), h.typed]).toEqual([[], []]);
    await h.dispatch.setWakeOnNotes(ORG, HOST_A, targetOf(A3), true, person);
    await idleBeats(h);
    expect(h.typed).toHaveLength(1);
  });

  it("[TC-PDCOORD-208] turning the default off stops a wake that was queued by it", async () => {
    const h = await harness(false);
    await send(h);
    const since = h.clock.now - MINUTE;
    for (let beat = 0; beat < 2; beat += 1) {
      h.clock.now += 5_000;
      await h.beat(HOST_A, [doing(tmux("$3", "w3"), "idle", since)]);
    }
    await h.settings.update(ORG, { wakeOnNotesDefault: false });
    await h.drain();
    expect([h.typed, (await h.wakes()).map((row) => row.code)]).toEqual([[], ["WAKE_OFF"]]);
  });
});

describe("[TC-PDCOORD-209] a note from before the upgrade wakes nobody by the default", () => {
  /** A note as the migration leaves the ones that were there. */
  const earlier = async (h: CallsHarness): Promise<void> => {
    const note = await send(h, "from before");
    await h.db.getRepository(SessionNote).update({ id: note.id }, { wakesByDefault: false });
  };

  it("[TC-PDCOORD-209] not on the first reports after it nor later, until a new note comes", async () => {
    const h = await harness(false);
    await earlier(h);
    for (let round = 0; round < 3; round += 1) {
      await idleBeats(h, {}, h.process());
      h.clock.now += WAKE_LIMITS.apartMs;
    }
    expect([await h.wakes(), h.typed]).toEqual([[], []]);
    await send(h, "a new one");
    await idleBeats(h);
    // The sentence counts the older one too: the session reads both.
    expect(h.typed.map((entry) => entry.text)).toEqual([noteLine(2, null)]);
  });

  it("[TC-PDCOORD-209] a session a person switched on is woken for it, as it was before", async () => {
    const h = await harness(false);
    await earlier(h);
    await h.dispatch.setWakeOnNotes(ORG, HOST_A, targetOf(A3), true, person);
    await idleBeats(h);
    expect(h.typed).toHaveLength(1);
  });
});

describe("[TC-PDCOORD-192] a switched-on idle session is woken once, with the button's sentence", () => {
  it("[TC-PDCOORD-192] one wake for all the notes that wait, with no text and no name in it", async () => {
    const h = await harness();
    await send(h);
    await h.notes.send(ORG, A3, { kind: "run", key: "run:1", name: "nightly" }, SECRET);
    // It wakes nobody by itself, and is one of the unread notes the sentence counts.
    await h.notes.send(ORG, A3, { kind: "person", key: "person:u1", name: "Pat" }, "from a person");
    await idleBeats(h);
    expect(h.typed).toEqual([{ to: `session:${HOST_A}/tmux/$3`, text: noteLine(3, null) }]);
    expect(await codes(h)).toEqual([["done", "ok"]]);
    for (const foreign of [SECRET, "w9", "nightly", "Pat", "build-0"]) expect(h.typed[0]?.text).not.toContain(foreign);
  });

  it("[TC-PDCOORD-192] only after two beats that show it idle, and for thirty seconds", async () => {
    const h = await harness();
    await send(h);
    const beat = async (since: number) => {
      h.clock.now += 5_000;
      await h.beat(HOST_A, [doing(tmux("$3", "w3"), "idle", since)]);
      await h.drain();
      return (await h.wakes()).length;
    };
    const restarted = h.clock.now;
    // It was working in between: the idle time starts over, and is too short for five beats.
    for (let past = 5_000; past < WAKE_LIMITS.idleMs; past += 5_000) expect([past, await beat(restarted)]).toEqual([past, 0]);
    expect(await beat(restarted)).toBe(1);
    // A first beat alone wakes nobody, however long the idle time it reports.
    const other = await harness();
    await send(other);
    const fresh = other.process();
    await other.beat(HOST_A, [doing(tmux("$3", "w3"), "idle", other.clock.now - 10 * MINUTE)], fresh);
    expect(await other.wakes()).toEqual([]);
  });

  it("[TC-PDCOORD-192] pdmux's overlap note and a person's note wake nobody, nor does one in a session with notes off", async () => {
    const h = await harness();
    await h.notes.leaveOverlap(ORG, A3, "Two sessions claimed overlapping paths.", "shape", "session:other");
    await h.notes.send(ORG, A3, { kind: "person", key: "person:u1", name: "Pat" }, "from a person");
    await idleBeats(h);
    await send(h);
    await h.notes.setAccepting(ORG, A3, false);
    await idleBeats(h);
    expect(await h.wakes()).toEqual([]);
  });
});

describe("[TC-PDCOORD-193] two sessions that write to each other wake each other three times, ten minutes apart", () => {
  it("[TC-PDCOORD-193] then no more until a person types there", async () => {
    const h = await harness();
    await h.dispatch.setEnabled(ORG, HOST_B, targetOf(B9), true, person);
    await h.dispatch.setWakeOnNotes(ORG, HOST_B, targetOf(B9), true, person);
    const start = h.clock.now;
    let typedAt: number | undefined;
    const woken: number[] = [];
    // Each answers every wake with a note to the other, for two hours and nobody there.
    const round = async (until: number) => {
      while (h.clock.now < until) {
        h.clock.now += 30_000;
        const since = h.clock.now - MINUTE;
        for (const host of [HOST_A, HOST_B]) {
          const session = host === HOST_A ? tmux("$3", "w3") : tmux("$9", "w9");
          await h.beat(host, [doing(session, "idle", since, typedAt === undefined ? {} : { humanInputAt: Math.floor(typedAt / 1000) })]);
          h.clock.now += 1_000;
          await h.beat(host, [doing(session, "idle", since, typedAt === undefined ? {} : { humanInputAt: Math.floor(typedAt / 1000) })]);
        }
        const before = h.typed.length;
        await h.drain();
        for (const { to } of h.typed.slice(before)) {
          woken.push(h.clock.now);
          const [mine, other, name] = to.includes(HOST_A) ? [A3, B9, "w3"] as const : [B9, A3, "w9"] as const;
          await h.notes.ackAll(ORG, mine);
          await h.notes.send(ORG, other, writer(name, mine.hostId, mine.sessionKey), `again ${woken.length}`);
        }
      }
    };
    await send(h);
    await round(start + 120 * MINUTE);
    const perSession = async (sessionKey: string) => (await h.wakes()).filter((row) => row.sessionKey === sessionKey && row.sentAt !== null).map((row) => row.createdAt.getTime());
    for (const key of ["$3", "$9"]) {
      const times = await perSession(key);
      expect([key, times.length]).toEqual([key, 3]);
      for (const [index, time] of times.slice(1).entries()) expect(time - (times[index] ?? 0)).toBeGreaterThanOrEqual(WAKE_LIMITS.apartMs);
    }
    expect(h.typed).toHaveLength(6);
    // A person types in both: the count starts over, and the bounds with it.
    typedAt = h.clock.now;
    await round(typedAt + 120 * MINUTE);
    for (const key of ["$3", "$9"]) expect([key, (await perSession(key)).length]).toEqual([key, 6]);
  });
});

describe("[TC-PDCOORD-194] one note wakes a session once, and one read in time wakes nobody", () => {
  it("[TC-PDCOORD-194] a note the session left unread wakes it once, however long it waits; a newer one wakes it again", async () => {
    const h = await harness();
    await send(h);
    for (let turn = 0; turn < 4; turn += 1) {
      await idleBeats(h);
      h.clock.now += 11 * MINUTE;
    }
    expect(await h.wakes()).toHaveLength(1);
    await send(h, "newer");
    await idleBeats(h);
    expect(h.typed.map(({ text }) => text)).toEqual([noteLine(1, null), noteLine(2, null)]);
  });

  it("[TC-PDCOORD-194] an older note the session left unread while it read the newest wakes it no more", async () => {
    const h = await harness();
    await send(h, "older");
    h.clock.now += 1_000;
    const newest = await send(h, "newest");
    await idleBeats(h);
    await h.notes.ack(ORG, A3, [newest.id], "session");
    h.clock.now += 11 * MINUTE;
    await idleBeats(h);
    expect(h.typed).toHaveLength(1);
  });

  it("[TC-PDCOORD-194] what was queued is taken back when the notes were read, or the session changed, before it went out", async () => {
    const changes: [string, (h: CallsHarness) => Promise<unknown>][] = [
      ["NOTES_READ", (h) => h.notes.ackAll(ORG, A3)],
      ["WAKE_OFF", (h) => h.dispatch.setWakeOnNotes(ORG, HOST_A, targetOf(A3), false, person)],
      ["WAKE_NOT_IDLE", (h) => h.report(HOST_A, [doing(tmux("$3", "w3"), "busy", h.clock.now)])],
      ["WAKE_NOT_IDLE", (h) => h.report(HOST_A, [doing(tmux("$3", "w3"), "idle", h.clock.now - MINUTE, { background: { agents: 1, others: 0 } })])],
      ["WAKE_TYPED", (h) => h.report(HOST_A, [doing(tmux("$3", "w3"), "idle", h.clock.now - MINUTE, { humanInputAt: Math.floor(h.clock.now / 1000) - 5 })])],
    ];
    for (const [code, change] of changes) {
      const h = await harness();
      await send(h);
      const since = h.clock.now - MINUTE;
      for (let beat = 0; beat < 2; beat += 1) {
        h.clock.now += 5_000;
        await h.beat(HOST_A, [doing(tmux("$3", "w3"), "idle", since)]);
      }
      expect(await codes(h)).toEqual([["queued", null]]);
      await change(h);
      await h.drain();
      expect([await codes(h), h.frames]).toEqual([[["expired", code]], []]);
    }
  });
});

describe("[TC-PDCOORD-195] a session somebody uses, or that works, is not woken", () => {
  it("[TC-PDCOORD-195] not for two minutes after a person typed or answered there", async () => {
    for (const field of ["humanInputAt", "humanAnswerAt"] as const) {
      const h = await harness();
      await send(h);
      const at = Math.floor(h.clock.now / 1000);
      while (h.clock.now < (at + 1) * 1000 + WAKE_LIMITS.quietMs - 10_000) await idleBeats(h, { [field]: at });
      expect([field, await h.wakes()]).toEqual([field, []]);
      h.clock.now += 10_000;
      await idleBeats(h, { [field]: at });
      expect([field, h.typed.length]).toEqual([field, 1]);
    }
  });

  it("[TC-PDCOORD-195] not while its subagents work, and not in any state but idle", async () => {
    const h = await harness();
    await send(h);
    await idleBeats(h, { background: { agents: 1, others: 0 } });
    for (const state of ["busy", "waiting", "draft", "shell", "program", "unknown"]) {
      const since = h.clock.now - 10 * MINUTE;
      for (let beat = 0; beat < 3; beat += 1) {
        h.clock.now += 5_000;
        await h.beat(HOST_A, [doing(tmux("$3", "w3"), state, since)]);
      }
    }
    expect(await h.wakes()).toEqual([]);
    // Other background work (a server it started) does not hold it.
    await idleBeats(h, { background: { agents: 0, others: 3 } });
    expect(h.typed).toHaveLength(1);
  });

  it("[TC-PDCOORD-195] not while a run holds it, and then once the run lets go", async () => {
    const h = await harness();
    await h.dispatch.lease(ORG, HOST_A, targetOf(A3), { id: "owner", name: "Run", via: "flow" });
    await send(h);
    await idleBeats(h);
    expect([await h.wakes(), h.typed]).toEqual([[], []]);
    await h.dispatch.setEnabled(ORG, HOST_A, targetOf(A3), false, person);
    await h.dispatch.setEnabled(ORG, HOST_A, targetOf(A3), true, person);
    await h.dispatch.setWakeOnNotes(ORG, HOST_A, targetOf(A3), true, person);
    await idleBeats(h);
    expect(h.typed).toHaveLength(1);
  });
});

describe("[TC-PDCOORD-196] a restart forgets no wake", () => {
  it("[TC-PDCOORD-196] the spacing and the count hold in a new process, and turning the switch off and on resets neither", async () => {
    const h = await harness();
    for (let wake = 1; wake <= 3; wake += 1) {
      const process = h.process();
      await send(h, `note ${wake}`);
      await idleBeats(h, {}, process);
      expect(h.typed).toHaveLength(wake);
      await reads(h);
      await send(h, `soon after ${wake}`);
      await idleBeats(h, {}, h.process());
      expect(h.typed).toHaveLength(wake);
      await reads(h);
      h.clock.now += WAKE_LIMITS.apartMs;
    }
    await h.dispatch.setEnabled(ORG, HOST_A, targetOf(A3), false, person);
    await h.dispatch.setEnabled(ORG, HOST_A, targetOf(A3), true, person);
    await h.dispatch.setWakeOnNotes(ORG, HOST_A, targetOf(A3), true, person);
    await send(h, "a fourth");
    await idleBeats(h, {}, h.process());
    expect(h.typed).toHaveLength(3);
    expect(await h.wakes()).toHaveLength(3);
    const typedAt = h.clock.now;
    h.clock.now += 3 * MINUTE;
    await idleBeats(h, { humanInputAt: Math.floor(typedAt / 1000) }, h.process());
    expect(h.typed).toHaveLength(4);
  });

  it("[TC-PDCOORD-196] a prompt an older agent reports as a person's, but pdmux sent, does not start the count over", async () => {
    const h = await harness();
    for (let wake = 1; wake <= 4; wake += 1) {
      const [last] = (await h.wakes()).slice(-1);
      await send(h, `note ${wake}`);
      await idleBeats(h, last?.sentAt ? { humanInputAt: Math.floor(last.sentAt.getTime() / 1000) } : {});
      await reads(h);
      h.clock.now += WAKE_LIMITS.apartMs;
    }
    expect(h.typed).toHaveLength(3);
  });

  it("[TC-PDCOORD-203] nor does one whose answer was lost: the host reports its sentence, and pdmux knows only that it sent one", async () => {
    const h = await harness();
    for (let wake = 1; wake <= 5; wake += 1) {
      const [last] = (await h.wakes()).slice(-1);
      await send(h, `note ${wake}`);
      const since = h.clock.now - MINUTE;
      for (let beat = 0; beat < 2; beat += 1) {
        h.clock.now += 5_000;
        await h.beat(HOST_A, [doing(tmux("$3", "w3"), "idle", since, last?.sentAt ? { humanInputAt: Math.floor(last.sentAt.getTime() / 1000) } : {})]);
      }
      for (const id of h.queued.splice(0)) await h.dispatch.run({ id });
      const [sent] = (await h.wakes()).slice(-1);
      // The agent typed it and was gone before it could say so.
      h.lost();
      if (sent?.status === "sent") await h.dispatch.settle(HOST_A, { commandId: sent.id, code: "AGENT_SILENT", message: "The agent did not answer before the deadline", lines: [] });
      await reads(h);
      h.clock.now += WAKE_LIMITS.apartMs;
    }
    expect(h.frames.filter((frame) => frame.type === "dispatch")).toHaveLength(3);
  });

  it("[TC-PDCOORD-196] two processes that read the same beats wake it once, also when they saw different newest notes", async () => {
    const h = await harness();
    const other = h.process();
    await idleBeats(h, {}, other);
    await send(h);
    const since = h.clock.now - MINUTE;
    h.clock.now += 5_000;
    const sessions = [doing(tmux("$3", "w3"), "idle", since)];
    const host = { id: HOST_A, label: "build-01", organizationId: ORG, reportedAt: h.clock.now / 1000 + 5, receivedAt: h.clock.now + 5_000 };
    await h.beat(HOST_A, sessions);
    await h.beat(HOST_A, sessions, other);
    h.clock.now += 5_000;
    await Promise.all([h.wake.noteHeartbeat(host, sessions), other.wake.noteHeartbeat(host, sessions)]);
    expect(await h.wakes()).toHaveLength(1);
    // The other process had seen a newer note, and recorded its own wake before it could read the first one's.
    const [row] = await h.wakes();
    const rows = h.db.getRepository(SessionDispatch);
    await rows.insert({ ...row, id: wakeId("another-note"), createdAt: new Date(h.clock.now) } as SessionDispatch);
    other.queued.push(wakeId("another-note"));
    await h.drain();
    h.live.clear();
    await h.drain(other);
    expect(h.typed).toHaveLength(1);
    expect((await codes(h)).sort()).toEqual([["done", "ok"], ["expired", "WAKE_TOO_SOON"]]);
  });
});

describe("[TC-PDCOORD-197] the fleet's pause and the session's switch stop it", () => {
  it("[TC-PDCOORD-197] nothing is recorded or typed while they stand, and a wake that was queued does not go out", async () => {
    const stops: [string, (h: CallsHarness) => Promise<unknown>, string][] = [
      ["paused", async (h) => { h.state.paused = true; }, "AUTOMATION_PAUSED"],
      ["server off", async (h) => { h.state.serverOn = false; }, "AUTOMATION_DISABLED"],
      ["session off", (h) => h.dispatch.setEnabled(ORG, HOST_A, targetOf(A3), false, person), "SESSION_AUTOMATION_OFF"],
    ];
    for (const [name, stop, code] of stops) {
      const before = await harness();
      await send(before);
      await stop(before);
      await idleBeats(before);
      expect([name, await before.wakes(), before.audited]).toEqual([name, [], []]);
      const after = await harness();
      await send(after);
      const since = after.clock.now - MINUTE;
      after.clock.now += 5_000;
      await after.beat(HOST_A, [doing(tmux("$3", "w3"), "idle", since)]);
      after.clock.now += 5_000;
      await after.beat(HOST_A, [doing(tmux("$3", "w3"), "idle", since)]);
      expect([name, await codes(after)]).toEqual([name, [["queued", null]]]);
      await stop(after);
      await after.drain();
      const [row] = await after.wakes();
      expect([name, after.typed, row?.status === "queued", [code, "SESSION_AUTOMATION_OFF"].includes(row?.code ?? "")]).toEqual([name, [], false, true]);
    }
  });

  it("[TC-PDCOORD-197] pdmux's own way in takes its sentence and nothing else", async () => {
    const h = await harness();
    const submit = (text: string) => h.dispatch.submit({ organizationId: ORG, hostId: HOST_A, target: targetOf(A3), action: "send", request: { text, submit: true }, caller: { id: "pdmux", name: "pdmux", via: "note" } });
    await expect(submit("ls")).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(submit(`${noteLine(1, null)}\nls`)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(await h.wakes()).toEqual([]);
  });
});

interface Switched {
  status: number;
  body: { enabled?: boolean; enabledFrom?: string; wakeOnNotes?: boolean; wakeOnNotesFrom?: string; error?: { code: string } };
  audited: { action: string; metadata?: unknown }[];
  needs: unknown[];
}

/** The existing automation route over the real service. */
async function set(h: CallsHarness, input: Record<string, unknown>, session: Record<string, unknown> = {}): Promise<Switched> {
  const audited: Switched["audited"] = [];
  const needs: unknown[] = [];
  const services = new ServiceRegistry();
  services.register(PDMUX, {
    auth: { requireSession: async () => ({ user: { id: "u-member", name: "Pat", email: "pat@example.test", role: "user" }, session: { activeOrganizationId: ORG }, ...session }) },
    database: { assertReady: () => undefined },
    audit: { recordRequest: async (action: string, _request: Request, _session: unknown, target: Record<string, unknown>) => { audited.push({ action, ...target }); } },
    access: { session: async (_session: unknown, _host: string, _key: string, need: unknown) => (needs.push(need), { homeScope: ORG, level: "home", via: "own" }) },
    sessionDispatch: h.dispatch,
  } as unknown as PdmuxServices);
  const plugin = new Elysia()
    .onError(({ code, error, path, set: out }) => (error instanceof AppException ? renderError(code, error, path, out) : undefined))
    .use(automationHttpPlugin({ services } as AppContext));
  const response = await plugin.handle(new Request(`http://pdmux.test/terminal/${HOST_A}/sessions/automation`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ backend: "tmux", tmuxId: "$3", ...input }),
  }));
  return { status: response.status, body: (await response.json()) as Switched["body"], audited, needs };
}

describe("[TC-PDCOORD-198] a person turns it on, and that and each wake are recorded", () => {
  it("[TC-PDCOORD-198] the session's automation route reads and writes both switches, and audits each change", async () => {
    const h = await harness(false);
    await closedByDefault(h);
    expect(await set(h, { wakeOnNotes: true })).toMatchObject({ status: 409, body: { error: { code: "SESSION_AUTOMATION_OFF" } }, audited: [] });
    const on = await set(h, { enabled: true, wakeOnNotes: true });
    expect([on.status < 300, on.body, on.needs]).toEqual([true, { enabled: true, enabledFrom: "session", wakeOnNotes: true, wakeOnNotesFrom: "session" }, ["home"]]);
    expect(on.audited.map((entry) => entry.action)).toEqual(["session.automation.enable", "note.wake.enable"]);
    // [TC-PDAUTO-574] Marked as kept already, or the next start would take it for the older server's and read it again.
    for (const entry of on.audited) expect(entry.metadata).toEqual({ backend: "tmux", sessionKey: "$3", choice: true });
    const off = await set(h, { wakeOnNotes: false });
    expect([off.body, off.audited.map((entry) => entry.action)]).toEqual([{ enabled: true, enabledFrom: "session", wakeOnNotes: false, wakeOnNotesFrom: "session" }, ["note.wake.disable"]]);
    // What a client sends today goes on as it was.
    expect((await set(h, { enabled: false })).body).toMatchObject({ enabled: false, wakeOnNotes: false });
    expect((await set(h, { enabled: false, wakeOnNotes: true })).status).toBe(400);
    expect((await set(h, {})).status).toBe(400);
  });

  it("[TC-PDCOORD-198] an API key that may switch automated input switches the wake too, and each change is audited", async () => {
    const h = await harness(false);
    for (const tier of ["write", "admin"]) {
      const off = await set(h, { wakeOnNotes: false }, { apiKey: { id: "k", tier } });
      expect([off.body.wakeOnNotes, off.audited.map((entry) => entry.action)]).toEqual([false, ["note.wake.disable"]]);
      const on = await set(h, { wakeOnNotes: true }, { apiKey: { id: "k", tier } });
      expect([on.body.wakeOnNotes, on.audited.map((entry) => entry.action)]).toEqual([true, ["note.wake.enable"]]);
    }
  });

  it("[TC-PDCOORD-198] each wake is audited as pdmux's, with the session and the dispatch and without the note", async () => {
    const h = await harness();
    const note = await send(h);
    await idleBeats(h);
    expect(h.audited).toEqual([{
      action: "note.wake",
      actorName: "pdmux",
      targetType: "session",
      targetId: `${HOST_A}/tmux/$3`,
      metadata: { hostId: HOST_A, dispatchId: wakeId(note.id), notes: 1 },
    }]);
    expect(JSON.stringify([h.audited, await h.wakes()])).not.toContain(SECRET);
  });

  it("[TC-PDCOORD-198] the migration adds the switch off and the mark empty to the rows there are, and takes both out again", async () => {
    const db = new DataSource({ type: "better-sqlite3", database: ":memory:", driver: BunSqliteDatabaseAdapter, entities: [] });
    await db.initialize();
    const rows = (sql: string): Promise<Record<string, unknown>[]> => db.query(sql) as Promise<Record<string, unknown>[]>;
    try {
      await db.query(`CREATE TABLE "session_notes" ("id" varchar PRIMARY KEY)`);
      await db.query(`CREATE TABLE "session_automations" ("id" varchar PRIMARY KEY)`);
      await db.query(`INSERT INTO "session_notes" VALUES ('n1')`);
      await db.query(`INSERT INTO "session_automations" VALUES ('a1')`);
      const runner: QueryRunner = db.createQueryRunner();
      await new WakeOnSessionNotes1797400900000().up(runner);
      expect(await rows(`SELECT * FROM "session_notes"`)).toEqual([{ id: "n1", personToldAt: null }]);
      const [automation] = await rows(`SELECT * FROM "session_automations"`);
      expect(Boolean(automation?.wakeOnNotes)).toBe(false);
      await new WakeOnSessionNotes1797400900000().down(runner);
      expect(await rows(`SELECT * FROM "session_notes"`)).toEqual([{ id: "n1" }]);
      expect(await rows(`SELECT * FROM "session_automations"`)).toEqual([{ id: "a1" }]);
    } finally {
      await db.destroy();
    }
    const h = await harness();
    expect(h.db.getMetadata(SessionNote).findColumnWithPropertyName("personToldAt")?.isNullable).toBe(true);
    expect(h.db.getMetadata(SessionAutomation).findColumnWithPropertyName("wakeOnNotes")?.default).toBe(false);
  });
});
