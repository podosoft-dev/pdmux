import { afterEach, describe, expect, it } from "bun:test";

import type { SessionRef } from "@pdmux/mcp";

import { AutomationSlot } from "../automation/automation-slot.entity";
import { HOST_A, HOST_X, NATIVE_1, NATIVE_2, ORG, OTHER_ORG } from "../claims/testing/claims-harness";
import { AppException } from "../common/app-exception";
import { controlHarness, type ControlHarness } from "./testing/session-control-harness";

const open: ControlHarness[] = [];
afterEach(async () => {
  for (const h of open.splice(0)) await h.close();
});

const T3: SessionRef = { hostId: HOST_A, backend: "tmux", tmuxId: "$3" };
const N1: SessionRef = { hostId: HOST_A, backend: "native", sessionId: NATIVE_1 };
const TMUX_3 = { backend: "tmux" as const, sessionKey: "$3" };
const ENGINE_1 = { backend: "native" as const, sessionKey: NATIVE_1 };
const RUN = { id: "user-1", name: "Nightly", via: "flow" as const };
const MINUTE = 60_000;

/** A tmux session `$3` and two native ones, all of them in the host's report. */
async function fleet(tier: "read" | "operate" = "operate"): Promise<ControlHarness> {
  const h = await controlHarness(tier);
  open.push(h);
  h.panes.push({ id: "$3", name: "build", history: ["one", "\u001b[31mtwo\u001b[0m"], screen: ["three", "$ "], alternate: false });
  h.panes.push({ id: "$4", name: "logs", history: [], screen: ["$ "], alternate: false });
  h.engines.push({ id: NATIVE_1, name: "agent", lines: ["alpha", "beta", "", ""], screenOnly: false });
  h.engines.push({ id: NATIVE_2, name: "shell", lines: ["$ "], screenOnly: false });
  await h.beat(HOST_A);
  return h;
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppException) return error.code;
    return (error as { code: string }).code;
  }
  throw new Error("expected a refusal");
}

const slotsHeld = (h: ControlHarness): Promise<number> => h.db.getRepository(AutomationSlot).count();
const names = (h: ControlHarness): string[] => [...h.panes, ...h.engines].map((session) => session.name);
const audited = (h: ControlHarness): Array<Parameters<ControlHarness["audit"]>[0]> => h.audit.mock.calls.map(([entry]) => entry);

