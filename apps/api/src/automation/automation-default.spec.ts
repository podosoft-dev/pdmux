import { afterEach, describe, expect, it, spyOn } from "bun:test";
import type { MuxSession } from "@pdmux/protocol";

import { AppException } from "../common/app-exception";
import { FleetSetting } from "../fleet/fleet-setting.entity";
import type { HostView } from "../hosts/host-view";
import { Host } from "../hosts/host.entity";
import { HOST_A, ORG, callsHarness, closeCalls, closedByDefault, doing, person, targetOf, type CallsHarness } from "../notes/testing/note-calls-harness";
import { ref } from "../notes/testing/notes-harness";
import { tmux } from "../claims/testing/claims-harness";
import { AutomationSlot } from "./automation-slot.entity";
import { SessionAutomation } from "./session-automation.entity";
import { SessionAutomationChoice } from "./session-automation-choice.entity";
import { SessionDispatch } from "./session-dispatch.entity";
import type { DispatchCaller, DispatchSubmit, DispatchTarget } from "./session-dispatch.service";
import { SessionSwitches, type SwitchCaller, type SwitchHand } from "./session-switches";

/** Automated input is on for a session until somebody chooses otherwise, for it or for the organization. */

const open: CallsHarness[] = [];
afterEach(() => closeCalls(open));

const NATIVE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const T3 = targetOf(ref(HOST_A, "tmux", "$3"));
const T4 = targetOf(ref(HOST_A, "tmux", "$4"));
const N1 = targetOf(ref(HOST_A, "native", NATIVE_ID));
const native: MuxSession = { name: "n1", backend: "native", sessionId: NATIVE_ID, attached: 0, windows: 1 };
/** How each way in records itself. */
const CALLERS: DispatchCaller[] = [{ id: "u2", name: "Key", via: "web" }, { id: "u2", name: "Key", via: "mcp" }, { id: "run", name: "Run", via: "flow" }];

/** A host with two tmux sessions and a native one, each an AI CLI at its prompt. */
async function harness(): Promise<CallsHarness> {
  const h = await callsHarness();
  open.push(h);
  await h.beat(HOST_A, idleSessions(h));
  return h;
}

const idleSessions = (h: CallsHarness): MuxSession[] => [tmux("$3", "w3"), tmux("$4", "w4"), native].map((session) => doing(session, "idle", h.clock.now));

const sending = (target: DispatchTarget, text = "go on", caller = CALLERS[0]!): DispatchSubmit => ({ organizationId: ORG, hostId: HOST_A, target, action: "send", request: { text, submit: true }, caller });

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error: unknown) {
    if (error instanceof AppException) return error.code;
    throw error;
  }
  return "accepted";
}

/** The host, with its sessions and what was chosen for them, moves to another organization. */
const moveTo = (h: CallsHarness, organizationId: string): Promise<unknown> => h.db.getRepository(Host).update({ id: HOST_A }, { organizationId });

const answers = (h: CallsHarness, ...targets: DispatchTarget[]): Promise<string[]> => Promise.all(targets.map((target) => refusal(h.dispatch.submit(sending(target)))));

/** What 0.27.0 takes as allowed, and as woken by a note: it asks whether a row is there, and reads the row's one column. */
async function readByOlder(h: CallsHarness, target: DispatchTarget): Promise<{ enabled: boolean; wakeOnNotes: boolean }> {
  const row = await h.db.getRepository(SessionAutomation).findOne({ where: { hostId: HOST_A, ...target } });
  return { enabled: row !== null, wakeOnNotes: row?.wakeOnNotes ?? false };
}

