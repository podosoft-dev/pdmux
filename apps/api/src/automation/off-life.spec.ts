import { afterEach, describe, expect, it } from "bun:test";
import type { MuxSession } from "@pdmux/protocol";

import { tmux } from "../claims/testing/claims-harness";
import { HOST_A, ORG, callsHarness, closeCalls, person, targetOf, type CallsHarness } from "../notes/testing/note-calls-harness";
import { ref } from "../notes/testing/notes-harness";
import { HEARTBEAT_SESSIONS_MAX, OFF_KEPT_MS } from "./off-life";
import { SessionAutomation } from "./session-automation.entity";
import { SessionAutomationChoice } from "./session-automation-choice.entity";
import type { SwitchState } from "./session-switches";

/**
 * A host that reports no tmux session for a moment, as its agent does while the tmux program is being replaced
 * (`agent/internal/collect/sessions.go`, `ReadSessions`: the program is not found, so the list is empty and not "unknown").
 */

const open: CallsHarness[] = [];
afterEach(() => closeCalls(open));

const T3 = targetOf(ref(HOST_A, "tmux", "$3"));
const T4 = targetOf(ref(HOST_A, "tmux", "$4"));
const native: MuxSession = { name: "n1", backend: "native", sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", attached: 0, windows: 1 };
const BOTH = [tmux("$3", "w3"), tmux("$4", "w4"), native];
const NONE = [native];
const OFF = { enabled: false, enabledFrom: "session" };
const BY_DEFAULT: SwitchState = { enabled: true, enabledFrom: "organization", wakeOnNotes: true, wakeOnNotesFrom: "organization" };

async function harness(): Promise<CallsHarness> {
  const h = await callsHarness();
  open.push(h);
  await h.beat(HOST_A, BOTH);
  return h;
}

describe("[TC-PDAUTO-575] an off outlives a report without any tmux session", () => {
  it("[TC-PDAUTO-575] the session is off when it is reported again, also after pdmux restarted; what was switched on is not", async () => {
    for (const restarted of [false, true]) {
      const h = await harness();
      await h.dispatch.setEnabled(ORG, HOST_A, T3, false, person);
      await h.dispatch.setEnabled(ORG, HOST_A, T4, true, person);
      await h.dispatch.setWakeOnNotes(ORG, HOST_A, T4, false, person);
      const on = restarted ? h.process() : h;
      for (let beat = 0; beat < 3; beat++) await h.beat(HOST_A, NONE, on);
      await h.beat(HOST_A, BOTH, on);
      expect([restarted, await on.dispatch.switches(ORG, HOST_A, T3)]).toMatchObject([restarted, OFF]);
      expect([restarted, await on.dispatch.switches(ORG, HOST_A, T4)]).toMatchObject([restarted, { ...BY_DEFAULT, wakeOnNotes: false, wakeOnNotesFrom: "session" }]);
      expect(await h.db.getRepository(SessionAutomationChoice).findOneByOrFail({ sessionKey: "$4" })).toMatchObject({ enabled: null, enabledByKey: null, wakeOnNotesByKey: false });
    }
  });

  it("[TC-PDAUTO-575] the older version's permission ends with such a report as before, and an off that is kept is told of no more", async () => {
    const h = await harness();
    await h.dispatch.setEnabled(ORG, HOST_A, T3, false, person);
    await h.dispatch.setEnabled(ORG, HOST_A, T4, true, person);
    await h.db.getRepository(SessionAutomation).insert({ organizationId: ORG, hostId: HOST_A, backend: "tmux", sessionKey: "$4", enabledById: "u1", enabledByName: "Pat" });
    let told = 0;
    h.dispatch.onChange(() => { told += 1; });
    await h.beat(HOST_A, NONE);
    expect([told, await h.db.getRepository(SessionAutomation).count()]).toEqual([1, 0]);
    for (let beat = 0; beat < 3; beat++) await h.beat(HOST_A, NONE);
    expect(told).toBe(1);
  });

  it("[TC-PDAUTO-575] it ends with a report that names another tmux session and not this one, unless that list may be cut", async () => {
    const h = await harness();
    await h.dispatch.setEnabled(ORG, HOST_A, T3, false, person);
    const cut = [tmux("$4", "w4"), ...Array.from({ length: HEARTBEAT_SESSIONS_MAX - 1 }, (_, index) => tmux(`$${index + 100}`))];
    await h.beat(HOST_A, cut);
    expect(await h.dispatch.switches(ORG, HOST_A, T3)).toMatchObject(OFF);
    await h.beat(HOST_A, [tmux("$4", "w4"), native]);
    await h.beat(HOST_A, BOTH);
    expect(await h.dispatch.switches(ORG, HOST_A, T3)).toEqual(BY_DEFAULT);
  });

  it("[TC-PDAUTO-575] and after a day of reports without any, counted anew when one names the session", async () => {
    const h = await harness();
    await h.dispatch.setEnabled(ORG, HOST_A, T3, false, person);
    await h.beat(HOST_A, NONE);
    h.clock.now += OFF_KEPT_MS - 1;
    await h.beat(HOST_A, NONE);
    await h.beat(HOST_A, BOTH);
    expect(await h.dispatch.switches(ORG, HOST_A, T3)).toMatchObject(OFF);
    await h.beat(HOST_A, NONE);
    h.clock.now += OFF_KEPT_MS - 1;
    await h.beat(HOST_A, NONE);
    expect(await h.dispatch.switches(ORG, HOST_A, T3)).toMatchObject(OFF);
    h.clock.now += 1;
    await h.beat(HOST_A, NONE);
    await h.beat(HOST_A, BOTH);
    expect(await h.dispatch.switches(ORG, HOST_A, T3)).toEqual(BY_DEFAULT);
  });
});
