import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { agentLocalResultSchema, type LocalNoteReceiver, type MuxActivity, type MuxSession } from "@pdmux/protocol";

import { AgentLocalService } from "../agents/agent-local.service";
import type { SessionDispatch } from "../automation/session-dispatch.entity";
import { tmux } from "../claims/testing/claims-harness";
import { Host } from "../hosts/host.entity";
import { sessionSenderKey } from "./note-session";
import { SessionNote, SessionNoteMute } from "./session-note.entity";
import { WAKE_LIMITS, wakeId } from "./note-wake";
import { registerNoteOperations } from "./notes-local";
import { HOST_A, HOST_B, ORG, callsHarness, closeCalls, doing, person, targetOf, writer, type CallsHarness } from "./testing/note-calls-harness";
import { ref } from "./testing/notes-harness";

/** What a sender is told of the wake, and which tmux session a wake is for. */

const open: CallsHarness[] = [];
afterEach(() => closeCalls(open));

const A3 = ref(HOST_A, "tmux", "$3");
const T3 = targetOf(A3);
const MINUTE = 60_000;
const T1 = 1_797_000_000;
const T2 = T1 + 500;

interface Sender {
  h: CallsHarness;
  /** `$9` of the other host leaves a note for `$3`; answers how it was told that `$3` is. */
  leave(text?: string): Promise<LocalNoteReceiver | undefined>;
}

/** `$3` in `state`, reported once, with the local question wired as the server wires it. */
async function harness(state = "idle", extra: Partial<MuxActivity> = {}): Promise<Sender> {
  const h = await callsHarness();
  open.push(h);
  await h.beat(HOST_B, [doing(tmux("$9", "w9"), "idle", h.clock.now)]);
  await h.beat(HOST_A, [state === "" ? tmux("$3", "w3") : doing(tmux("$3", "w3"), state, h.clock.now, extra)]);
  const local = new AgentLocalService({ getById: (id) => h.db.getRepository(Host).findOne({ where: { id } }) }, () => true, undefined, () => h.clock.now);
  registerNoteOperations(local, h.notes, h.service, async () => undefined, () => h.state.connected, (organizationId, to, noteId) => h.wake.wakesFor(organizationId, to, noteId));
  let sequence = 0;
  const leave: Sender["leave"] = async (text = "rebasing src/api") => {
    const requestId = `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`;
    const answer = agentLocalResultSchema.parse(await local.handle(HOST_B, { requestId, session: { backend: "tmux", tmuxId: "$9" }, op: "noteSend", noteSend: { to: { tmuxId: "$3", hostId: HOST_A }, text } }));
    if (answer.code !== "ok") throw new Error(`${answer.code}: ${answer.message}`);
    return answer.noteSend?.receiver;
  };
  return { h, leave };
}

/** Two beats that show `$3` idle for a minute, and what they set off; `made`: when tmux made it, for an agent that says so. */
async function idle(h: CallsHarness, made?: number, extra: Partial<MuxActivity> = {}): Promise<void> {
  const since = h.clock.now - MINUTE;
  const session = (): MuxSession => ({ ...doing(tmux("$3", "w3"), "idle", since, extra), ...(made === undefined ? {} : { createdAt: made }) });
  for (let beat = 0; beat < 2; beat += 1) {
    h.clock.now += 5_000;
    await h.beat(HOST_A, [session()]);
  }
}
const codes = async (h: CallsHarness): Promise<unknown[]> => (await h.wakes()).map((row: SessionDispatch) => [row.status, row.code ?? null]);

