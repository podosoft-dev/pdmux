import { afterEach, describe, expect, it } from "bun:test";
import type { MuxActivity } from "@pdmux/protocol";

import { tmux } from "../claims/testing/claims-harness";
import type { FleetSettings } from "../fleet/fleet-settings";
import { HOST_A, ORG, callsHarness, closeCalls, doing, person, targetOf, writer, type CallsHarness } from "./testing/note-calls-harness";
import { ref } from "./testing/notes-harness";

/** The two clocks of a wake: the host's, which its sessions' times are in, and the moment the default began to hold. */

const open: CallsHarness[] = [];
afterEach(() => closeCalls(open));

const A3 = ref(HOST_A, "tmux", "$3");
const T3 = targetOf(A3);
const MINUTE = 60_000;

async function harness(hostBehindMs = 0): Promise<CallsHarness> {
  const h = await callsHarness();
  h.state.hostBehindMs = hostBehindMs;
  await h.beat(HOST_A, [tmux("$3", "w3")]);
  open.push(h);
  return h;
}

/** The host's clock, in whole seconds, `agoMs` ago. */
const hostSec = (h: CallsHarness, agoMs = 0): number => Math.floor((h.clock.now - h.state.hostBehindMs - agoMs) / 1000);
const send = (h: CallsHarness, text = "look") => h.notes.send(ORG, A3, writer("w9"), text);

/** Two beats, 5 seconds apart, with `$3` at its prompt since `idleMs` before the first of them; `extra` by the host's clock. */
async function idleBeats(h: CallsHarness, idleMs = MINUTE, extra: Partial<MuxActivity> = {}): Promise<void> {
  const since = hostSec(h, idleMs) * 1000;
  for (let beat = 0; beat < 2; beat += 1) {
    h.clock.now += 5_000;
    await h.beat(HOST_A, [doing(tmux("$3", "w3"), "idle", since, extra)]);
  }
  await h.drain();
}

/** The session read what it was woken for, and is at its prompt again a quarter of an hour later. */
async function later(h: CallsHarness): Promise<void> {
  await h.notes.ackAll(ORG, A3);
  h.live.clear();
  h.clock.now += 15 * MINUTE;
}

const CLOCKS: [string, number][] = [["right", 0], ["10 minutes behind", 10 * MINUTE], ["10 minutes ahead", -10 * MINUTE]];

describe("[TC-PDCOORD-212] a person who typed in the last two minutes is left alone, whatever the host's clock says", () => {
  it.each(CLOCKS)("[TC-PDCOORD-212] a host whose clock is %s: not a minute after the typing, and once two have gone by", async (_name, behind) => {
    const h = await harness(behind);
    await send(h);
    const typed = hostSec(h);
    h.clock.now += MINUTE;
    await idleBeats(h, MINUTE, { humanInputAt: typed });
    await idleBeats(h, MINUTE, { humanAnswerAt: typed });
    expect(h.typed).toEqual([]);
    h.clock.now += 2 * MINUTE;
    await idleBeats(h, MINUTE, { humanInputAt: typed });
    expect(h.typed).toHaveLength(1);
  });

  it.each(CLOCKS)("[TC-PDCOORD-212] a host whose clock is %s: typed while the wake waited to go out, it does not", async (_name, behind) => {
    const h = await harness(behind);
    await send(h);
    const since = hostSec(h, MINUTE) * 1000;
    for (const typed of [undefined, undefined, hostSec(h, -12_000)]) {
      h.clock.now += 5_000;
      await h.beat(HOST_A, [doing(tmux("$3", "w3"), "idle", since, typed === undefined ? {} : { humanInputAt: typed })]);
    }
    await h.drain();
    expect([h.typed, (await h.wakes()).map((row) => row.code)]).toEqual([[], ["WAKE_TYPED"]]);
  });

  it.each(CLOCKS)("[TC-PDCOORD-212] a host whose clock is %s: idle means half a minute of its own", async (_name, behind) => {
    const h = await harness(behind);
    await send(h);
    await idleBeats(h, 10_000);
    expect(h.typed).toEqual([]);
    await idleBeats(h, 30_000);
    expect(h.typed).toHaveLength(1);
  });

  it.each(CLOCKS)("[TC-PDCOORD-212] a host whose clock is %s: three wakes until a person types, and pdmux's own sentence is not one", async (_name, behind) => {
    const h = await harness(behind);
    let own: number | undefined;
    for (let wake = 1; wake <= 4; wake += 1) {
      await send(h, `note ${wake}`);
      // An older agent reports the sentence pdmux typed as a person's.
      await idleBeats(h, MINUTE, own === undefined ? {} : { humanInputAt: own });
      own = hostSec(h);
      expect([wake, h.typed.length]).toEqual([wake, Math.min(wake, 3)]);
      if (wake < 4) await later(h);
    }
    const typed = hostSec(h);
    h.clock.now += 3 * MINUTE;
    await idleBeats(h, MINUTE, { humanInputAt: typed });
    expect(h.typed).toHaveLength(4);
  });

  it.each(CLOCKS)("[TC-PDCOORD-212] a host whose clock is %s: a person is told of a note a minute after the session came to rest", async (_name, behind) => {
    const h = await harness(behind);
    await h.dispatch.setWakeOnNotes(ORG, HOST_A, T3, false, person);
    await send(h);
    h.clock.now += 2 * MINUTE;
    const since = h.clock.now - behind;
    const rest = () => h.beat(HOST_A, [doing(tmux("$3", "w3"), "idle", since)]);
    h.clock.now += 50_000;
    await rest();
    const told = () => h.notified.filter((notice) => notice.event === "note.waiting").length;
    expect(told()).toBe(0);
    h.clock.now += 15_000;
    await rest();
    expect(told()).toBe(1);
  });
});

