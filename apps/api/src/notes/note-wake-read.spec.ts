import { afterEach, describe, expect, it } from "bun:test";

import { tmux } from "../claims/testing/claims-harness";
import { WAKE_LIMITS } from "./note-wake";
import { HOST_A, HOST_B, ORG, callsHarness, closeCalls, doing, writer, type CallsHarness } from "./testing/note-calls-harness";
import { ref } from "./testing/notes-harness";

/** How soon a session with no means of its own is woken for the next note, once it read the one before. */

const open: CallsHarness[] = [];
afterEach(() => closeCalls(open));

const A3 = ref(HOST_A, "tmux", "$3");
const B9 = ref(HOST_B, "tmux", "$9");
const SECOND = 1_000;
const MINUTE = 60_000;

/** `$3`, woken for a first note a moment ago. */
async function woken(): Promise<{ h: CallsHarness; at: number }> {
  const h = await callsHarness();
  open.push(h);
  await beats(h);
  await h.notes.send(ORG, A3, writer("w9"), "first");
  await beats(h);
  expect(h.typed).toHaveLength(1);
  return { h, at: h.clock.now };
}

/** Two reports that show `$3` idle for a minute, the second one now. */
async function beats(h: CallsHarness): Promise<void> {
  const since = h.clock.now - MINUTE;
  for (let beat = 0; beat < 2; beat += 1) {
    if (beat > 0) h.clock.now += 5 * SECOND;
    await h.beat(HOST_A, [doing(tmux("$3", "w3"), "idle", since)]);
  }
  await h.drain();
}

/** How many sentences were typed by `ms` after `from`. */
async function typedBy(h: CallsHarness, from: number, ms: number): Promise<number> {
  h.clock.now = from + ms - 5 * SECOND;
  await beats(h);
  return h.typed.length;
}

const next = (h: CallsHarness) => h.notes.send(ORG, A3, writer("w9"), "second");

describe("[TC-PDCOORD-362] a session that read what it was woken for is woken for the next note a minute later", () => {
  it("[TC-PDCOORD-362] and no sooner", async () => {
    const { h, at } = await woken();
    h.clock.now += 10 * SECOND;
    await h.notes.ackAll(ORG, A3);
    await next(h);
    expect(await typedBy(h, at, WAKE_LIMITS.readApartMs - SECOND)).toBe(1);
    expect(await typedBy(h, at, WAKE_LIMITS.readApartMs + SECOND)).toBe(2);
  });

  it("[TC-PDCOORD-362] ten minutes later as before while the first one is unread, also when only the second was read and a third came", async () => {
    const { h, at } = await woken();
    h.clock.now += 10 * SECOND;
    const second = await next(h);
    expect(await typedBy(h, at, 2 * MINUTE)).toBe(1);
    await h.notes.ack(ORG, A3, [second.id], "session");
    h.clock.now += SECOND;
    await h.notes.send(ORG, A3, writer("w9"), "third");
    expect(await typedBy(h, at, WAKE_LIMITS.apartMs - MINUTE)).toBe(1);
    expect(await typedBy(h, at, WAKE_LIMITS.apartMs + SECOND)).toBe(2);
  });

  it("[TC-PDCOORD-362] nor sooner for an older note that was left unread while the newest was read", async () => {
    const h = await callsHarness();
    open.push(h);
    await beats(h);
    await h.notes.send(ORG, A3, writer("w9"), "older");
    h.clock.now += SECOND;
    const newest = await h.notes.send(ORG, A3, writer("w9"), "newest");
    await beats(h);
    const at = h.clock.now;
    h.clock.now += SECOND;
    await h.notes.ack(ORG, A3, [newest.id], "session");
    expect(await typedBy(h, at, WAKE_LIMITS.apartMs - MINUTE)).toBe(1);
    expect(await typedBy(h, at, WAKE_LIMITS.apartMs + SECOND)).toBe(2);
  });

  it("[TC-PDCOORD-362] two sessions that answer each other at once are woken three times each, a minute apart, and then every thirty minutes", async () => {
    const h = await callsHarness();
    open.push(h);
    const sides = [{ mine: A3, other: B9, name: "w3" }, { mine: B9, other: A3, name: "w9" }];
    const at: Record<string, number[]> = { w3: [], w9: [] };
    const start = h.clock.now;
    const report = () => Promise.all(sides.map(({ mine, name }) => h.beat(mine.hostId, [doing(tmux(mine.sessionKey, name), "idle", start - MINUTE)])));
    await report();
    await h.notes.send(ORG, A3, writer("w9"), "go");
    while (h.clock.now < start + 100 * MINUTE) {
      h.clock.now += 10 * SECOND;
      const before = h.typed.length;
      await report();
      await h.drain();
      for (const { to } of h.typed.slice(before)) {
        const side = sides.find(({ mine }) => to.includes(mine.hostId))!;
        at[side.name]!.push(h.clock.now);
        h.clock.now += SECOND;
        await h.notes.ackAll(ORG, side.mine);
        await h.notes.send(ORG, side.other, writer(side.name, side.mine.hostId, side.mine.sessionKey), "and you?");
      }
    }
    for (const times of Object.values(at)) {
      const apart = times.slice(1).map((time, index) => (time - times[index]!) / MINUTE);
      expect(apart.map(Math.floor)).toEqual([1, 1, 30, 30, 30]);
    }
  });
});
