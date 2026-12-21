import { afterEach, describe, expect, it } from "bun:test";
import { NOTE_LIMITS } from "@pdmux/core";
import { agentLocalResultSchema, LOCAL_NOTES_SENT_MAX, type AgentLocalRequest, type AgentLocalResult, type LocalNoteSendResult, type MuxSession } from "@pdmux/protocol";

import { AgentLocalService, LOCAL_REQUESTS_PER_WINDOW, NOTE_COUNTS_PER_SESSION_WINDOW } from "../agents/agent-local.service";
import type { AuditEntry } from "../audit/audit-events";
import { HOST_A, HOST_B, HOST_X, NATIVE_1, native, ORG, OTHER_ORG, tmux } from "../claims/testing/claims-harness";
import { Host } from "../hosts/host.entity";
import { registerNoteOperations } from "./notes-local";
import { notesHarness, ref, type NotesHarness } from "./testing/notes-harness";

/** What a session is told about the notes it sent, and where its reply goes (`note-sent.ts`), through its agent. */

const open: NotesHarness[] = [];
afterEach(async () => {
  for (const harness of open.splice(0)) await harness.close();
});

type Session = AgentLocalRequest["session"];
const inTmux = (tmuxId: string): Session => ({ backend: "tmux", tmuxId });
const A3 = ref(HOST_A, "tmux", "$3");
const A4 = ref(HOST_A, "tmux", "$4");
const B5 = ref(HOST_B, "tmux", "$5");

/** `claude` with the hooks pdmux installs, as a host reports it. */
const hooks = (over: Record<string, unknown> = {}): unknown => ({ checkedAt: 1_800_000_000, programs: [{ id: "claude", state: "installed", found: 10, expected: 10, version: "2.1.353", by: "agent", ...over }] });
/** `heard`: a hook of this session's Claude Code has reported, so the host names its conversation. */
const running = (session: MuxSession, state: string, profile?: string, heard = profile === "claude"): MuxSession =>
  ({ ...session, activity: { state, since: 1_800_000_000, source: "hook", ...(profile ? { profile } : {}), ...(heard ? { conversation: { id: "0b9f6a4e-5c1d-4f7a-9a50-2f1f0f3f7c11" } } : {}) } as MuxSession["activity"] });

interface SentHarness {
  h: NotesHarness;
  audits: AuditEntry[];
  offline: Set<string>;
  ask(session: Session, request: Omit<AgentLocalRequest, "requestId" | "session">, hostId?: string): Promise<AgentLocalResult>;
  /** `$4` of HOST_A sends; the answer is read as the agent reads it. */
  send(to: NonNullable<AgentLocalRequest["noteSend"]>["to"], text?: string, session?: Session): Promise<LocalNoteSendResult>;
  sent(ids?: string[], session?: Session): Promise<NonNullable<AgentLocalResult["noteSent"]>>;
  /** A host's report, stored and then told to the notes, as the ingest does. */
  beat(hostId: string, sessions: MuxSession[]): Promise<void>;
  host(hostId: string, values: Partial<Host>): Promise<void>;
}

const BUILD_01 = [tmux("$3", "api"), tmux("$4", "docs"), native(NATIVE_1, "agent")];

async function harness(retentionDays = 30): Promise<SentHarness> {
  const h = await notesHarness(retentionDays);
  open.push(h);
  await h.report(HOST_A, BUILD_01);
  await h.report(HOST_B, [tmux("$5", "web")]);
  const audits: AuditEntry[] = [];
  const offline = new Set<string>();
  const hosts = h.db.getRepository(Host);
  let sequence = 0;
  const local = new AgentLocalService({ getById: (id) => hosts.findOne({ where: { id } }) }, () => true, undefined, () => h.clock.now);
  registerNoteOperations(local, h.notes, h.service, async (entry) => { audits.push(entry); }, (hostId) => !offline.has(hostId), async () => undefined);
  const ask: SentHarness["ask"] = async (session, request, hostId = HOST_A) =>
    agentLocalResultSchema.parse(await local.handle(hostId, { requestId: `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`, session, ...request }));
  return {
    h, audits, offline, ask,
    async send(to, text = "rebasing src/api", session = inTmux("$4")) {
      const answer = await ask(session, { op: "noteSend", noteSend: { to, text } });
      if (answer.code !== "ok" || !answer.noteSend) throw new Error(`${answer.code}: ${answer.message}`);
      return answer.noteSend;
    },
    async sent(ids, session = inTmux("$4")) {
      const answer = await ask(session, { op: "noteSent", noteSent: ids ? { ids } : {} });
      if (answer.code !== "ok" || !answer.noteSent) throw new Error(`${answer.code}: ${answer.message}`);
      return answer.noteSent;
    },
    async beat(hostId, sessions) {
      await h.report(hostId, sessions);
      await h.notes.noteHeartbeat(hostId, sessions);
    },
    host: async (hostId, values) => void (await hosts.update({ id: hostId }, values as never)),
  };
}