describe("session_terminate", () => {
  it("[TC-PDMCP-213] says what would end, by name, program and screens, and ends nothing", async () => {
    const h = await fleet();
    const plan = await h.gateway.sessionTerminatePlan(N1);
    expect(plan.willDestroy).toEqual([{ type: "session", id: NATIVE_1, label: "agent", note: "running vim, 1 window(s), 0 screen(s) attached" }]);
    expect(plan.reversible).toBe(false);
    expect(plan.retryWith).toEqual({ hostId: HOST_A, backend: "native", sessionId: NATIVE_1, name: "agent", confirm: true });
    expect(names(h)).toEqual(["build", "logs", "agent", "shell"]);
    expect(await slotsHeld(h)).toBe(0);
  });

  it("[TC-PDMCP-214] ends the session its retryWith names, native by sessionId and tmux by tmuxId", async () => {
    const h = await fleet();
    for (const ref of [N1, T3]) {
      const { retryWith } = await h.gateway.sessionTerminatePlan(ref);
      await h.gateway.sessionTerminate(ref, retryWith);
    }
    expect(names(h)).toEqual(["logs", "shell"]);
    expect(h.commands).toContainEqual(["kill-session", "-t", "$3"]);
    expect(await slotsHeld(h)).toBe(0);
  });

  it("[TC-PDMCP-215] ends a session that session_create has just made, before any report lists it", async () => {
    const h = await fleet();
    // As a server ships: it takes no automated input, and a session can still be opened.
    h.state.serverOn = false;
    const made = await h.gateway.sessionCreate(HOST_A, "mine");
    const ref: SessionRef = { hostId: HOST_A, backend: "native", sessionId: made.sessionId };
    const { retryWith } = await h.gateway.sessionTerminatePlan(ref);
    expect(await h.gateway.sessionTerminate(ref, retryWith)).toEqual({ ended: true, name: "mine" });
    expect(names(h)).not.toContain("mine");
    expect(await slotsHeld(h)).toBe(0);
  });

  it("[TC-PDMCP-216] refuses a session a run holds, also with the run's lease id", async () => {
    const h = await fleet();
    const run = await h.dispatch.lease(ORG, HOST_A, TMUX_3, RUN, 5 * MINUTE, "run-1");
    for (const leaseId of [undefined, run.leaseId]) {
      expect(await refusal(h.gateway.sessionTerminatePlan(T3, leaseId))).toBe("SESSION_LEASED");
      expect(await refusal(h.gateway.sessionTerminate(T3, { name: "build" }, leaseId))).toBe("SESSION_LEASED");
    }
    expect(names(h)).toContain("build");
    expect(await slotsHeld(h)).toBe(1);
  });

  it("[TC-PDMCP-217] refuses a session somebody else holds, at the plan and at the confirmed call", async () => {
    const h = await fleet();
    const theirs = await h.dispatch.lease(ORG, HOST_A, TMUX_3, { id: "user-2", name: "Lee", via: "mcp" }, 5 * MINUTE);
    for (const leaseId of [undefined, theirs.leaseId]) {
      expect(await refusal(h.gateway.sessionTerminatePlan(T3, leaseId))).toBe("SESSION_LEASED");
      expect(await refusal(h.gateway.sessionTerminate(T3, { name: "build" }, leaseId))).toBe("SESSION_LEASED");
    }
    expect(names(h)).toContain("build");
  });

  it("[TC-PDMCP-218] ends a session you hold when you pass its leaseId, and gives the lease up", async () => {
    const h = await fleet();
    const mine = await h.gateway.sessionLease(T3, 600);
    expect(await refusal(h.gateway.sessionTerminate(T3, { name: "build" }))).toBe("SESSION_LEASED");
    const { retryWith } = await h.gateway.sessionTerminatePlan(T3, mine.leaseId);
    expect(retryWith["leaseId"]).toBe(mine.leaseId);
    await h.gateway.sessionTerminate(T3, { name: "build" }, mine.leaseId);
    expect(names(h)).not.toContain("build");
    expect(await slotsHeld(h)).toBe(0);
  });

  it("[TC-PDMCP-219] refuses your own lease once a person's input stopped it", async () => {
    const h = await fleet();
    const mine = await h.gateway.sessionLease(T3, 600);
    await h.personTypes(mine.leaseId);
    expect(await refusal(h.gateway.sessionTerminatePlan(T3, mine.leaseId))).toBe("LEASE_INTERVENED");
    expect(await refusal(h.gateway.sessionTerminate(T3, { name: "build" }, mine.leaseId))).toBe("LEASE_INTERVENED");
    expect(names(h)).toContain("build");
  });

  it("[TC-PDMCP-220] ends nothing without the planned name, or when the id names another session by then", async () => {
    const h = await fleet();
    await h.gateway.sessionTerminatePlan(T3);
    expect(await refusal(h.gateway.sessionTerminate(T3, {}))).toBe("VALIDATION_FAILED");
    // The tmux server restarted: `$3` is now somebody else's session.
    (h.panes[0] as { name: string }).name = "somebody-else";
    await h.beat(HOST_A);
    expect(await refusal(h.gateway.sessionTerminate(T3, { name: "build" }))).toBe("SESSION_MAY_BE_ANOTHER");
    expect(names(h)).toContain("somebody-else");
    // And with the same name again, as tmux gives a session nobody named: the creation time tells them apart.
    Object.assign(h.panes[0] as object, { name: "0", createdAt: 1_000 });
    await h.beat(HOST_A);
    const { retryWith } = await h.gateway.sessionTerminatePlan(T3);
    expect(retryWith["createdAt"]).toBe(1_000);
    Object.assign(h.panes[0] as object, { createdAt: 2_000 });
    await h.beat(HOST_A);
    expect(await refusal(h.gateway.sessionTerminate(T3, retryWith))).toBe("SESSION_MAY_BE_ANOTHER");
    expect(await refusal(h.gateway.sessionTerminate(T3, { name: "0" }))).toBe("SESSION_MAY_BE_ANOTHER");
    expect(names(h)).toContain("0");
    expect(await slotsHeld(h)).toBe(0);
  });

  it("[TC-PDMCP-221] refuses a session with automated input off, and a paused fleet", async () => {
    const h = await fleet();
    h.state.paused = true;
    expect(await refusal(h.gateway.sessionTerminate(T3, { name: "build" }))).toBe("AUTOMATION_PAUSED");
    h.state.paused = false;
    for (const serverOn of [false, true]) {
      h.state.serverOn = serverOn;
      h.state.openByDefault = false;
      expect(await refusal(h.gateway.sessionTerminatePlan(T3))).toBe("SESSION_AUTOMATION_OFF");
      expect(await refusal(h.gateway.sessionTerminate(T3, { name: "build" }))).toBe("SESSION_AUTOMATION_OFF");
    }
    expect(names(h)).toContain("build");
  });

  it("[TC-PDMCP-222] holds the session while it ends, and leaves no hold behind a failed end", async () => {
    const h = await fleet();
    const taken: string[] = [];
    h.whileEnding.push(async () => { taken.push(await refusal(h.dispatch.lease(ORG, HOST_A, TMUX_3, RUN, MINUTE, "run-1"))); });
    h.state.killFails = true;
    expect(await refusal(h.gateway.sessionTerminate(T3, { name: "build" }))).toBe("MUX_COMMAND_FAILED");
    expect(taken).toEqual(["SESSION_LEASED"]);
    expect(await slotsHeld(h)).toBe(0);
    // Your own lease stays yours when the end failed.
    const mine = await h.gateway.sessionLease(T3, 600);
    expect(await refusal(h.gateway.sessionTerminate(T3, { name: "build" }, mine.leaseId))).toBe("MUX_COMMAND_FAILED");
    expect(await slotsHeld(h)).toBe(1);
  });

  it("[TC-PDMCP-223] does not find a host of another organization", async () => {
    const h = await fleet();
    const theirs: SessionRef = { ...T3, hostId: HOST_X };
    expect(await refusal(h.gateway.sessionTerminatePlan(theirs))).toBe("HOST_NOT_FOUND");
    expect(await refusal(h.gateway.sessionTerminate(theirs, { name: "build" }))).toBe("HOST_NOT_FOUND");
    expect(h.commands).toEqual([]);
  });

  it("[TC-PDMCP-224] says SESSION_NOT_FOUND for a session the host lists no more, HOST_OFFLINE for a host that is away", async () => {
    const h = await fleet();
    expect(await refusal(h.gateway.sessionTerminatePlan({ ...T3, tmuxId: "$9" }))).toBe("SESSION_NOT_FOUND");
    h.state.connected = false;
    expect(await refusal(h.gateway.sessionTerminatePlan(T3))).toBe("HOST_OFFLINE");
    expect(await refusal(h.gateway.sessionTerminate(T3, { name: "build" }))).toBe("HOST_OFFLINE");
  });

  it("[TC-PDMCP-225] records the plan and the confirmed call", async () => {
    const h = await fleet();
    await h.gateway.sessionTerminatePlan(T3);
    await h.gateway.sessionTerminate(T3, { name: "build" });
    expect(audited(h)).toEqual([false, true].map((confirmed) => ({
      tool: "session_terminate",
      target: { type: "host", id: HOST_A },
      metadata: { backend: "tmux", sessionKey: "$3", name: "build", confirmed },
    })));
  });
});

