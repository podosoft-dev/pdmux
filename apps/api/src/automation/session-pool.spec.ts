import { afterEach, describe, expect, it } from "bun:test";
import type { MuxActivity, MuxSession } from "@pdmux/protocol";

import { tmux } from "../claims/testing/claims-harness";
import { AppException } from "../common/app-exception";
import type { HostView } from "../hosts/host-view";
import { HOST_A, ORG, callsHarness, closeCalls, doing, person, targetOf, writer, type CallsHarness } from "../notes/testing/note-calls-harness";
import { ref } from "../notes/testing/notes-harness";
import type { HostSession } from "../terminal/session-renames";
import { cleanEngineRuns, engineRun, flow, type EngineRun } from "../workflows/engine-run.fixture";
import { hostsInReach, PickLook } from "../workflows/pick-look";
import type { EngineDependencies } from "../workflows/workflow-engine";
import type { DispatchCaller, DispatchTarget } from "./session-dispatch.service";
import { SHELL_LEFT_ALONE_SEC, chosenFirst, clearsTypedLine, freeSessions } from "./session-pool";

/** What picks a session by itself leaves a person's alone; what names one is not held to that. */

const open: CallsHarness[] = [];
afterEach(async () => {
  await closeCalls(open);
  await cleanEngineRuns();
});

/** The host's time of its report; the server's clock is never asked. */
const AT = 1_797_600_000;
const LONG_AGO = AT - 24 * 3_600;

type From = "session" | "organization";
interface Given { from?: From; attached?: number; activity?: Partial<MuxActivity>; automation?: object }

const session = (name: string, state: string, { from = "organization", attached = 0, activity = {}, automation = {} }: Given = {}): HostSession => ({
  name, backend: "tmux", tmuxId: `$${name.replace(/\D/g, "") || "1"}`, attached, windows: 1,
  activity: { state, source: "process", since: LONG_AGO, ...(state === "idle" ? { profile: "claude" } : {}), ...activity } as MuxActivity,
  automation: { enabled: true, enabledFrom: from, wakeOnNotes: true, wakeOnNotesFrom: "organization", lease: null, pending: null, ...automation },
});
const host = (id: string, sessions: HostSession[], reportedAt: number | null = AT): HostView => ({ id, label: id, online: true, enabled: true, tags: [], reportedAt, sessions }) as unknown as HostView;
const free = (want: "idle" | "shell", sessions: HostSession[], reportedAt: number | null = AT): string[] => freeSessions(host("h1", sessions, reportedAt), { want }).map((found) => found.name);
const clearing = (view: HostView, startClearsLine?: boolean): HostView => ({ ...view, terminal: { nativeSessions: true, screenProtocol: 1, dispatch: true, startClearsLine } });
/** As `free`, on a host whose agent says that it clears a shell's line before it starts something there. */
const freeWhereCleared = (want: "idle" | "shell", sessions: HostSession[], reportedAt: number | null = AT): string[] =>
  freeSessions(clearing(host("h1", sessions, reportedAt), true), { want }).map((found) => found.name);
const picked = (views: HostView[], config: Record<string, unknown>): string[] => new PickLook(hostsInReach(views, undefined, config, () => null)).candidates.map((found) => `${found.hostId}/${found.name}`);

describe("[TC-PDAUTO-484] an AI conversation is chosen only where a person switched the session on", () => {
  const sessions = [session("w1", "idle"), session("w2", "idle", { from: "session" }), session("w3", "idle", { from: "session", attached: 2, activity: { since: AT } })];

  it("[TC-PDAUTO-484] never by the organization's default, however long it has been idle and though nobody has it open", () => {
    expect(free("idle", sessions)).toEqual(["w2", "w3"]);
    expect(picked([host("h1", sessions)], { want: "idle", program: "claude" })).toEqual(["h1/w2", "h1/w3"]);
    expect(picked([host("h1", [sessions[0]!])], { want: "idle" })).toEqual([]);
  });

  it("[TC-PDAUTO-484] one that does not say where its switch comes from is not chosen", () => {
    expect(free("idle", [session("w1", "idle", { automation: { enabledFrom: undefined } })])).toEqual([]);
  });

  it("[TC-PDAUTO-484] keepFree counts only the sessions the step could take", () => {
    expect(picked([host("h1", sessions)], { want: "idle", keepFree: 1 })).toEqual(["h1/w2", "h1/w3"]);
    // Three are idle there, and two can be taken: none is left to take beyond them.
    expect(picked([host("h1", sessions)], { want: "idle", keepFree: 2 })).toEqual([]);
  });
});