describe("[TC-PDCOORD-158] a count says when the newest unread note arrived, which is how the hook knows a new one", () => {
  it("[TC-PDCOORD-158] the time moves with a note that comes after the read one, and is not there with none unread", async () => {
    const { h, ask, send } = await harness();
    const count = async (): Promise<unknown> => (await ask(inTmux("$3"), { op: "noteList", noteList: { unreadOnly: true, limit: 0 } })).noteList;
    expect(await count()).toEqual({ notes: [], unread: 0, more: 0 });
    const first = await send({ tmuxId: "$3" });
    const firstAt = new Date(h.clock.now).toISOString();
    h.clock.now += 60_000;
    expect(await count()).toEqual({ notes: [], unread: 1, more: 1, newestAt: firstAt });
    await ask(inTmux("$3"), { op: "noteAck", noteAck: { ids: [first.id] } });
    h.clock.now += 60_000;
    await send({ tmuxId: "$3" }, "and one more");
    expect(await count()).toEqual({ notes: [], unread: 1, more: 1, newestAt: new Date(h.clock.now).toISOString() });
  });
});

describe("[TC-PDCOORD-169] a sender is told how the receiving session was", () => {
  it("[TC-PDCOORD-169] names the session, its host and its state, and that Claude Code with pdmux's hooks hears of notes", async () => {
    const { send, host, h } = await harness();
    await host(HOST_B, { hookState: hooks() as never, agentVersion: "0.1.54" });
    for (const state of ["idle", "busy", "waiting"]) {
      await h.report(HOST_B, [running(tmux("$5", "web"), state, "claude")]);
      expect((await send({ tmuxId: "$5", hostId: HOST_B })).receiver).toEqual({ name: "web", hostLabel: "build-02", state, connected: true, told: true });
    }
  });
});

describe("[TC-PDCOORD-170] a sender is told when nothing there will say that a note waits", () => {
  it("[TC-PDCOORD-170] says that the host is not connected, and takes the note", async () => {
    const { h, send, offline } = await harness();
    offline.add(HOST_B);
    expect((await send({ tmuxId: "$5", hostId: HOST_B })).receiver).toEqual({ name: "web", hostLabel: "build-02", connected: false, told: false });
    expect(await h.noteRows()).toHaveLength(1);
  });

  it("[TC-PDCOORD-170] is not told unless the program is Claude Code and its host reports the hooks installed and heard", async () => {
    const { h, send, host } = await harness();
    const told = async (session: MuxSession, values: Partial<Host>): Promise<boolean | undefined> => {
      h.clock.now += NOTE_LIMITS.windowSec * 1000;
      await host(HOST_B, { hookState: null, agentVersion: "0.1.54", os: "linux", ...values } as never);
      await h.report(HOST_B, [session]);
      return (await send({ tmuxId: "$5", hostId: HOST_B })).receiver?.told;
    };
    const web = tmux("$5", "web");
    const claude = running(web, "idle", "claude");
    const installed = { hookState: hooks() as never };
    expect(await told(claude, installed)).toBe(true);
    expect(await told(web, installed)).toBe(false);
    expect(await told(running(web, "idle"), installed)).toBe(false);
    expect(await told(running(web, "idle", "codex"), { hookState: { checkedAt: 1, programs: [{ id: "codex", state: "installed" }, { id: "claude", state: "installed" }] } as never })).toBe(false);
    expect(await told(claude, {})).toBe(false);
    for (const state of ["partial", "unknown"]) expect(await told(claude, { hookState: hooks({ state }) as never })).toBe(false);
    expect(await told(claude, { hookState: hooks({ reason: "no-signal" }) as never })).toBe(false);
    expect(await told(claude, { ...installed, os: "windows" })).toBe(false);
    // An agent from before notes has a hook that never asks for them.
    expect(await told(claude, { ...installed, agentVersion: "0.1.48" })).toBe(false);
  });
});