describe("[TC-PDAUTO-474] a session nobody decided for takes automated input", () => {
  it("[TC-PDAUTO-474] native and tmux show it on from the organization's default", async () => {
    const h = await harness();
    const [view] = await h.dispatch.decorate(ORG, [{ id: HOST_A, sessions: idleSessions(h) } as unknown as HostView]);
    const undecided = { enabled: true, enabledFrom: "organization", wakeOnNotes: true, wakeOnNotesFrom: "organization", lease: null, pending: null } as const;
    expect(view?.sessions?.map((session) => [session.name, session.automation])).toEqual([["w3", undecided], ["w4", undecided], ["n1", undecided]]);
    expect(await h.db.getRepository(SessionAutomationChoice).count()).toBe(0);
  });

  it("[TC-PDAUTO-474] what a key, MCP and a workflow send goes in, and only into a CLI that is idle", async () => {
    const h = await harness();
    for (const [index, caller] of CALLERS.entries()) {
      for (const target of [T3, N1]) await h.dispatch.submit(sending(target, `${caller.via} ${index}`, caller));
      await h.drain();
      // It is at its prompt again before the next one sends.
      h.live.clear();
    }
    expect(h.typed.map((entry) => entry.text)).toEqual(["web 0", "web 0", "mcp 1", "mcp 1", "flow 2", "flow 2"]);
    h.typed.length = 0;
    await h.beat(HOST_A, [doing(tmux("$3", "w3"), "busy", h.clock.now)]);
    const row = await h.dispatch.submit(sending(T3, "too soon"));
    await h.drain();
    expect([(await h.dispatch.get(ORG, row.id)).code, h.typed]).toEqual(["NOT_READY", []]);
  });
});

describe("[TC-PDAUTO-475] a session a person switched off stays off", () => {
  it("[TC-PDAUTO-475] over a restart and while the organization's default goes off and on", async () => {
    const h = await harness();
    const held = await h.dispatch.lease(ORG, HOST_A, T3, CALLERS[2]!);
    await h.dispatch.setEnabled(ORG, HOST_A, T3, false, person);
    expect(await h.db.getRepository(AutomationSlot).count({ where: { holderId: held.leaseId } })).toBe(0);
    const stays = { enabled: false, enabledFrom: "session", wakeOnNotes: false };
    for (const step of ["now", "default off", "default on", "restarted"]) {
      if (step.startsWith("default")) await h.settings.update(ORG, { automatedInputDefault: step === "default on" });
      const { dispatch } = step === "restarted" ? h.process() : h;
      expect([step, await dispatch.switches(ORG, HOST_A, T3)]).toMatchObject([step, stays]);
      expect([step, await refusal(dispatch.submit(sending(T3))), await refusal(dispatch.lease(ORG, HOST_A, T3, CALLERS[2]!))]).toEqual([step, "SESSION_AUTOMATION_OFF", "SESSION_AUTOMATION_OFF"]);
    }
    expect(await refusal(h.dispatch.submit(sending(N1)))).toBe("accepted");
  });

  it("[TC-PDAUTO-475] one switched off after it was asked does not get what was queued", async () => {
    const h = await harness();
    const row = await h.dispatch.submit(sending(T3));
    await h.dispatch.setEnabled(ORG, HOST_A, T3, false, person);
    await h.drain();
    expect([(await h.dispatch.get(ORG, row.id)).code, h.typed]).toEqual(["SESSION_AUTOMATION_OFF", []]);
  });
});

describe("[TC-PDAUTO-476] with the organization's default off, only a session somebody switched on takes input", () => {
  it("[TC-PDAUTO-476] every undecided one is refused, the chosen one is not, and another organization keeps its own default", async () => {
    const h = await harness();
    await h.settings.update(ORG, { automatedInputDefault: false });
    await h.dispatch.setEnabled(ORG, HOST_A, T4, true, person);
    expect(await answers(h, T3, N1, T4)).toEqual(["SESSION_AUTOMATION_OFF", "SESSION_AUTOMATION_OFF", "accepted"]);
    // Off for input is off for the wake as well, whatever the wake's own default says.
    expect(await h.dispatch.switches(ORG, HOST_A, T3)).toEqual({ enabled: false, enabledFrom: "organization", wakeOnNotes: false, wakeOnNotesFrom: "organization" });
    expect((await h.settings.resolve("org-2")).automatedInputDefault).toBe(true);
  });
});

