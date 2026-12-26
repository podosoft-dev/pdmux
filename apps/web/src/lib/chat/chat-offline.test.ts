import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeSession } from "./testing";

/** The server is away: the chat keeps what it has, and says that it cannot read once that lasts. */

const later = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.UTC(2026, 11, 25, 10, 0, 0));
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible", hidden: false }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function opened() {
  const one = fakeSession();
  one.say("a0");
  one.leave("n0");
  await one.thread.refresh();
  const stop = one.thread.listen(one.feed);
  await later(20_000);
  const shown = one.keys();
  expect(shown).toHaveLength(2);
  return { ...one, stop, shown, everything: () => ["notes", "session", "c1"].forEach((what) => one.down.add(what)) };
}

describe("a chat that cannot be read any more", () => {
  it("[TC-PDCOORD-316] keeps its messages, says so after a few seconds, and stops saying it by itself", async () => {
    const one = await opened();
    one.everything();
    one.fire("notes", "conversations");
    await later(3_000);
    expect([one.thread.away, one.thread.failing]).toEqual([false, true]);
    await later(5_000);
    expect([one.thread.away, one.thread.status, one.thread.missing, one.keys()]).toEqual([true, "ready", null, one.shown]);
    await later(60_000);
    expect([one.thread.away, one.keys()]).toEqual([true, one.shown]);
    // Nothing is heard: the chat finds by itself that it can read again, before the slow check would.
    one.down.clear();
    await later(10_000);
    expect([one.thread.away, one.thread.failing]).toEqual([false, false]);
    one.stop();
  });

  it("[TC-PDCOORD-316] one read that failed is no news, and is made up for soon", async () => {
    const one = await opened();
    one.everything();
    one.say("a1");
    await later(100);
    one.down.clear();
    const said: boolean[] = [];
    for (let second = 0; second < 40; second += 1) {
      await later(1_000);
      said.push(one.thread.away);
      if (second === 5) expect(one.keys()).toContain("m/c1/a1");
    }
    expect(said).not.toContain(true);
    one.stop();
  });

  it("[TC-PDCOORD-316] one side that cannot be read any more takes nothing away either", async () => {
    for (const side of [["notes"], ["session"], ["c1"]]) {
      const one = await opened();
      for (const what of side) one.down.add(what);
      one.fire("notes", "conversations");
      await later(15_000);
      expect([side, one.thread.away, one.thread.missing, one.keys()]).toEqual([side, true, null, one.shown]);
      one.stop();
    }
  });

  it("[TC-PDCOORD-316] a session without a message stays empty, and does not turn into a failure", async () => {
    const one = fakeSession();
    one.chats.length = 0;
    await one.thread.refresh();
    const stop = one.thread.listen(one.feed);
    for (const what of ["notes", "session"]) one.down.add(what);
    await later(60_000);
    expect([one.thread.status, one.thread.away]).toEqual(["ready", true]);
    stop();
  });

  it("[TC-PDCOORD-316] reads everything at once when the stream is back, also what was read a moment ago", async () => {
    const one = await opened();
    // The slow reads have just been made: by themselves they would wait up to 15 seconds.
    for (let second = 0; second < 8; second += 1) {
      one.say(`w${second}`);
      await later(1_000);
    }
    await later(4_000);
    // Nothing of this is heard.
    one.chats.unshift({ summary: { ...one.chats[0]!.summary, id: "c2", createdAt: new Date().toISOString() }, messages: [{ id: "b0", role: "assistant", text: "b0", createdAt: new Date().toISOString() }] });
    one.chats[1]!.summary.connected = false;
    one.fire("notes", "conversations", "seen");
    await later(100);
    expect(one.keys()).toContain("m/c2/b0");
    one.stop();
  });

  it("[TC-PDCOORD-316] asks no more often while nothing answers, and not at all once it is closed", async () => {
    const one = await opened();
    one.everything();
    one.asked.length = 0;
    for (let second = 0; second < 60; second += 1) {
      one.fire("conversations");
      await later(1_000);
    }
    expect(one.asked.length).toBeLessThanOrEqual(60);
    one.stop();
    one.asked.length = 0;
    await later(60_000);
    expect(one.asked).toEqual([]);
  });
});