describe("[TC-PDAUTO-519] who leaves a note is told whether pdmux wakes the session for it", () => {
  it.each<[string, boolean, (h: CallsHarness) => unknown]>([
    ["by the organization's default", true, () => undefined],
    ["switched on for the session, with the default off", true, async (h) => {
      await h.settings.update(ORG, { automatedInputDefault: false, wakeOnNotesDefault: false });
      await h.dispatch.setEnabled(ORG, HOST_A, T3, true, person);
      await h.dispatch.setWakeOnNotes(ORG, HOST_A, T3, true, person);
    }],
    ["the organization's default does not wake", false, (h) => h.settings.update(ORG, { wakeOnNotesDefault: false })],
    ["a person switched its wake off", false, (h) => h.dispatch.setWakeOnNotes(ORG, HOST_A, T3, false, person)],
    ["automated input is off in it", false, (h) => h.dispatch.setEnabled(ORG, HOST_A, T3, false, person)],
    ["automated input is off on the server", false, (h) => { h.state.serverOn = false; }],
    ["paused for the organization", false, (h) => { h.state.paused = true; }],
    ["its host's agent takes none", false, (h) => { h.state.takesInput = false; }],
    ["its host's agent is away", false, (h) => { h.state.connected = false; }],
  ])("[TC-PDAUTO-519] %s: %p, and that is what happens", async (_name, wakes, set) => {
    const { h, leave } = await harness();
    await set(h);
    expect(await leave()).toMatchObject({ name: "w3", state: "idle", wakes });
    await idle(h);
    await h.drain();
    expect(h.typed.map((text) => text.to)).toEqual(wakes ? [sessionSenderKey(A3)] : []);
  });

  it("[TC-PDAUTO-519] a session at work is woken once it is idle; one that waits for a person, or has no AI CLI, is not said to be", async () => {
    const said: Record<string, boolean | undefined> = {};
    for (const state of ["busy", "waiting", "draft", "shell", "program", "unknown", ""]) said[state] = (await (await harness(state)).leave())?.wakes;
    expect(said).toEqual({ busy: true, waiting: false, draft: false, shell: false, program: false, unknown: false, "": false });
  });

  it("[TC-PDAUTO-519] also once it was woken several times with nobody there: what only puts a wake off does not count", async () => {
    const { h, leave } = await harness();
    const said: (boolean | undefined)[] = [];
    for (let round = 0; round < WAKE_LIMITS.untilTyped + 1; round += 1) {
      said.push((await leave(`round ${round}`))?.wakes);
      await idle(h);
      await h.drain();
      await h.notes.ackAll(ORG, A3);
      // A wake went out a moment ago, so this one would wait ten minutes.
      if (round === 0) said.push((await leave("again"))?.wakes);
      h.clock.now += WAKE_LIMITS.apartMs;
    }
    expect(said).toEqual([true, true, true, true, true]);
    // The fourth waits for its thirty minutes, and then goes out, as was said.
    expect(h.typed).toHaveLength(WAKE_LIMITS.untilTyped);
    await leave("after that");
    h.clock.now += WAKE_LIMITS.spentApartMs;
    await idle(h);
    await h.drain();
    expect(h.typed).toHaveLength(WAKE_LIMITS.untilTyped + 1);
  });

  it("[TC-PDAUTO-519] what could not be read is left out, and the note is left all the same", async () => {
    const { h, leave } = await harness();
    const read = spyOn(h.dispatch, "switchesWhereInputGoes").mockRejectedValue(new Error("database is locked"));
    const receiver = await leave();
    read.mockRestore();
    expect(receiver).toMatchObject({ name: "w3", connected: true });
    expect(receiver).not.toHaveProperty("wakes");
    expect(await h.noteRows()).toHaveLength(1);
  });
});