describe("[TC-PDAUTO-477] the server's switch, the organization's pause and the host's own each stop everything", () => {
  it("[TC-PDAUTO-477] nothing is recorded while one stands, and what was queued before it is not typed", async () => {
    const stops: [string, (h: CallsHarness) => void][] = [
      ["AUTOMATION_DISABLED", (h) => { h.state.serverOn = false; }],
      ["AUTOMATION_PAUSED", (h) => { h.state.paused = true; }],
      ["DISPATCH_DISABLED", (h) => { h.state.takesInput = false; }],
    ];
    for (const [code, stop] of stops) {
      const h = await harness();
      const queued = await h.dispatch.submit(sending(T4));
      stop(h);
      expect(await answers(h, T3, N1)).toEqual([code, code]);
      await h.drain();
      expect([code, (await h.dispatch.get(ORG, queued.id)).code, (await h.dispatchRows()).length, h.typed, h.frames]).toEqual([code, code, 1, [], []]);
    }
  });
});

describe("[TC-PDAUTO-478] a default that cannot be read is off", () => {
  it("[TC-PDAUTO-478] for any stored value but the one word, and a chosen session keeps its choice", async () => {
    const h = await harness();
    await h.dispatch.setEnabled(ORG, HOST_A, T4, true, person);
    const stored = h.db.getRepository(FleetSetting);
    for (const value of ["", "1", "TRUE", " true", "yes", "null", "{}", "tru"]) {
      for (const key of ["automatedInputDefault", "wakeOnNotesDefault"]) await stored.upsert({ organizationId: ORG, key, value }, ["organizationId", "key"]);
      expect([value, await h.dispatch.switches(ORG, HOST_A, T3)]).toMatchObject([value, { enabled: false, wakeOnNotes: false }]);
      expect([value, await h.dispatch.switches(ORG, HOST_A, T4)]).toMatchObject([value, { enabled: true, wakeOnNotes: false }]);
      expect([value, ...(await answers(h, T3, T4))]).toEqual([value, "SESSION_AUTOMATION_OFF", "accepted"]);
    }
  });

  it("[TC-PDAUTO-478] where the settings cannot be read at all", async () => {
    const h = await harness();
    await h.dispatch.setEnabled(ORG, HOST_A, T4, true, person);
    const unreadable = new SessionSwitches(
      h.db.getRepository(SessionAutomationChoice), h.db.getRepository(SessionAutomation),
      { resolve: async () => { throw new Error("connection lost"); } }, () => h.clock.now,
    );
    const switchOf = await unreadable.ofHosts(ORG, [HOST_A]);
    expect([T3, N1, T4].map((target) => switchOf({ ...target, hostId: HOST_A }).enabled)).toEqual([false, false, true]);
    expect((await unreadable.of(ORG, { ...T3, hostId: HOST_A })).enabled).toBe(false);
  });
});

describe("[TC-PDAUTO-479] what was chosen for a tmux session ends with it", () => {
  it("[TC-PDAUTO-479] a new session with the same number follows the organization's default, and a native one keeps its choice", async () => {
    const h = await harness();
    for (const target of [T3, N1]) await h.dispatch.setEnabled(ORG, HOST_A, target, false, person);
    await h.beat(HOST_A, [tmux("$4", "w4")]);
    await h.beat(HOST_A, [tmux("$3", "another"), tmux("$4", "w4"), native]);
    expect(await h.dispatch.switches(ORG, HOST_A, T3)).toMatchObject({ enabled: true, enabledFrom: "organization" });
    expect(await h.dispatch.switches(ORG, HOST_A, N1)).toMatchObject({ enabled: false, enabledFrom: "session" });
    await h.settings.update(ORG, { automatedInputDefault: false });
    expect(await h.dispatch.switches(ORG, HOST_A, T3)).toMatchObject({ enabled: false, enabledFrom: "organization" });
  });

  it("[TC-PDAUTO-479] what was queued for it is refused as gone, with its lease, and is not typed into the next one with its number", async () => {
    for (const restarted of [false, true]) {
      const h = await harness();
      // Undecided, so no row of its own says that it ended.
      const held = await h.dispatch.lease(ORG, HOST_A, T3, CALLERS[2]!);
      const row = await h.dispatch.submit({ ...sending(T3, "for the one that ended", CALLERS[2]!), leaseId: held.leaseId });
      const others = [await h.dispatch.submit(sending(T4, "for w4")), await h.dispatch.submit(sending(N1, "for n1"))];
      const on = restarted ? h.process() : h;
      if (restarted) on.queued.push(...h.queued.splice(0));
      await h.beat(HOST_A, [tmux("$4", "w4")], on);
      await h.beat(HOST_A, [doing(tmux("$3", "another"), "idle", h.clock.now), doing(tmux("$4", "w4"), "idle", h.clock.now), doing(native, "idle", h.clock.now)], on);
      await h.drain(on);
      expect([restarted, await h.dispatch.get(ORG, row.id)]).toMatchObject([restarted, { status: "refused", code: "SESSION_GONE", sentAt: null }]);
      expect(await h.db.getRepository(AutomationSlot).count({ where: { holderId: held.leaseId } })).toBe(0);
      expect(await Promise.all(others.map(async ({ id }) => (await h.dispatch.get(ORG, id)).code))).toEqual(["ok", "ok"]);
      expect(h.typed.map((entry) => entry.text).sort()).toEqual(["for n1", "for w4"]);
    }
  });
});