describe("[TC-PDAUTO-518] a sender is told that a session hears of notes only once a hook ran there", () => {
  it("[TC-PDAUTO-518] says no for a Claude Code that started without the hooks, and yes after its first hook", async () => {
    const { h, send, host } = await harness();
    const web = tmux("$5", "web");
    const told = async (session: MuxSession, hookState: unknown): Promise<boolean | undefined> => {
      h.clock.now += NOTE_LIMITS.windowSec * 1000;
      await host(HOST_B, { hookState, agentVersion: "0.1.54", os: "linux" } as never);
      await h.report(HOST_B, [session]);
      return (await send({ tmuxId: "$5", hostId: HOST_B })).receiver?.told;
    };
    for (const state of ["idle", "busy"]) {
      expect(await told(running(web, state, "claude", false), hooks())).toBe(false);
      expect(await told(running(web, state, "claude", true), hooks())).toBe(true);
    }
    // Hooks that only the project's settings hold: the host reads none, and the session has one that ran.
    expect(await told(running(web, "busy", "claude", true), hooks({ state: "absent" }))).toBe(true);
    expect(await told(running(web, "busy", "claude", false), hooks({ state: "absent" }))).toBe(false);
    // Another program's conversation is not a hook that asks for notes.
    expect(await told(running(web, "busy", "codex", true), hooks())).toBe(false);
  });
});

describe("[TC-PDCOORD-171] a sender asks what became of its notes", () => {
  it("[TC-PDCOORD-171] tells a waiting note, a read one, one a person marked, and the ones that ran out, were pushed out or whose session ended, with the time", async () => {
    const { h, ask, send, sent, beat } = await harness();
    const iso = (): string => new Date(h.clock.now).toISOString();
    const step = (): void => void (h.clock.now += 60_000);
    const fates = async (ids: string[]): Promise<unknown[]> => {
      const byId = new Map((await sent(ids)).notes.map((note) => [note.id, note]));
      return ids.map((id) => [byId.get(id)?.fate, byId.get(id)?.at]);
    };
    const expiring = await send({ tmuxId: "$3" }, "nobody reads this");
    const leftAt = iso();
    h.clock.now += NOTE_LIMITS.ttlSec * 1000;
    const ranOutAt = iso();
    step();
    // Each a minute after the other: which of them newer notes push out first goes by time, then by id.
    const read = await send({ tmuxId: "$3" });
    step();
    const marked = await send({ tmuxId: "$3" });
    step();
    const waiting = await send({ tmuxId: "$3" });
    const ended = await send({ tmuxId: "$5", hostId: HOST_B });
    step();
    const readAt = iso();
    await ask(inTmux("$3"), { op: "noteAck", noteAck: { ids: [read.id] } });
    step();
    const markedAt = iso();
    await h.notes.ack(ORG, A3, [marked.id]);
    step();
    const endedAt = iso();
    await beat(HOST_B, []);
    step();
    expect(await fates([expiring.id, read.id, marked.id, waiting.id, ended.id])).toEqual([["expired", ranOutAt], ["read", readAt], ["marked", markedAt], ["waiting", undefined], ["ended", endedAt]]);
    expect((await sent([expiring.id])).notes).toEqual([{ id: expiring.id, toName: "api", toHost: "build-01", createdAt: leftAt, fate: "expired", at: ranOutAt }]);
    // Ten newer ones of the same sender take its place.
    for (let index = 0; index < NOTE_LIMITS.perSender; index += 1) {
      h.clock.now += NOTE_LIMITS.windowSec * 1000;
      await send({ tmuxId: "$3" }, `newer ${index}`);
    }
    expect(await fates([waiting.id])).toEqual([["replaced", iso()]]);
  });

  it("[TC-PDCOORD-171] lists the newest first, at most twenty, and counts the rest; none sent is an answer", async () => {
    const { h, sent } = await harness();
    expect(await sent()).toEqual({ notes: [], more: 0 });
    const sender = await h.notes.sessionSender(ORG, A4);
    for (let index = 0; index < LOCAL_NOTES_SENT_MAX + 2; index += 1) {
      h.clock.now += NOTE_LIMITS.windowSec * 1000;
      await h.notes.send(ORG, index % 2 ? A3 : B5, sender, `n${index}`);
    }
    const listed = await sent();
    expect([listed.notes.length, listed.more]).toEqual([LOCAL_NOTES_SENT_MAX, 2]);
    expect(listed.notes[0]).toMatchObject({ toName: "api", toHost: "build-01", createdAt: new Date(h.clock.now).toISOString() });
    expect(listed.notes.map((note) => note.createdAt)).toEqual(listed.notes.map((note) => note.createdAt).sort().reverse());
  });

  it("[TC-PDCOORD-171] asking for named notes over and over spends the session's count budget, never the host's shared one", async () => {
    const { ask, send } = await harness();
    const { id } = await send({ tmuxId: "$3" });
    const codes: string[] = [];
    for (let index = 0; index <= NOTE_COUNTS_PER_SESSION_WINDOW; index += 1) codes.push((await ask(inTmux("$4"), { op: "noteSent", noteSent: { ids: [id] } })).code);
    expect(codes).toEqual([...Array.from({ length: NOTE_COUNTS_PER_SESSION_WINDOW }, () => "ok"), "LOCAL_RATE_LIMITED"]);
    // One was the send. Every other question of the minute is still there.
    for (let index = 1; index < LOCAL_REQUESTS_PER_WINDOW; index += 1) expect((await ask(inTmux("$3"), { op: "noteSent", noteSent: {} })).code).toBe("ok");
    expect((await ask(inTmux("$3"), { op: "noteSent", noteSent: {} })).code).toBe("LOCAL_RATE_LIMITED");
  });
});