describe("[TC-PDCOORD-336] a session's own CLI is told whether notes may start a turn there", () => {
  /** What `noteList` answers `$3` of `HOST_A`; `limit: 0` is the hook's count. */
  async function asked(h: CallsHarness, limit = 0): Promise<unknown> {
    const local = new AgentLocalService({ getById: (id) => h.db.getRepository(Host).findOne({ where: { id } }) }, () => true, undefined, () => h.clock.now);
    registerNoteOperations(local, h.notes, h.service, async () => undefined, () => h.state.connected,
      (organizationId, to, noteId) => h.wake.wakesFor(organizationId, to, noteId), (organizationId, to, unread, counted) => h.wake.mayWake(organizationId, to, unread, counted));
    const answer = agentLocalResultSchema.parse(await local.handle(HOST_A, { requestId: crypto.randomUUID(), session: { backend: "tmux", tmuxId: "$3" }, op: "noteList", noteList: { limit } }));
    expect(answer.code).toBe("ok");
    return answer.noteList?.mayWake;
  }

  it.each<[string, boolean, (h: CallsHarness) => unknown]>([
    ["by the organization's default", true, () => undefined],
    ["the default does not wake", false, (h) => h.settings.update(ORG, { wakeOnNotesDefault: false })],
    ["a person switched it off there", false, (h) => h.dispatch.setWakeOnNotes(ORG, HOST_A, T3, false, person)],
    ["a person switched it on there, against the default", true, async (h) => {
      await h.settings.update(ORG, { wakeOnNotesDefault: false });
      await h.dispatch.setWakeOnNotes(ORG, HOST_A, T3, true, person);
    }],
    ["automated input is off in it", false, (h) => h.dispatch.setEnabled(ORG, HOST_A, T3, false, person)],
    ["automated input is off on the server", false, (h) => { h.state.serverOn = false; }],
    ["paused for the organization", false, (h) => { h.state.paused = true; }],
    ["its notes are muted", false, (h) => h.db.getRepository(SessionNoteMute).insert({ organizationId: ORG, hostId: HOST_A, backend: "tmux", sessionKey: "$3" })],
  ])("[TC-PDCOORD-336] %s: %p, by the count and by the list, with a note and without", async (_name, may, set) => {
    const { h, leave } = await harness();
    await set(h);
    expect([await asked(h), await asked(h, 20)]).toEqual([may, may]);
    // One that turned its notes off takes no new one.
    if (await h.db.getRepository(SessionNoteMute).count()) return;
    await leave();
    expect([await asked(h), await asked(h, 20)]).toEqual([may, may]);
  });

  it("[TC-PDCOORD-336] with unread notes it is yes only where the server itself would wake for one of them", async () => {
    const { h, leave } = await harness();
    const mine = async (): Promise<unknown[]> => [await asked(h), await asked(h, 20)];
    await h.notes.leaveOverlap(ORG, A3, "Two sessions claimed overlapping paths.", "shape", "session:other");
    expect(await mine()).toEqual([false, false]);
    // Also where a person switched it on there.
    await h.dispatch.setWakeOnNotes(ORG, HOST_A, T3, true, person);
    expect(await mine()).toEqual([false, false]);
    await h.notes.send(ORG, A3, { kind: "person", key: "person:u1", name: "Pat" }, "from a person");
    expect(await mine()).toEqual([true, true]);
    await h.notes.ackAll(ORG, A3);
    expect(await mine()).toEqual([true, true]);
    const { leaseId } = await h.dispatch.lease(ORG, HOST_A, T3, { id: "owner", name: "Run", via: "flow" });
    // With none unread the switches alone say it.
    expect(await mine()).toEqual([true, true]);
    await leave();
    expect(await mine()).toEqual([false, false]);
    await h.dispatch.releaseLease(ORG, leaseId);
    expect(await mine()).toEqual([true, true]);
  });

  it("[TC-PDCOORD-336] notes from before the default held do not count, and a lease of the session that had the number before does not either", async () => {
    const { h, leave } = await harness();
    await leave();
    await h.db.getRepository(SessionNote).update({ organizationId: ORG }, { wakesByDefault: false });
    expect(await asked(h)).toBe(false);
    await leave("a new one");
    await h.beat(HOST_A, [{ ...doing(tmux("$3", "w3"), "idle", h.clock.now), createdAt: T1 }]);
    await h.dispatch.lease(ORG, HOST_A, T3, person);
    expect(await asked(h)).toBe(false);
    await h.db.getRepository(Host).update({ id: HOST_A }, { lastHeartbeat: { ts: Math.floor(h.clock.now / 1000), sessions: [{ ...doing(tmux("$3", "w3"), "idle", h.clock.now), createdAt: T2 }] } as never });
    expect(await asked(h)).toBe(true);
  });

  it("[TC-PDCOORD-336] is left out when it cannot be read, and the count is answered all the same", async () => {
    const { h } = await harness();
    const read = spyOn(h.dispatch, "switchesWhereInputGoes").mockRejectedValue(new Error("database is locked"));
    const may = await asked(h);
    read.mockRestore();
    expect(may).toBeUndefined();
  });
});