describe("[TC-PDAUTO-479] a report that could not be worked through is not taken for done", () => {
  it("[TC-PDAUTO-479] what was queued for an ended session is refused at the next report", async () => {
    const h = await harness();
    const row = await h.dispatch.submit(sending(T3));
    const broken = spyOn(h.db.getRepository(SessionDispatch), "find").mockRejectedValueOnce(new Error("database is locked"));
    const rest = [tmux("$4", "w4"), native];
    await expect(h.dispatch.noteHeartbeat(HOST_A, rest)).rejects.toThrow("database is locked");
    broken.mockRestore();
    expect((await h.dispatch.get(ORG, row.id)).status).toBe("queued");
    await h.dispatch.noteHeartbeat(HOST_A, rest);
    expect(await h.dispatch.get(ORG, row.id)).toMatchObject({ status: "refused", code: "SESSION_GONE" });
  });
});

describe("[TC-PDAUTO-480] the program before this one never reads more as allowed than it had", () => {
  it("[TC-PDAUTO-480] a switch turned off, a wake turned off and a session that ended are off for it too, and nothing new is on", async () => {
    const h = await harness();
    // As the older program left them, and as the migration copied them.
    const before = [["$3", true], ["$4", true], ["$5", true]] as const;
    for (const [sessionKey, wakeOnNotes] of before) {
      await h.db.getRepository(SessionAutomation).insert({ organizationId: ORG, hostId: HOST_A, backend: "tmux", sessionKey, enabledById: "u1", enabledByName: "Pat", wakeOnNotes });
      await h.db.getRepository(SessionAutomationChoice).insert({ organizationId: ORG, hostId: HOST_A, backend: "tmux", sessionKey, enabled: true, wakeOnNotes, decidedById: "u1", decidedByName: "Pat", decidedAt: new Date(h.clock.now) });
    }
    const T5 = targetOf(ref(HOST_A, "tmux", "$5"));
    for (const target of [T3, T4, T5]) expect(await readByOlder(h, target)).toEqual({ enabled: true, wakeOnNotes: true });
    await h.dispatch.setEnabled(ORG, HOST_A, T3, false, person);
    await h.dispatch.setWakeOnNotes(ORG, HOST_A, T4, false, person);
    await h.dispatch.setEnabled(ORG, HOST_A, N1, true, person);
    await h.beat(HOST_A, [tmux("$3", "w3"), tmux("$4", "w4"), native]);
    expect(await Promise.all([T3, T4, T5, N1].map((target) => readByOlder(h, target)))).toEqual([
      { enabled: false, wakeOnNotes: false }, { enabled: true, wakeOnNotes: false }, { enabled: false, wakeOnNotes: false }, { enabled: false, wakeOnNotes: false },
    ]);
    // On again here is still off there: an older program asks a person once more.
    await h.dispatch.setEnabled(ORG, HOST_A, T3, true, person);
    expect((await readByOlder(h, T3)).enabled).toBe(false);
  });

  it("[TC-PDAUTO-480] a choice that cannot be stored leaves both tables as they were", async () => {
    const h = await harness();
    await h.db.getRepository(SessionAutomation).insert({ organizationId: ORG, hostId: HOST_A, backend: "tmux", sessionKey: "$3", enabledById: "u1", enabledByName: "Pat", wakeOnNotes: true });
    const nameless = { ...person, name: null as unknown as string };
    await expect(h.dispatch.setEnabled(ORG, HOST_A, T3, false, nameless)).rejects.toThrow();
    expect([await readByOlder(h, T3), await h.db.getRepository(SessionAutomationChoice).count()]).toEqual([{ enabled: true, wakeOnNotes: true }, 0]);
  });
});