describe("[TC-PDCOORD-172] a session sees the notes it sent and nothing else", () => {
  it("[TC-PDCOORD-172] leaves out, without a word, a note another session, a person or another organization's session sent", async () => {
    const { h, send, sent, audits } = await harness();
    const mine = await send({ tmuxId: "$3" }, "mine, and not to be seen here");
    const others = [
      await h.notes.send(ORG, A3, await h.notes.sessionSender(ORG, B5), "another session's"),
      await h.notes.send(ORG, A3, { kind: "person", key: "person:u1", name: "Pat" }, "a person's"),
      await h.notes.send(ORG, A4, await h.notes.sessionSender(ORG, A3), "one it received"),
    ];
    await h.report(HOST_X, [tmux("$4", "docs"), tmux("$3", "api")]);
    others.push(await h.notes.send(OTHER_ORG, ref(HOST_X, "tmux", "$3"), await h.notes.sessionSender(OTHER_ORG, ref(HOST_X, "tmux", "$4")), "elsewhere"));
    expect((await sent()).notes.map((note) => note.id)).toEqual([mine.id]);
    const named = await sent([mine.id, ...others.map((note) => note.id), "00000000-0000-4000-8000-00000000dead"]);
    expect(named.notes.map((note) => note.id)).toEqual([mine.id]);
    expect(named.more).toBe(0);
    expect(JSON.stringify(named)).not.toContain("not to be seen");
    // Asking is not an event.
    expect(audits.map((entry) => entry.action)).toEqual(["note.send"]);
  });

  it("[TC-PDCOORD-172] a later session with the same tmux id sees none of the earlier one's", async () => {
    const { h, send, sent, beat } = await harness();
    await send({ tmuxId: "$3" });
    h.clock.now += 1000;
    await beat(HOST_A, [tmux("$3", "api")]);
    h.clock.now += 1000;
    await beat(HOST_A, BUILD_01);
    expect(await sent()).toEqual({ notes: [], more: 0 });
  });
});