describe("[TC-PDAUTO-573] a wake is for the session the report showed idle", () => {
  const note = (h: CallsHarness, text: string): Promise<unknown> => h.notes.send(ORG, A3, writer("w9"), text);

  it("[TC-PDAUTO-573] one the agent refused types nothing, is not repeated for that note, and is none of the three", async () => {
    const { h } = await harness();
    for (let round = 0; round < WAKE_LIMITS.untilTyped; round += 1) {
      await note(h, `round ${round}`);
      await idle(h, T1);
      // The number is another session's by the time the agent looks.
      h.made.set(sessionSenderKey(A3), T2);
      await h.drain();
      h.clock.now += WAKE_LIMITS.apartMs;
      await idle(h, T1);
      await h.drain();
    }
    expect([h.typed, await codes(h)]).toEqual([[], Array.from({ length: WAKE_LIMITS.untilTyped }, () => ["refused", "SESSION_MAY_BE_ANOTHER"])]);
    expect(h.frames.flatMap((frame) => (frame.type === "dispatch" ? [frame.dispatch.sessionCreatedAt] : []))).toEqual([T1, T1, T1]);
    await note(h, "one more");
    await idle(h, T1);
    await h.drain();
    expect([h.typed.length, (await codes(h)).at(-1)]).toEqual([1, ["done", "ok"]]);
  });

  it("[TC-PDAUTO-573] the next session with the number starts with no wake of its own and wakes only for a new note", async () => {
    const { h } = await harness();
    for (let round = 0; round < WAKE_LIMITS.untilTyped; round += 1) {
      await note(h, `round ${round}`);
      await idle(h, T1);
      await h.drain();
      h.clock.now += WAKE_LIMITS.apartMs;
    }
    expect(h.typed).toHaveLength(WAKE_LIMITS.untilTyped);
    await note(h, "left unread");
    await idle(h, T1);
    await h.drain();
    expect(h.typed).toHaveLength(WAKE_LIMITS.untilTyped);
    // Its host was away when tmux was replaced: no report was without the number.
    await idle(h, T2);
    await h.drain();
    expect(h.typed).toHaveLength(WAKE_LIMITS.untilTyped);
    await note(h, "for the new session");
    await idle(h, T2);
    await h.drain();
    expect([h.typed.length, (await h.wakes()).at(-1)?.request?.sessionCreatedAt]).toEqual([WAKE_LIMITS.untilTyped + 1, T2]);
  });

  it("[TC-PDAUTO-573] it is the one that was seen idle, also when a newer report is stored by then", async () => {
    const { h } = await harness();
    await note(h, "left unread");
    const seen = { ...doing(tmux("$3", "w3"), "idle", h.clock.now - MINUTE), createdAt: T1 };
    await h.beat(HOST_A, [seen]);
    await h.db.getRepository(Host).update({ id: HOST_A }, { lastHeartbeat: { ts: Math.floor(h.clock.now / 1000), sessions: [{ ...seen, createdAt: T2 }] } as never });
    await h.wake.noteHeartbeat({ id: HOST_A, label: "build-01", organizationId: ORG, reportedAt: Math.floor(h.clock.now / 1000), receivedAt: h.clock.now }, [seen]);
    expect((await h.wakes()).map((row) => row.request?.sessionCreatedAt)).toEqual([T1]);
  });

  it("[TC-PDAUTO-573] a note that woke the former session cannot wake its replacement", async () => {
    const { h } = await harness();
    await note(h, "left unread");
    await idle(h, T1);
    await h.drain();
    await idle(h, T1);
    expect(await codes(h)).toEqual([["done", "ok"]]);
    await idle(h, T2);
    await h.drain();
    expect([h.typed.length, await codes(h)]).toEqual([1, [["done", "ok"]]]);
  });

  it("[TC-PDAUTO-573] one id for a note and a session, and the one it had before where the host does not say the time", () => {
    expect(new Set([wakeId("n"), wakeId("n", T1), wakeId("n", T2), wakeId("m", T1)]).size).toBe(4);
    expect([wakeId("n", null), wakeId("n", T1)]).toEqual([wakeId("n"), wakeId("n", T1)]);
  });
});