describe("session_rename", () => {
  it("[TC-PDMCP-227] renames a native session and answers its new name", async () => {
    const h = await fleet();
    expect(await h.gateway.sessionRename(N1, "review")).toEqual({ name: "review" });
    expect(names(h)).toContain("review");
    expect(audited(h)).toEqual([{ tool: "session_rename", target: { type: "host", id: HOST_A }, metadata: { backend: "native", sessionKey: NATIVE_1, name: "review" } }]);
  });

  it("[TC-PDMCP-228] renames a tmux session by its id and tells the screens that are open", async () => {
    const h = await fleet();
    expect(await h.gateway.sessionRename(T3, "release")).toEqual({ name: "release" });
    expect(h.commands).toContainEqual(["rename-session", "-t", "$3", "--", "release"]);
    expect(h.renamed).toEqual([{ type: "host.session-renamed", hostId: HOST_A, tmuxId: "$3", from: "build", to: "release" }]);
  });

  it("[TC-PDMCP-229] refuses a name the host already uses, and changes nothing", async () => {
    const h = await fleet();
    expect(await refusal(h.gateway.sessionRename(T3, "logs"))).toBe("SESSION_EXISTS");
    expect(await refusal(h.gateway.sessionRename(N1, "shell"))).toBe("SESSION_EXISTS");
    expect(names(h)).toEqual(["build", "logs", "agent", "shell"]);
    expect(h.audit).not.toHaveBeenCalled();
  });

  it("[TC-PDMCP-228] renames where the server takes no automated input, as nothing is typed", async () => {
    const h = await fleet();
    h.state.serverOn = false;
    expect(await h.gateway.sessionRename(T3, "release")).toEqual({ name: "release" });
  });

  it("[TC-PDMCP-231] renames nothing where automated input is off, or on another organization's host", async () => {
    const h = await fleet();
    expect(await refusal(h.gateway.sessionRename({ ...T3, hostId: HOST_X }, "release"))).toBe("HOST_NOT_FOUND");
    h.state.openByDefault = false;
    expect(await refusal(h.gateway.sessionRename(T3, "release"))).toBe("SESSION_AUTOMATION_OFF");
    expect(names(h)).toContain("build");
    expect(h.commands).toEqual([]);
  });
});