describe("[TC-PDAUTO-485] a shell that is on only by the default is not chosen while nothing clears what is typed in it", () => {
  // No host's agent says that it does: half a command at the prompt would run with the one a run types behind it.
  const sessions = [session("w1", "shell"), session("w2", "shell", { from: "session", attached: 1 }), session("w3", "idle")];

  it("[TC-PDAUTO-485] however long it was left alone, by a workflow's pick and by session_find_free", () => {
    expect(clearsTypedLine(host("h1", sessions))).toBe(false);
    expect([free("shell", sessions), picked([host("h1", sessions)], { want: "shell" }), free("shell", [sessions[0]!]), free("idle", sessions)]).toEqual([["w2"], ["h1/w2"], [], []]);
  });

  it("[TC-PDAUTO-485] keepFree does not count it", () => {
    expect(picked([host("h1", sessions)], { want: "shell", keepFree: 1 })).toEqual([]);
  });
});

describe("[TC-PDAUTO-485] where the host's agent clears the line first, only when nobody is at it", () => {
  const shell = (given: Given = {}): HostSession[] => [session("w1", "shell", given)];
  const just = AT - SHELL_LEFT_ALONE_SEC;

  it.each<[string, Given, boolean]>([
    ["empty for a day", {}, true],
    ["empty for a second more than ten minutes", { activity: { since: just - 1 } }, true],
    ["empty for ten minutes", { activity: { since: just } }, false],
    ["opened a moment ago", { activity: { since: AT } }, false],
    ["since when is not known", { activity: { since: undefined } }, false],
    ["open in a viewer", { attached: 1 }, false],
    ["printed something since", { activity: { lastOutputAt: just } }, false],
    ["typed into since", { activity: { humanInputAt: just } }, false],
    ["printed and typed into before that", { activity: { lastOutputAt: just - 1, humanInputAt: just - 1 } }, true],
    ["a program runs in it", { activity: { state: "program" } }, false],
  ])("[TC-PDAUTO-485] %s", (_name, given, taken) => {
    expect(freeWhereCleared("shell", shell(given))).toEqual(taken ? ["w1"] : []);
  });

  it("[TC-PDAUTO-485] only where the host's agent says that it clears the line: an older one, and one that says no, offer none", () => {
    const empty = host("h1", shell());
    const views = [empty, clearing(empty), clearing(empty, false), clearing(empty, true)];
    expect(views.map((view) => freeSessions(view, { want: "shell" }).length)).toEqual([0, 0, 0, 1]);
    // A run's step is given the same list.
    expect(views.map((view) => picked([view], { want: "shell" }).length)).toEqual([0, 0, 0, 1]);
  });

  it("[TC-PDAUTO-485] not a native one in an engine from before creation times, which may refuse every start, unless a person switched it on", () => {
    const native = (from: From, createdAt?: number): HostSession => {
      const { tmuxId: _none, ...one } = shell({ from })[0]!;
      return { ...one, backend: "native", sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", ...(createdAt === undefined ? {} : { createdAt }) };
    };
    const given = [native("organization"), native("organization", LONG_AGO), native("session"), native("session", LONG_AGO)];
    expect(given.map((one) => freeWhereCleared("shell", [one]).length)).toEqual([0, 1, 1, 1]);
  });

  it("[TC-PDAUTO-484] a conversation is not chosen by the default there either", () => {
    expect(freeWhereCleared("idle", [session("w1", "idle")])).toEqual([]);
  });

  it("[TC-PDAUTO-485] one a person switched on is chosen as before: open, just used, and with no times at all", () => {
    expect(free("shell", shell({ from: "session", attached: 2, activity: { since: AT, lastOutputAt: AT, humanInputAt: AT } }))).toEqual(["w1"]);
    expect(free("shell", shell({ from: "session", activity: { since: undefined } }), null)).toEqual(["w1"]);
  });

  it("[TC-PDAUTO-485] how long ago is read from the host's clock, and a host without a report offers none", () => {
    // Its clock is two hours behind the server's: a shell opened there a moment ago is still new.
    const behind = Math.floor(Date.now() / 1000) - 7_200;
    expect(freeWhereCleared("shell", shell({ activity: { since: behind - 5 } }), behind)).toEqual([]);
    expect(freeWhereCleared("shell", shell(), null)).toEqual([]);
  });

  it("[TC-PDAUTO-485] the ones a person switched on come first, on every host, and the rest stay in order", () => {
    const views = [host("h1", [session("w1", "shell"), session("w2", "shell", { from: "session" })]), host("h2", [session("w3", "shell"), session("w4", "shell", { from: "session" })])];
    const rows = views.flatMap((view) => freeSessions(clearing(view, true), { want: "shell" }).map((found) => ({ session: found })));
    expect(rows.sort(chosenFirst).map((row) => row.session.name)).toEqual(["w2", "w4", "w1", "w3"]);
  });

  it("[TC-PDAUTO-485] held, waited for, switched off or with a subagent at work, none is free", () => {
    const lease = { leaseId: "l", expiresAt: "", intervenedAt: null, intervenedBy: null };
    for (const given of [{ automation: { lease } }, { automation: { pending: { id: "p", action: "send", status: "queued" } } }, { automation: { enabled: false } }, { activity: { background: { agents: 1, others: 0 } } }]) {
      expect(free("idle", [session("w1", "idle", { from: "session", ...given })])).toEqual([]);
    }
    // The asker's own lease is the one exception.
    expect(freeSessions(host("h1", [session("w1", "idle", { from: "session", automation: { lease } })]), { want: "idle", held: true })).toHaveLength(1);
  });
});

describe("[TC-PDAUTO-485] a run looks again once it holds the session", () => {
  const picks = (want: "idle" | "shell"): Record<string, unknown> => flow([{ id: "pick", type: "session.pick", config: { want }, timeoutMs: 60_000 }], [["start", "pick"]]);

  /** An engine over hosts that list `listed`, and say `now` of them when asked one by one. */
  async function picking(listed: HostSession[], now: HostSession[] | Error): Promise<{ run: EngineRun; leased: string[]; released: string[] }> {
    const leased: string[] = [];
    const released: string[] = [];
    const dispatch = {
      lease: async (_organizationId: string, _hostId: string, target: DispatchTarget) => {
        leased.push(target.sessionKey);
        return { leaseId: `lease-${target.sessionKey}`, expiresAt: "2026-12-16T01:00:00.000Z" };
      },
      releaseLease: async (_organizationId: string, leaseId: string) => { released.push(leaseId); return { released: true }; },
      leasesOfRun: async () => [],
      renewLease: async () => undefined,
    } as unknown as EngineDependencies["dispatch"];
    const hosts = {
      list: async () => [host("h1", listed)],
      getView: async () => { if (now instanceof Error) throw now; return host("h1", now); },
      getById: async () => ({ organizationId: "org" }),
      heartbeatReceivedAt: () => null,
    } as unknown as EngineDependencies["hosts"];
    return { run: await engineRun({ dispatch, hosts }), leased, released };
  }

  const ON = { from: "session" } as const;

  it("[TC-PDAUTO-485] and lets go of one somebody took for something else meanwhile, for the next", async () => {
    const { run, leased, released } = await picking([session("w1", "shell", ON), session("w2", "shell", ON)], [session("w1", "program", ON), session("w2", "shell", ON)]);
    const { id } = await run.start(picks("shell"));
    expect((await run.steps(id)).get("pick")).toMatchObject({ status: "succeeded", output: { sessionKey: "$2" } });
    expect([leased, released[0]]).toEqual([["$1", "$2"], "lease-$1"]);
  });

  it("[TC-PDAUTO-573] and lets go of one that is another tmux session under the same number by now, though that one is free too", async () => {
    const made = (createdAt: number): HostSession[] => [{ ...session("w1", "shell", ON), createdAt }];
    const { run, released } = await picking(made(AT - 900), made(AT));
    const { id } = await run.start(picks("shell"));
    expect([(await run.steps(id)).get("pick")?.status, released]).toEqual(["waiting", ["lease-$1"]]);
    const same = await picking(made(AT - 900), made(AT - 900));
    const chosen = await same.run.start(picks("shell"));
    expect((await same.run.steps(chosen.id)).get("pick")).toMatchObject({ status: "succeeded", output: { sessionKey: "$1", sessionCreatedAt: AT - 900 } });
  });

  it("[TC-PDAUTO-485] and waits, holding nothing, when that was the only one, its host is gone, or it cannot be read", async () => {
    // Its switch went with the session, and the next one with its number is on by the default alone.
    for (const now of [[session("w1", "shell")], new AppException("HOST_NOT_FOUND", "Host not found", 404), new Error("database is locked")]) {
      const { run, released } = await picking([session("w1", "shell", ON)], now);
      const { id } = await run.start(picks("shell"));
      expect((await run.steps(id)).get("pick")).toMatchObject({ status: "waiting", wakeKind: "pick" });
      expect(released).toEqual(["lease-$1"]);
    }
  });

  it("[TC-PDAUTO-484] says why nothing could be chosen without saying that input is off, and how to offer a session", async () => {
    for (const want of ["idle", "shell"] as const) {
      const { run, leased } = await picking([session("w1", want)], [session("w1", want)]);
      const { id } = await run.start(picks(want));
      run.clock.now += 61_000;
      await run.sweep();
      await run.settle();
      const step = (await run.steps(id)).get("pick");
      expect([want, step?.status, step?.code, leased]).toEqual([want, "failed", "NO_SESSION", []]);
      expect(step?.message).toContain("only a session somebody switched automated input on for");
      expect(step?.message).toContain("switch automated input off and on again in its pane menu");
      expect(step?.message).not.toMatch(/(turned|switched|is|are) off/);
    }
  });
});

describe("[TC-PDAUTO-486] what names its session follows the default, also where nothing would choose it", () => {
  const T3 = targetOf(ref(HOST_A, "tmux", "$3"));
  const RUN: DispatchCaller = { id: "run", name: "Run", via: "flow" };
  const MINUTE = 60_000;

  /** A person's conversation, open on their screen and idle for a minute. */
  async function conversation(): Promise<{ h: CallsHarness; offered: () => Promise<string[]> }> {
    const h = await callsHarness();
    open.push(h);
    const at = (): MuxSession => ({ ...doing(tmux("$3", "w3"), "idle", h.clock.now - MINUTE), attached: 1 });
    await h.beat(HOST_A, [at()]);
    const offered = async (): Promise<string[]> => picked(await h.dispatch.decorate(ORG, [host(HOST_A, [at()])]), { want: "idle" });
    return { h, offered };
  }

  it("[TC-PDAUTO-486] a dispatch from the API and MCP, and a run's hold and its request there", async () => {
    const { h, offered } = await conversation();
    expect(await offered()).toEqual([]);
    for (const via of ["web", "mcp"] as const) {
      await h.dispatch.submit({ organizationId: ORG, hostId: HOST_A, target: T3, action: "send", request: { text: via, submit: true }, caller: { ...RUN, via } });
      await h.drain();
      h.live.clear();
    }
    const { leaseId } = await h.dispatch.lease(ORG, HOST_A, T3, RUN);
    await h.dispatch.submit({ organizationId: ORG, hostId: HOST_A, target: T3, action: "send", request: { text: "flow", submit: true }, caller: RUN, leaseId });
    await h.drain();
    expect(h.typed.map((entry) => entry.text)).toEqual(["web", "mcp", "flow"]);
  });

  it("[TC-PDAUTO-486] the wake on a note", async () => {
    const { h, offered } = await conversation();
    await h.notes.send(ORG, ref(HOST_A, "tmux", "$3"), writer("w9"), "over to you");
    const since = h.clock.now - MINUTE;
    for (let beat = 0; beat < 2; beat += 1) {
      h.clock.now += 5_000;
      await h.beat(HOST_A, [{ ...doing(tmux("$3", "w3"), "idle", since), attached: 1 }]);
    }
    await h.drain();
    expect([await offered(), h.typed.length, (await h.wakes()).map((row) => row.status)]).toEqual([[], 1, ["done"]]);
  });

  it("[TC-PDAUTO-484] and switched off and on again by a person, the session is one that can be chosen", async () => {
    const { h, offered } = await conversation();
    await h.dispatch.setEnabled(ORG, HOST_A, T3, false, person);
    expect(await offered()).toEqual([]);
    await h.dispatch.setEnabled(ORG, HOST_A, T3, true, person);
    expect(await offered()).toEqual([`${HOST_A}/w3`]);
  });

  it("[TC-PDAUTO-576] a key that switches the named session on offers it as a person does; one that switches only its wake on does not", async () => {
    const { h, offered } = await conversation();
    const key = { ...person, name: "ci", by: "key" } as const;
    await h.dispatch.setWakeOnNotes(ORG, HOST_A, T3, true, key);
    expect(await offered()).toEqual([]);
    await h.dispatch.setEnabled(ORG, HOST_A, T3, true, key);
    expect(await h.dispatch.switches(ORG, HOST_A, T3)).toMatchObject({ enabled: true, enabledFrom: "session" });
    expect(await offered()).toEqual([`${HOST_A}/w3`]);
  });
});
