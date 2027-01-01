import { afterEach, describe, expect, it } from "bun:test";

import { tmux } from "../claims/testing/claims-harness";
import { WAKE_LIMITS } from "./note-wake";
import { HOST_A, ORG, callsHarness, closeCalls, doing, writer, type CallsHarness, type CallsProcess } from "./testing/note-calls-harness";
import { ref } from "./testing/notes-harness";

/** Whose turn it is to tell a note again: the CLI's own means, where they ask, and pdmux's typed sentence elsewhere. */

const open: CallsHarness[] = [];
afterEach(() => closeCalls(open));

const A3 = ref(HOST_A, "tmux", "$3");
const SECOND = 1_000;
const MINUTE = 60_000;
/** Of the simulated time, the parts where something can happen, in seconds. */
const LOOKED_AT: readonly (readonly [number, number])[] = [[0, 40], [585, 695], [2_385, 2_500]];

interface Means {
  /** The second at which it asks first. */
  phase?: number;
  /** How much earlier than the server heard of it its own mark says that it told, in ms. */
  lead?: number;
  /** Until when it runs, in seconds; never: 0. */
  until?: number;
  /** Whether its words never reach the AI. */
  mute?: boolean;
  /** When it runs again for a moment, in seconds. */
  back?: readonly [number, number];
  looked?: typeof LOOKED_AT;
  /** When the server is started again, in seconds: it forgets what it heard. */
  restart?: number;
  /** Until when the session shows a half-written prompt, in seconds. */
  draftUntil?: number;
}

/**
 * `$3` with one unread note, a report every 10 seconds, and a waiter as the agent's (`cli/hook_wait.go`,
 * `activity.TellByWake`): it asks every 20 seconds, also before the note came, and tells by its own mark's time, twice at most. Each
 * telling is a turn of 10 seconds that leaves the note unread, and the end of a turn starts another waiter. Answers the minute of each telling (ten seconds early is that minute still), with who told it.
 */
async function tellings({ phase = 0, lead = 0, until = Infinity, mute = false, back = [0, 0], looked = LOOKED_AT, restart, draftUntil = 0 }: Means): Promise<[string, number][]> {
  const h = await callsHarness();
  open.push(h);
  let server: CallsProcess = h;
  const start = h.clock.now;
  await h.beat(HOST_A, [doing(tmux("$3", "w3"), "idle", start - MINUTE)]);
  if (until > 0) await h.wake.mayWake(ORG, A3, 0, true);
  await h.notes.send(ORG, A3, writer("w9"), "look");
  const said: [string, number][] = [];
  const mark: number[] = [];
  let asks = phase;
  let busyUntil = 0;
  let idleSince = start - MINUTE;
  for (const [from, to] of looked) {
    for (let second = from; second < to; second += 1) {
      const now = start + second * SECOND;
      h.clock.now = now;
      if (second === restart) server = h.process();
      if (busyUntil > 0 && now >= busyUntil) [busyUntil, idleSince] = [0, now];
      const told = (who: string): void => {
        said.push([who, Math.floor((second + 10) / 60)]);
        busyUntil = now + 10 * SECOND;
        asks = second + 12;
      };
      while (asks < second) asks += 20;
      if (busyUntil === 0 && (second < until || (second >= back[0] && second < back[1])) && asks === second) {
        const may = await server.wake.mayWake(ORG, A3, 1, true);
        const last = mark.at(-1);
        if (may && (last === undefined || (mark.length === 1 && now - last >= WAKE_LIMITS.againMs[0]))) {
          mark.push(now - (mark.length === 0 ? lead : 0));
          if (!mute) told("own");
        }
      }
      if (second % 10 !== 5) continue;
      const state = busyUntil > 0 ? "busy" : second < draftUntil ? "draft" : "idle";
      const typed = h.typed.length;
      await h.beat(HOST_A, [doing(tmux("$3", "w3"), state, state === "busy" ? busyUntil - 10 * SECOND : idleSince)], server);
      await h.drain(server);
      if (h.typed.length === typed) continue;
      // The hooks report the sentence as a prompt (`activity.ToldByPrompt`).
      if (mark.length > 0) mark.push(now);
      told("typed");
    }
  }
  return said;
}