describe("session_history", () => {
  it("[TC-PDMCP-233] reads the lines above the screen too, as plain text, oldest first", async () => {
    const h = await fleet();
    expect(await h.gateway.sessionHistory(T3, 200)).toEqual({ lines: ["one", "two", "three", "$"], reachedOldest: true, screenOnly: false });
  });

  it("[TC-PDMCP-234] answers only the newest maxLines, and says there is more", async () => {
    const h = await fleet();
    expect(await h.gateway.sessionHistory(T3, 2)).toEqual({ lines: ["three", "$"], reachedOldest: false, screenOnly: false });
    (h.panes[0] as { history: string[] }).history = Array.from({ length: 300 }, (_, n) => `row ${n}`);
    const long = await h.gateway.sessionHistory(T3, 200);
    expect([long.lines.length, long.lines[0], long.lines.at(-1), long.reachedOldest]).toEqual([200, "row 102", "$", false]);
  });

  it("[TC-PDMCP-236] says screenOnly for a full-screen program", async () => {
    const h = await fleet();
    (h.panes[0] as { alternate: boolean }).alternate = true;
    (h.engines[0] as { screenOnly: boolean }).screenOnly = true;
    for (const ref of [T3, N1]) expect((await h.gateway.sessionHistory(ref, 200)).screenOnly).toBe(true);
  });

  it("[TC-PDMCP-237] reads a native session by its sessionId and a tmux session by its tmuxId", async () => {
    const h = await fleet();
    expect((await h.gateway.sessionHistory(N1, 200)).lines).toEqual(["alpha", "beta"]);
    await h.gateway.sessionHistory(T3, 200);
    for (const args of h.commands) expect(args[args.indexOf("-t") + 1]).toBe("$3");
  });

  it("[TC-PDMCP-238] reads a session somebody else holds, and types nothing into it", async () => {
    const h = await fleet();
    await h.dispatch.lease(ORG, HOST_A, TMUX_3, RUN, 5 * MINUTE, "run-1");
    expect((await h.gateway.sessionHistory(T3, 200)).lines).toContain("three");
    expect([...new Set(h.commands.map((args) => args[0]))].sort()).toEqual(["capture-pane", "display-message"]);
  });

  it("[TC-PDMCP-239] gives no text where automated input is off, or on another organization's host", async () => {
    const h = await fleet();
    expect(await refusal(h.gateway.sessionHistory({ ...T3, hostId: HOST_X }, 200))).toBe("HOST_NOT_FOUND");
    h.state.openByDefault = false;
    for (const ref of [T3, N1]) expect(await refusal(h.gateway.sessionHistory(ref, 200))).toBe("SESSION_AUTOMATION_OFF");
    h.state.openByDefault = true;
    h.state.serverOn = false;
    expect(await refusal(h.gateway.sessionHistory(T3, 200))).toBe("AUTOMATION_DISABLED");
    expect(h.commands).toEqual([]);
  });

  it("[TC-PDMCP-240] records how many lines were read, never the lines", async () => {
    const h = await fleet();
    await h.gateway.sessionHistory(N1, 200);
    expect(audited(h)).toEqual([{ tool: "session_history", target: { type: "host", id: HOST_A }, metadata: { backend: "native", sessionKey: NATIVE_1, lineCount: 2 } }]);
    expect(JSON.stringify(audited(h))).not.toContain("alpha");
  });
});