describe("[TC-PDAUTO-476] the default is the organization's the host is in", () => {
  it("[TC-PDAUTO-476] what one organization switched on is not on for the next one the host moves to, and what it switched off stays off", async () => {
    const h = await harness();
    await h.dispatch.setEnabled(ORG, HOST_A, T3, true, person);
    await h.dispatch.setEnabled(ORG, HOST_A, T4, false, person);
    await closedByDefault(h, "org-2");
    expect(await h.dispatch.switches("org-2", HOST_A, T3)).toMatchObject({ enabled: false, enabledFrom: "organization" });
    await h.settings.update("org-2", { automatedInputDefault: true });
    expect(await h.dispatch.switches("org-2", HOST_A, T4)).toMatchObject({ enabled: false, enabledFrom: "session" });
  });
});

describe("[TC-PDAUTO-542] what a person switched off, a key of the read-and-write grade does not switch on again", () => {
  const as = (by: SwitchHand): SwitchCaller => ({ id: by, name: by, by });
  type Set = (h: CallsHarness, on: boolean, by: SwitchHand, organizationId?: string) => Promise<unknown>;
  const SWITCHES: ["enabled" | "wakeOnNotes", string, Set][] = [
    ["enabled", "automated input", (h, on, by, organizationId = ORG) => h.dispatch.setEnabled(organizationId, HOST_A, T3, on, as(by))],
    ["wakeOnNotes", "the wake on a note", (h, on, by, organizationId = ORG) => h.dispatch.setWakeOnNotes(organizationId, HOST_A, T3, on, as(by))],
  ];

  for (const [field, what, set] of SWITCHES) {
    it(`[TC-PDAUTO-542] ${field}: the key is refused with the reason and who can, and a person and a key of the admin grade are not`, async () => {
      const h = await harness();
      for (const by of ["person", "admin-key"] as const) {
        await set(h, false, "person");
        let refused: unknown;
        await set(h, true, "key").catch((error: unknown) => { refused = error; });
        expect(refused).toMatchObject({ code: "AUTOMATION_OFF_BY_PERSON", statusCode: 403 });
        expect((refused as Error).message).toContain(`A person switched ${what} off for this session`);
        expect((refused as Error).message).toContain("A person can, in the session's pane menu, and so can a key of the admin tier");
        expect((await h.dispatch.switches(ORG, HOST_A, T3))[field]).toBe(false);
        await set(h, true, by);
        expect([by, (await h.dispatch.switches(ORG, HOST_A, T3))[field]]).toEqual([by, true]);
      }
    });

    it(`[TC-PDAUTO-542] ${field}: every other change is open to it: undecided to on, on to off, and its own off`, async () => {
      const h = await harness();
      await set(h, true, "key");
      await set(h, false, "key");
      await set(h, true, "key");
      await set(h, true, "person");
      await set(h, false, "key");
      await set(h, true, "key");
      await set(h, false, "admin-key");
      await set(h, true, "key");
      expect((await h.dispatch.switches(ORG, HOST_A, T3))[field]).toBe(true);
    });

    it(`[TC-PDAUTO-542] ${field}: a key that repeats a person's off does not make it its own, and a move to another organization does not either`, async () => {
      const h = await harness();
      await set(h, false, "person");
      for (const by of ["key", "admin-key"] as const) await set(h, false, by);
      expect(await refusal(set(h, true, "key"))).toBe("AUTOMATION_OFF_BY_PERSON");
      await moveTo(h, "org-2");
      expect(await refusal(set(h, true, "key", "org-2"))).toBe("AUTOMATION_OFF_BY_PERSON");
      await moveTo(h, ORG);
      // A person who repeats a key's off does make it theirs.
      await set(h, true, "person");
      for (const by of ["key", "person"] as const) await set(h, false, by);
      expect(await refusal(set(h, true, "key"))).toBe("AUTOMATION_OFF_BY_PERSON");
    });
  }

  it("[TC-PDAUTO-542] a refused change leaves the row as it was, and an off whose maker is not known counts as a person's", async () => {
    const h = await harness();
    await h.dispatch.setEnabled(ORG, HOST_A, T3, false, as("person"));
    const stored = () => h.db.getRepository(SessionAutomationChoice).find();
    const before = await stored();
    h.clock.now += 60_000;
    expect(await refusal(h.dispatch.setEnabled(ORG, HOST_A, T3, true, as("key")))).toBe("AUTOMATION_OFF_BY_PERSON");
    expect(await stored()).toEqual(before);
    await h.db.getRepository(SessionAutomationChoice).update({ sessionKey: "$3" }, { enabledByKey: null });
    expect(await refusal(h.dispatch.setEnabled(ORG, HOST_A, T3, true, as("key")))).toBe("AUTOMATION_OFF_BY_PERSON");
  });
});