describe("[TC-PDCOORD-408] who left a note is told that its session could not be woken", () => {
  /** What `noteSent` answers `$9` of `HOST_B`, by note, newest first. */
  async function told(h: CallsHarness, wired = true): Promise<unknown[]> {
    const local = new AgentLocalService({ getById: (id) => h.db.getRepository(Host).findOne({ where: { id } }) }, () => true, undefined, () => h.clock.now);
    registerNoteOperations(local, h.notes, h.service, async () => undefined, () => h.state.connected, (organizationId, to, noteId) => h.wake.wakesFor(organizationId, to, noteId),
      undefined, wired ? (organizationId, noteIds) => h.wake.failedFor(organizationId, noteIds) : undefined);
    const answer = agentLocalResultSchema.parse(await local.handle(HOST_B, { requestId: crypto.randomUUID(), session: { backend: "tmux", tmuxId: "$9" }, op: "noteSent", noteSent: {} }));
    expect(answer.code).toBe("ok");
    return (answer.noteSent?.notes ?? []).map((note) => (note.wakeFailed ? [note.fate, note.wakeFailed.code, note.wakeFailed.typed] : [note.fate]));
  }
  const fail = async (h: CallsHarness, code: string): Promise<void> => {
    h.typeSays.push({ code });
    await idle(h);
    await h.drain();
  };

  it.each<[string, string, boolean]>([
    ["the text was not confirmed: it may stand there", "PASTE_UNCONFIRMED", true],
    ["Enter was not confirmed: it may stand there", "SUBMIT_UNCONFIRMED", true],
    ["the agent refused and typed nothing", "NOT_READY", false],
  ])("[TC-PDCOORD-408] %s", async (_name, code, typed) => {
    const { h, leave } = await harness();
    await leave();
    expect(await told(h)).toEqual([["waiting"]]);
    await fail(h, code);
    expect(await told(h)).toEqual([["waiting", code, typed]]);
    expect(await told(h, false)).toEqual([["waiting"]]);
  });

  it("[TC-PDCOORD-408] nothing of a wake that worked, nor once the note is marked read", async () => {
    const worked = await harness();
    await worked.leave();
    await idle(worked.h);
    await worked.h.drain();
    expect(worked.h.typed).toHaveLength(1);
    expect(await told(worked.h)).toEqual([["waiting"]]);

    const { h, leave } = await harness();
    await leave();
    await fail(h, "PASTE_UNCONFIRMED");
    await h.notes.ackAll(ORG, A3);
    expect(await told(h)).toEqual([["marked"]]);
  });

  it("[TC-PDCOORD-408] a later wake that works takes it back, and a failure before a note came is not that note's", async () => {
    const { h, leave } = await harness();
    await leave();
    await fail(h, "PASTE_UNCONFIRMED");
    h.clock.now += MINUTE;
    await leave("a second one");
    expect(await told(h)).toEqual([["waiting"], ["waiting", "PASTE_UNCONFIRMED", true]]);
    h.clock.now += WAKE_LIMITS.apartMs;
    await idle(h);
    await h.drain();
    expect(h.typed).toHaveLength(1);
    expect(await told(h)).toEqual([["waiting"], ["waiting"]]);
  });

  it("[TC-PDCOORD-409] not while the session's own waiter took the note and woke it, but again once that was in vain", async () => {
    const { h, leave } = await harness();
    await leave();
    await fail(h, "PASTE_UNCONFIRMED");
    // The waiter that ended in the very second of the sentence: what it asked said that a note waits.
    await h.wake.mayWake(ORG, A3, 1, true);
    expect(await told(h)).toEqual([["waiting"]]);
    h.clock.now += WAKE_LIMITS.againMs[0];
    expect(await told(h)).toEqual([["waiting", "PASTE_UNCONFIRMED", true]]);
  });

  it("[TC-PDCOORD-409] what the waiter heard of an older note says nothing of a newer one", async () => {
    const { h, leave } = await harness();
    await leave();
    await h.wake.mayWake(ORG, A3, 1, true);
    h.clock.now += 2 * MINUTE;
    await leave("a second one");
    await fail(h, "PASTE_UNCONFIRMED");
    expect((await told(h))[0]).toEqual(["waiting", "PASTE_UNCONFIRMED", true]);
  });

  it("[TC-PDCOORD-409] a later try that was taken back before it went out does not hide the failure", async () => {
    const { h, leave } = await harness();
    await leave();
    await fail(h, "PASTE_UNCONFIRMED");
    h.clock.now += WAKE_LIMITS.apartMs;
    await idle(h);
    await h.report(HOST_A, [doing(tmux("$3", "w3"), "busy", h.clock.now)]);
    await h.drain();
    expect((await codes(h)).sort()).toEqual([["expired", "WAKE_NOT_IDLE"], ["needs-attention", "PASTE_UNCONFIRMED"]]);
    expect(await told(h)).toEqual([["waiting", "PASTE_UNCONFIRMED", true]]);
  });

  it("[TC-PDCOORD-409] a try that met another session under the number is no failure of this note's", async () => {
    const { h, leave } = await harness();
    await leave();
    await idle(h, T1);
    h.made.set(sessionSenderKey(A3), T2);
    await h.drain();
    expect(await codes(h)).toEqual([["refused", "SESSION_MAY_BE_ANOTHER"]]);
    expect(await told(h)).toEqual([["waiting"]]);
  });

  it("[TC-PDCOORD-408] what could not be read is left out, and the notes are answered all the same", async () => {
    const { h, leave } = await harness();
    await leave();
    await fail(h, "PASTE_UNCONFIRMED");
    const read = spyOn(h.db.getRepository(SessionNote), "find").mockRejectedValue(new Error("database is locked"));
    const answered = await told(h);
    expect(read).toHaveBeenCalled();
    read.mockRestore();
    expect(answered).toEqual([["waiting"]]);
  });
});