describe("session_lease_renew", () => {
  it("[TC-PDMCP-242] moves the lease's end to ttlSec from now", async () => {
    const h = await fleet();
    const mine = await h.gateway.sessionLease(T3, 600);
    h.clock.now += 5 * MINUTE;
    const renewed = await h.gateway.sessionLeaseRenew(mine.leaseId, 1_800);
    expect(Date.parse(renewed.expiresAt)).toBe(h.clock.now + 30 * MINUTE);
    expect(audited(h).at(-1)).toEqual({ tool: "session_lease_renew", target: { type: "lease", id: mine.leaseId }, metadata: { ttlSec: 1_800 } });
  });

  it("[TC-PDMCP-243] takes no new lease for one that expired, was released or never was", async () => {
    const h = await fleet();
    const released = await h.gateway.sessionLease(T3, 600);
    await h.gateway.sessionRelease(released.leaseId);
    const expired = await h.gateway.sessionLease(N1, 60);
    h.clock.now += 2 * MINUTE;
    for (const leaseId of [released.leaseId, expired.leaseId, "dddddddd-dddd-4ddd-8ddd-dddddddddddd"]) {
      expect(await refusal(h.gateway.sessionLeaseRenew(leaseId, 600))).toBe("LEASE_NOT_FOUND");
    }
    // The session is free again, so nothing kept it.
    await h.gateway.sessionLease(N1, 60);
  });

  it("[TC-PDMCP-244] does not renew another organization's lease", async () => {
    const h = await fleet();
    const mine = await h.gateway.sessionLease(T3, 600);
    await h.db.getRepository(AutomationSlot).update({ holderId: mine.leaseId }, { organizationId: OTHER_ORG });
    const before = await h.db.getRepository(AutomationSlot).findOneByOrFail({ holderId: mine.leaseId });
    expect(await refusal(h.gateway.sessionLeaseRenew(mine.leaseId, 3_600))).toBe("LEASE_NOT_FOUND");
    expect((await h.db.getRepository(AutomationSlot).findOneByOrFail({ holderId: mine.leaseId })).expiresAt).toEqual(before.expiresAt);
  });

  it("[TC-PDMCP-246] leaves a lease a person's input stopped as stopped", async () => {
    const h = await fleet();
    const mine = await h.gateway.sessionLease(T3, 600);
    await h.personTypes(mine.leaseId);
    const renewed = await h.gateway.sessionLeaseRenew(mine.leaseId, 1_800);
    expect(renewed.intervenedAt).toBe(new Date(h.clock.now).toISOString());
  });
});