describe("[TC-PDCOORD-213] the default wakes nobody for what waited before it began to hold", () => {
  const setting = (off: Partial<FleetSettings>, on: Partial<FleetSettings>) => [(h: CallsHarness) => h.settings.update(ORG, off), (h: CallsHarness) => h.settings.update(ORG, on)] as const;
  const WAYS: [string, readonly [(h: CallsHarness) => Promise<unknown>, (h: CallsHarness) => Promise<unknown>]][] = [
    ["the wake's default was switched on", setting({ wakeOnNotesDefault: false }, { wakeOnNotesDefault: true })],
    ["the default for automated input was switched on", setting({ automatedInputDefault: false }, { automatedInputDefault: true })],
    ["the pause ended", setting({ automationPaused: true }, { automationPaused: false })],
    ["the server took automated input", [async (h) => { h.state.serverOn = false; }, async (h) => { Object.assign(h.state, { serverOn: true, serverSince: h.clock.now }); }]],
  ];

  /** A note comes while nothing wakes the session, and then `on` happens. */
  async function waited(off: (h: CallsHarness) => Promise<unknown>, on: (h: CallsHarness) => Promise<unknown>, chosen?: (h: CallsHarness) => Promise<unknown>): Promise<CallsHarness> {
    const h = await harness();
    await chosen?.(h);
    await off(h);
    await send(h, "from before");
    h.clock.now += 5 * MINUTE;
    await idleBeats(h);
    expect(h.typed).toEqual([]);
    await on(h);
    await idleBeats(h);
    return h;
  }

  it.each(WAYS)("[TC-PDCOORD-213] %s: an idle session goes on resting, and the next note wakes it", async (_name, [off, on]) => {
    const h = await waited(off, on);
    expect([h.typed, await h.wakes()]).toEqual([[], []]);
    await send(h, "from after");
    await idleBeats(h);
    // The sentence counts what waits: both.
    expect(h.typed.map(({ text }) => /2/.test(text))).toEqual([true]);
  });

  const choose = async (h: CallsHarness): Promise<void> => {
    await h.dispatch.setEnabled(ORG, HOST_A, T3, true, person);
    await h.dispatch.setWakeOnNotes(ORG, HOST_A, T3, true, person);
  };

  it.each(WAYS.slice(2))("[TC-PDCOORD-213] %s: a session a person switched on is woken for what waited, as before", async (_name, [off, on]) => {
    expect((await waited(off, on, choose)).typed).toHaveLength(1);
  });

  it.each(WAYS.slice(0, 2))("[TC-PDCOORD-213] before %s, a session a person switched on is woken all the same", async (_name, [off]) => {
    const h = await harness();
    await choose(h);
    await off(h);
    await send(h);
    await idleBeats(h);
    expect(h.typed).toHaveLength(1);
  });

  it("[TC-PDCOORD-213] a save that changes nothing starts nothing over, and one organization's change says nothing of another's", async () => {
    const h = await harness();
    await send(h);
    h.clock.now += MINUTE;
    const same: Partial<FleetSettings> = { wakeOnNotesDefault: true, automatedInputDefault: true, automationPaused: false };
    await h.settings.update(ORG, same);
    await h.settings.update("org-2", { wakeOnNotesDefault: false });
    await h.settings.update("org-2", same);
    expect([[...(await h.settings.changedAt(ORG)).keys()], [...(await h.settings.changedAt("org-2"))]]).toEqual([[], [["wakeOnNotesDefault", h.clock.now]]]);
    await idleBeats(h);
    expect(h.typed).toHaveLength(1);
  });

  it("[TC-PDCOORD-213] a wake that waited to go out does not, when the default was switched off and on meanwhile", async () => {
    const h = await harness();
    await send(h);
    const since = h.clock.now - MINUTE;
    for (let beat = 0; beat < 2; beat += 1) {
      h.clock.now += 5_000;
      await h.beat(HOST_A, [doing(tmux("$3", "w3"), "idle", since)]);
    }
    expect((await h.wakes()).map((row) => row.status)).toEqual(["queued"]);
    for (const on of [false, true]) await h.settings.update(ORG, { wakeOnNotesDefault: on });
    await h.drain();
    expect(h.typed).toEqual([]);
  });
});
