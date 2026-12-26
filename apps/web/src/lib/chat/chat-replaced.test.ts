import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeSession } from "./testing";

/** An AI that starts over (`/clear`) leaves one chat behind and has another: two chats and the notes in one thread. */

const START = Date.UTC(2026, 11, 25, 10, 0, 0);
const later = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible", hidden: false }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the last answer of a chat that was replaced", () => {
  // The messages are read every 3 seconds and the list every 15: where the change falls between the two is the point.
  it.each([0, 40])("[TC-PDCOORD-312] [TC-PDCOORD-256] is shown whenever the change came, with answers on their way for %d ms", async (took) => {
    const lost: string[] = [];
    const passed = new Set<string>();
    for (let phase = 0; phase < 15_000; phase += 1_000) {
      for (const gap of [500, 1_000, 1_500, 2_000, 3_500]) {
        vi.setSystemTime(START);
        const one = fakeSession(took);
        const step = async (ms: number): Promise<void> => {
          for (let at = 0; at < ms; at += 250) {
            await later(250);
            for (const key of one.passed()) passed.add(`${phase}/${gap} ${key}`);
          }
        };
        one.say("a0");
        void one.thread.refresh();
        const stop = one.thread.listen(one.feed);
        await step(17_000);
        for (let at = 0; at < 6_000 + phase; at += 1_000) {
          one.say(`w${at}`);
          if (at % 4_000 === 0) one.leave(`n${at}`);
          await step(1_000);
        }
        one.say("last");
        await step(gap);
        one.connect();
        one.say("b0");
        one.leave("after");
        await step(20_000);
        const keys = one.keys();
        if (!["m/c1/last", "m/c2/b0", "n/after"].every((key) => keys.includes(key))) lost.push(`${phase}/${gap}`);
        stop();
      }
    }
    expect(lost).toEqual([]);
    // [TC-PDCOORD-314] at no moment was something counted as seen that was not on screen.
    expect([...passed]).toEqual([]);
    // Hours of a fake clock: with the other files beside it on a busy machine they take longer than a test's five seconds.
  }, 30_000);

  it("[TC-PDCOORD-256] is shown after the reads that would have had it failed", async () => {
    const one = fakeSession();
    one.say("a0");
    await one.thread.refresh();
    const stop = one.thread.listen(one.feed);
    await later(20_000);
    one.down.add("c1");
    one.say("last");
    await later(500);
    one.connect();
    one.say("b0");
    // Long enough for the list to say that the chat is over.
    await later(8_000);
    one.down.clear();
    await later(20_000);
    expect(one.keys()).toEqual(["m/c1/a0", "m/c1/last", "m/c2/b0"]);
    stop();
  });

  it("[TC-PDCOORD-256] a chat that came and went between two reads is shown too", async () => {
    const one = fakeSession();
    one.say("a0");
    await one.thread.refresh();
    const stop = one.thread.listen(one.feed);
    await later(1_000);
    one.connect();
    one.say("b0");
    one.connect();
    one.say("c0");
    await later(20_000);
    expect(one.keys()).toEqual(["m/c1/a0", "m/c2/b0", "m/c3/c0"]);
    expect(one.thread.more).toBe(false);
    stop();
  });

  it("[TC-PDCOORD-316] what is on screen stays while the new chat cannot be read", async () => {
    const one = fakeSession();
    one.say("a0");
    one.leave("n0");
    await one.thread.refresh();
    const stop = one.thread.listen(one.feed);
    await later(20_000);
    one.down.add("c2");
    one.connect();
    one.say("b0");
    await later(60_000);
    expect([one.thread.status, one.thread.missing, one.keys()]).toEqual(["ready", null, ["n/n0", "m/c1/a0"]]);
    one.down.clear();
    await later(10_000);
    expect(one.keys()).toEqual(["n/n0", "m/c1/a0", "m/c2/b0"]);
    stop();
  });

  it("[TC-PDCOORD-312] a chat that ended is read once more, not with every change", async () => {
    const one = fakeSession();
    one.say("a0");
    await one.thread.refresh();
    const stop = one.thread.listen(one.feed);
    await later(20_000);
    one.connect();
    one.asked.length = 0;
    for (let second = 0; second < 30; second += 1) {
      one.say(`b${second}`);
      await later(1_000);
    }
    expect(one.asked.filter((what) => what === "c1").length).toBeLessThanOrEqual(2);
    stop();
  });
});

describe("how far a session was seen", () => {
  it("[TC-PDCOORD-314] a newer note on screen says nothing about an answer that is not there yet", async () => {
    const one = fakeSession();
    const first = one.say("a0");
    await one.thread.refresh();
    const stop = one.thread.listen(one.feed);
    await later(20_000);
    const second = one.say("a1");
    await later(200);
    const unread = one.say("a2");
    await later(100);
    const noted = one.leave("n1");
    await later(1);
    expect(one.keys()).toEqual(["m/c1/a0", "m/c1/a1", "n/n1"]);
    expect(one.thread.drawn).toEqual({ notesAt: noted, answersAt: second });
    expect([first < second, second < unread, unread < noted]).toEqual([true, true, true]);
    await later(3_000);
    expect(one.thread.drawn).toEqual({ notesAt: noted, answersAt: unread });
    stop();
  });

  it("[TC-PDCOORD-314] an answer of the new chat does not pass what the old one may still have", async () => {
    const one = fakeSession();
    one.say("a0");
    await one.thread.refresh();
    const known = one.thread.drawn.answersAt;
    await later(1_000);
    const last = one.say("last");
    await later(1_000);
    one.connect();
    const next = one.say("b0");
    one.down.add("c1");
    await one.thread.refresh();
    expect([one.keys(), one.thread.drawn]).toEqual([["m/c1/a0", "m/c2/b0"], { answersAt: known }]);
    one.down.clear();
    await one.thread.refresh();
    expect([one.keys(), one.thread.drawn]).toEqual([["m/c1/a0", "m/c1/last", "m/c2/b0"], { answersAt: next }]);
    expect(last < next).toBe(true);
  });
});