/** A note on the tmux session from a person, and one on the native session. */
async function withNotes(tier: "read" | "operate" = "operate"): Promise<ControlHarness> {
  const h = await fleet(tier);
  const from = { kind: "person" as const, key: "user-2", name: "Lee" };
  await h.notes.send(ORG, { hostId: HOST_A, ...TMUX_3 }, from, "the deploy is waiting");
  h.clock.now += MINUTE;
  await h.notes.send(ORG, { hostId: HOST_A, ...ENGINE_1 }, from, "please review");
  return h;
}

interface Page {
  notes: Array<{ text: string; readAt: string | null }>;
  next: string | null;
}

describe("the note reads", () => {
  it("[TC-PDMCP-248] gives every session's unread count and switch, and no text", async () => {
    const h = await withNotes();
    await h.notes.setAccepting(ORG, { hostId: HOST_A, ...ENGINE_1 }, false);
    const counts = (await h.gateway.notesCounts()) as { sessions: Array<{ sessionKey: string; unread: number; muted: boolean }> };
    expect(counts.sessions.map(({ sessionKey, unread, muted }) => ({ sessionKey, unread, muted })).sort((a, b) => a.sessionKey.localeCompare(b.sessionKey))).toEqual([
      { sessionKey: "$3", unread: 1, muted: false },
      { sessionKey: NATIVE_1, unread: 1, muted: true },
    ]);
    expect(JSON.stringify(counts)).not.toContain("deploy");
  });

  it("[TC-PDMCP-249] narrows the history by words, receiver and read state, and pages by a cursor", async () => {
    const h = await withNotes();
    const texts = async (filter: Parameters<ControlHarness["gateway"]["notesHistory"]>[0]): Promise<string[]> =>
      ((await h.gateway.notesHistory(filter)) as Page).notes.map((note) => note.text);
    expect(await texts({})).toEqual(["please review", "the deploy is waiting"]);
    expect(await texts({ q: "deploy" })).toEqual(["the deploy is waiting"]);
    expect(await texts({ toHost: HOST_X })).toEqual([]);
    expect(await texts({ read: "read" })).toEqual([]);
    const all = (await h.gateway.notesHistory({})) as Page & { toSessions: Array<{ key?: string }> };
    expect(all.next).toBeNull();
    const from = { kind: "person" as const, key: "user-3", name: "Park" };
    // More than a page: the next one starts where this one ended. A session holds ten notes from people, so six take them.
    for (let n = 0; n < 6; n += 1) h.panes.push({ id: `$1${n}`, name: `more-${n}`, history: [], screen: ["$ "], alternate: false });
    await h.beat(HOST_A);
    for (let n = 0; n < 50; n += 1) {
      h.clock.now += MINUTE;
      await h.notes.send(ORG, { hostId: HOST_A, backend: "tmux", sessionKey: `$1${n % 6}` }, { ...from, key: `user-${n}` }, `note ${n}`);
    }
    const first = (await h.gateway.notesHistory({})) as Page;
    expect(first.next).not.toBeNull();
    const second = await texts({ cursor: first.next as string });
    expect(second.length).toBeGreaterThan(0);
    expect(first.notes.map((note) => note.text)).not.toContain(second[0]);
  });

  it("[TC-PDMCP-250] gives one entry for each pair of ends", async () => {
    const h = await withNotes();
    h.clock.now += MINUTE;
    await h.notes.send(ORG, { hostId: HOST_A, ...TMUX_3 }, { kind: "person", key: "user-2", name: "Lee" }, "still waiting");
    const page = (await h.gateway.notesExchanges({})) as { exchanges: Array<{ last: { text: string }; notes: number }>; next: string | null };
    expect(page.exchanges.map(({ last, notes }) => [last.text, notes])).toEqual([["still waiting", 2], ["please review", 1]]);
    expect(page.next).toBeNull();
  });

  it("[TC-PDMCP-252] leaves every note unread", async () => {
    const h = await withNotes();
    await h.gateway.notesCounts();
    await h.gateway.notesHistory({});
    await h.gateway.notesExchanges({});
    expect((await h.noteRows()).map((row) => row.readAt)).toEqual([null, null]);
  });

  it("[TC-PDMCP-253] never shows another organization's notes", async () => {
    const h = await withNotes();
    await h.report(HOST_X, [{ name: "theirs", tmuxId: "$1", attached: 0, windows: 1 }]);
    await h.notes.send(OTHER_ORG, { hostId: HOST_X, backend: "tmux", sessionKey: "$1" }, { kind: "person", key: "user-9", name: "Cho" }, "their secret");
    const all = [await h.gateway.notesCounts(), await h.gateway.notesHistory({}), await h.gateway.notesExchanges({}), await h.gateway.notesHistory({ q: "secret" })];
    expect(JSON.stringify(all)).not.toContain("secret");
    expect(JSON.stringify(all)).not.toContain(HOST_X);
  });

  it("[TC-PDMCP-255] records each read by its number of entries, never a note's text or the words searched for", async () => {
    const h = await withNotes();
    await h.gateway.notesCounts();
    await h.gateway.notesHistory({ q: "deploy" });
    await h.gateway.notesExchanges({ q: "review" });
    expect(audited(h)).toEqual([
      { tool: "session_notes_counts", metadata: { sessions: 2 } },
      { tool: "session_notes_history", metadata: { notes: 1 } },
      { tool: "session_notes_exchanges", metadata: { exchanges: 1 } },
    ]);
  });
});