describe("[TC-PDCOORD-361] a note is told once at each turn, by the CLI's own means where they ask and the last time by pdmux", () => {
  const OWN: [string, number][] = [["own", 0], ["own", 10], ["typed", 40]];

  // pdmux's sentence came first wherever a report was read before the next question.
  it.each([[1, 0], [1, 9 * SECOND], [7, 10 * SECOND]])("[TC-PDCOORD-361] asking first at second %i, told %i ms before the server heard of it", async (phase, lead) => {
    expect(await tellings({ phase, lead })).toEqual(OWN);
  });

  // Measured before the fix: told by the CLI's own means at 593 s, and typed as well at 635 s.
  it("[TC-PDCOORD-361] also after a restart of the server, which then takes the first telling for a later one", async () => {
    expect(await tellings({ phase: 1, lead: 9 * SECOND, restart: 20 })).toEqual(OWN);
  });

  it("[TC-PDCOORD-361] also when it was told with a half-written prompt in the box, which no report shows idle", async () => {
    expect(await tellings({ phase: 3, draftUntil: 615 })).toEqual(OWN);
  });

  it("[TC-PDCOORD-361] a session that never had any, or whose own stopped, is told by pdmux at the same times", async () => {
    expect(await tellings({ until: 0 })).toEqual([["typed", 0], ["typed", 10], ["typed", 40]]);
    expect(await tellings({ until: 660 })).toEqual([["own", 0], ["own", 10], ["typed", 40]]);
  });

  it("[TC-PDCOORD-361] own means that stop right before their turn put pdmux's off by a minute, not away", async () => {
    expect(await tellings({ until: 595 })).toEqual([["own", 0], ["typed", 11], ["typed", 41]]);
  });

  it("[TC-PDCOORD-361] own means whose words never reach the AI keep the note from it only until the last turn", async () => {
    expect(await tellings({ mute: true })).toEqual([["typed", 40]]);
  });

  it("[TC-PDCOORD-361] a waiter that asks for a moment after pdmux typed takes no later turn away", async () => {
    const looked = [...LOOKED_AT.slice(0, 1), [585, 790], ...LOOKED_AT.slice(2)] as typeof LOOKED_AT;
    expect(await tellings({ until: 595, back: [750, 790], looked })).toEqual([["own", 0], ["typed", 11], ["typed", 41]]);
  });
});

describe("[TC-PDCOORD-409] a waiter that has not asked yet, after the server or the agent was away, takes the note first", () => {
  /** A beat every 5 seconds of a CLI idle since long ago with `others` background commands; the second pdmux typed at, null for never. More notes come at `more`. */
  async function typedAt(others: number, asks: readonly number[], more: readonly number[] = [], seconds = 60): Promise<number | null> {
    const h = await callsHarness();
    open.push(h);
    const start = h.clock.now;
    const beat = (on?: CallsProcess) => h.beat(HOST_A, [doing(tmux("$3", "w3"), "idle", start - MINUTE, { background: { agents: 0, others } })], on);
    await beat();
    await h.notes.send(ORG, A3, writer("w9"), "look");
    // The server starts again: whoever asked before is not known to it.
    const server = h.process();
    for (let second = 0; second < seconds; second += 1) {
      h.clock.now = start + second * SECOND;
      if (asks.includes(second)) await server.wake.mayWake(ORG, A3, 1, true);
      if (more.includes(second)) await h.notes.send(ORG, A3, writer("w9"), `more at ${second}`);
      if (second % 5 !== 0) continue;
      await beat(server);
      await h.drain(server);
      if (h.typed.length > 0) return second;
    }
    return null;
  }

  it.each([6, 12, 20, 24])("[TC-PDCOORD-409] one that asks first at second %i hears of it, and nothing is typed", async (second) => {
    expect(await typedAt(1, [second])).toBeNull();
  });

  it("[TC-PDCOORD-409] a command that never asks puts the sentence off by half a minute and not away, and without one it comes at once", async () => {
    expect(await typedAt(1, [])).toBe(30);
    expect(await typedAt(0, [])).toBe(5);
  });

  // With a wait for each note the sentence did not come as long as the notes did.
  it("[TC-PDCOORD-409] notes that keep coming do not put it off any longer, and a waiter that asks late still hears of them first", async () => {
    const more = Array.from({ length: 14 }, (_, index) => 20 * (index + 1) - 1);
    expect(await typedAt(1, [], more, 290)).toBe(30);
    expect(await typedAt(1, [24], more)).toBeNull();
  });

  it("[TC-PDCOORD-409] a session that worked in between may have started another one, which gets its time too", async () => {
    const h = await callsHarness();
    open.push(h);
    const beat = async (since: number): Promise<number> => {
      await h.beat(HOST_A, [doing(tmux("$3", "w3"), "idle", since, { background: { agents: 0, others: 1 } })]);
      await h.drain();
      return h.typed.length;
    };
    const first = h.clock.now - MINUTE;
    await beat(first);
    await h.notes.send(ORG, A3, writer("w9"), "look");
    expect(await beat(first)).toBe(0);
    h.clock.now += 40 * SECOND;
    const second = h.clock.now;
    await beat(second);
    h.clock.now += 35 * SECOND;
    expect(await beat(second)).toBe(0);
    h.clock.now += 25 * SECOND;
    expect(await beat(second)).toBe(1);
  });
});