describe("[TC-PDAUTO-540] what another organization switched on does not come back with a change of this one", () => {
  const ORG_2 = "org-2";
  /** The first organization chose both switches of w3, and the host moved to one that has both defaults off. */
  const moved = async (first: { enabled: boolean; wakeOnNotes: boolean }): Promise<CallsHarness> => {
    const h = await harness();
    await h.db.getRepository(SessionAutomationChoice).insert({ organizationId: ORG, hostId: HOST_A, backend: "tmux", sessionKey: "$3", ...first, decidedById: "u1", decidedByName: "Pat", decidedAt: new Date(h.clock.now) });
    await closedByDefault(h, ORG_2);
    await moveTo(h, ORG_2);
    return h;
  };

  it("[TC-PDAUTO-540] changing one switch leaves the other one to the default, either way round", async () => {
    const wake = await moved({ enabled: false, wakeOnNotes: true });
    await wake.dispatch.setEnabled(ORG_2, HOST_A, T3, true, person);
    expect(await wake.dispatch.switches(ORG_2, HOST_A, T3)).toEqual({ enabled: true, enabledFrom: "session", wakeOnNotes: false, wakeOnNotesFrom: "organization" });
    const input = await moved({ enabled: true, wakeOnNotes: true });
    await input.dispatch.setWakeOnNotes(ORG_2, HOST_A, T3, false, person);
    expect(await input.dispatch.switches(ORG_2, HOST_A, T3)).toEqual({ enabled: false, enabledFrom: "organization", wakeOnNotes: false, wakeOnNotesFrom: "session" });
  });

  it("[TC-PDAUTO-540] an off of the first organization stays, and inside one organization both stay as chosen", async () => {
    const off = await moved({ enabled: true, wakeOnNotes: false });
    await off.dispatch.setEnabled(ORG_2, HOST_A, T3, true, person);
    await off.settings.update(ORG_2, { wakeOnNotesDefault: true });
    expect(await off.dispatch.switches(ORG_2, HOST_A, T3)).toMatchObject({ enabled: true, wakeOnNotes: false, wakeOnNotesFrom: "session" });
    const same = await moved({ enabled: false, wakeOnNotes: true });
    await moveTo(same, ORG);
    await same.dispatch.setEnabled(ORG, HOST_A, T3, true, person);
    expect(await same.dispatch.switches(ORG, HOST_A, T3)).toEqual({ enabled: true, enabledFrom: "session", wakeOnNotes: true, wakeOnNotesFrom: "session" });
  });
});