describe("session_notes_accepting", () => {
  const from = { kind: "person" as const, key: "user-2", name: "Lee" };
  const to = { hostId: HOST_A, ...TMUX_3 };

  it("[TC-PDMCP-257] [TC-PDMCP-258] [TC-PDMCP-259] refuses new notes while off, keeps the old ones, and takes them again once on", async () => {
    const h = await withNotes();
    expect(await h.gateway.notesAccepting(T3, false)).toEqual({ accepting: false });
    expect(await refusal(h.notes.send(ORG, to, from, "are you there"))).toBe("NOTE_TARGET_OFF");
    expect(await h.noteRows()).toHaveLength(2);
    await h.gateway.notesAccepting(T3, true);
    await h.notes.send(ORG, to, from, "back again");
    expect(await h.noteRows()).toHaveLength(3);
    expect(audited(h)).toEqual([false, true].map((accepting) => ({
      tool: "session_notes_accepting",
      target: { type: "session", id: `${HOST_A}/tmux/$3` },
      metadata: { hostId: HOST_A, accepting },
    })));
  });

  it("[TC-PDMCP-260] does not change the switch of another organization's host", async () => {
    const h = await withNotes();
    expect(await refusal(h.gateway.notesAccepting({ ...T3, hostId: HOST_X }, false))).toBe("HOST_NOT_FOUND");
    expect(await h.muteRows()).toEqual([]);
  });
});

describe("a read token", () => {
  it("[TC-PDMCP-232] [TC-PDMCP-248] [TC-PDMCP-240] [TC-PDMCP-247] [TC-PDMCP-251] [TC-PDMCP-261] is refused by the server for all of them", async () => {
    const h = await withNotes("read");
    const calls = [
      () => h.gateway.sessionTerminatePlan(T3), () => h.gateway.sessionTerminate(T3, { name: "build" }), () => h.gateway.sessionRename(T3, "release"),
      () => h.gateway.sessionHistory(T3, 200), () => h.gateway.sessionLeaseRenew("dddddddd-dddd-4ddd-8ddd-dddddddddddd", 600),
      () => h.gateway.notesCounts(), () => h.gateway.notesHistory({}), () => h.gateway.notesExchanges({}), () => h.gateway.notesAccepting(T3, false),
    ];
    for (const call of calls) expect(await refusal(call())).toBe("MCP_TIER_INSUFFICIENT");
    expect(h.commands).toEqual([]);
    expect(await h.muteRows()).toEqual([]);
    expect(names(h)).toEqual(["build", "logs", "agent", "shell"]);
  });
});