describe("[TC-PDCOORD-173] a reply goes to the session that sent the note", () => {
  it("[TC-PDCOORD-173] by the note's id alone, across hosts, whatever the sender is called now", async () => {
    const { h, ask, audits } = await harness();
    const asked = await h.notes.send(ORG, A4, await h.notes.sessionSender(ORG, B5), "which branch?");
    // Two sessions called what the sender was called: a name decides nothing.
    await h.report(HOST_B, [tmux("$5", "renamed"), tmux("$6", "web")]);
    await h.report(HOST_A, [...BUILD_01, tmux("$7", "web")]);
    const answer = await ask(inTmux("$4"), { op: "noteSend", noteSend: { to: { noteId: asked.id }, text: "release/1" } });
    expect([answer.code, answer.noteSend?.receiver]).toEqual(["ok", { name: "renamed", hostLabel: "build-02", connected: true, told: false }]);
    expect((await h.notes.list(ORG, B5)).notes.map((note) => [note.text, note.from.name])).toEqual([["release/1", "docs (build-01)"]]);
    expect(audits[0]).toMatchObject({ action: "note.send", targetId: `${HOST_B}/tmux/$5`, metadata: { replyTo: asked.id, kind: "text" } });
  });

  it("[TC-PDCOORD-173] refuses a note this session did not receive, one no session sent, and one whose session ended, and sends nothing", async () => {
    const { h, ask, beat } = await harness();
    const fromWeb = await h.notes.sessionSender(ORG, B5);
    const reply = async (noteId: string, over: Record<string, unknown> = {}): Promise<[string, string]> => {
      const answer = await ask(inTmux("$4"), { op: "noteSend", noteSend: { to: { noteId, ...over }, text: "x" } });
      return [answer.code, answer.message];
    };
    const theirs = await h.notes.send(ORG, A3, fromWeb, "for another session");
    const own = await h.notes.send(ORG, A3, await h.notes.sessionSender(ORG, A4), "its own note");
    const received = await h.notes.send(ORG, A4, fromWeb, "for this one");
    const person = await h.notes.send(ORG, A4, { kind: "person", key: "person:u1", name: "Pat" }, "look");
    const run = await h.notes.send(ORG, A4, { kind: "run", key: "run:r1", name: "Fix an issue" }, "look");
    const pdmux = await h.notes.send(ORG, A4, { kind: "pdmux", key: null, name: "pdmux" }, "an overlap", { kind: "overlap" });
    const before = (await h.noteRows()).length;
    for (const id of [theirs.id, own.id, "00000000-0000-4000-8000-00000000dead"]) expect((await reply(id))[0]).toBe("NOTE_NOT_FOUND");
    expect(await reply(person.id)).toEqual(["NOTE_REPLY_NOT_SESSION", "A person left that note, and a person reads no notes. Say it in the session instead."]);
    expect((await reply(run.id))[0]).toBe("NOTE_REPLY_NOT_SESSION");
    expect((await reply(pdmux.id))[0]).toBe("NOTE_REPLY_NOT_SESSION");
    // One of the three alone: never a note and somewhere else to send it.
    for (const over of [{ tmuxId: "$3" }, { hostId: HOST_B }, { claimId: received.id }, { backend: "tmux" }]) expect((await reply(received.id, over))[0]).toBe("NOTE_TARGET_INVALID");
    // The sender's terminal server starts again and gives `$5` to a stranger.
    h.clock.now += 1000;
    await beat(HOST_B, []);
    h.clock.now += 1000;
    await beat(HOST_B, [tmux("$5", "web")]);
    expect(await reply(received.id)).toEqual(["NOTE_SESSION_NOT_FOUND", "The session that left that note has ended; nothing was sent."]);
    expect(await h.noteRows()).toHaveLength(before);
  });

  it("[TC-PDCOORD-173] a later session with the receiver's tmux id cannot answer a note the earlier one received", async () => {
    const { h, ask, beat } = await harness();
    const received = await h.notes.send(ORG, A4, await h.notes.sessionSender(ORG, B5), "for the first");
    h.clock.now += 1000;
    await beat(HOST_A, [tmux("$3", "api")]);
    h.clock.now += 1000;
    await beat(HOST_A, BUILD_01);
    expect((await ask(inTmux("$4"), { op: "noteSend", noteSend: { to: { noteId: received.id }, text: "x" } })).code).toBe("NOTE_NOT_FOUND");
  });
});
