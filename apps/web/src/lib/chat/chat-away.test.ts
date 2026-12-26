import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatInbox } from "./chat-inbox.svelte";
import type { UnseenAnswer, UnseenRow } from "./types";

/** A window nobody sees reads nothing, and is told of nothing: what came meanwhile is told when it is seen again. */

const START = Date.UTC(2026, 11, 25, 10, 0, 0);
const iso = (): string => new Date(Date.now()).toISOString();
const later = (ms: number) => vi.advanceTimersByTimeAsync(ms);

let page: EventTarget & { visibilityState: string; hidden: boolean };
function show(shown: boolean): void {
  Object.assign(page, { visibilityState: shown ? "visible" : "hidden", hidden: !shown });
  page.dispatchEvent(new Event("visibilitychange"));
}

/** An inbox on its feed; `took` is how long an answer of the server is on its way. */
async function inbox() {
  const server = { rows: new Map<string, UnseenRow>(), down: false, took: 0 };
  const listeners = new Set<() => void>();
  const on = (listener: () => void) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  };
  const none = () => () => undefined;
  const store = new ChatInbox({
    unseen: async () => {
      if (server.down) throw new Error("no connection");
      const answer: UnseenAnswer = { sessions: [...server.rows.values()], asOf: iso() };
      if (server.took) await new Promise((resolve) => setTimeout(resolve, server.took));
      return answer;
    },
    seen: async () => undefined,
    seenAll: async () => undefined,
  });
  const told: string[] = [];
  store.onArrivals((arrivals) => told.push(...arrivals.map((came) => `${came.row.sessionKey} ${came.message?.line.text} +${came.message?.count}`)));
  await store.refresh();
  const stop = store.listen({ onNotesChanged: on, onConversationsChanged: none, onChatSeen: none });
  const arrive = (sessionKey: string, text: string): void => {
    const notes = (server.rows.get(sessionKey)?.notes ?? 0) + 1;
    server.rows.set(sessionKey, {
      hostId: "h1", backend: "tmux", sessionKey, hostLabel: "build-01", name: "issues", ended: false, endedAt: null, chat: null,
      notes, answers: 0, waiting: null, last: { kind: "note", id: text, at: iso(), text },
    });
    for (const listener of listeners) listener();
  };
  return { server, store, told, arrive, stop };
}

describe("what came while the window was hidden", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    page = Object.assign(new EventTarget(), { visibilityState: "visible", hidden: false });
    vi.stubGlobal("document", page);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("[TC-PDCOORD-276] is told once a session when the person is back, however long that took", async () => {
    const { told, arrive, stop } = await inbox();
    await later(10_000);
    show(false);
    await later(5_000);
    arrive("$1", "first");
    arrive("$2", "other");
    await later(60_000);
    arrive("$1", "second");
    await later(3_600_000);
    expect(told).toEqual([]);
    show(true);
    await later(120_000);
    expect(told).toEqual(["$1 second +2", "$2 other +1"]);
    stop();
  });

  it("[TC-PDCOORD-276] is told in a window opened in the background, with what came just before it was left", async () => {
    show(false);
    const { told, arrive, stop } = await inbox();
    arrive("$1", "in the background");
    await later(300_000);
    show(true);
    await later(10_000);
    arrive("$2", "read at once");
    await later(1_000);
    // This one waits for the next read, and the window is hidden before that.
    arrive("$3", "not read any more");
    show(false);
    await later(300_000);
    show(true);
    await later(10_000);
    expect(told).toEqual(["$1 in the background +1", "$2 read at once +1", "$3 not read any more +1"]);
    stop();
  });

  it("[TC-PDCOORD-276] is not lost to an answer from before the window was hidden", async () => {
    const { told, arrive, server, store, stop } = await inbox();
    await later(10_000);
    // On its way when the window is hidden, and there only after it is seen again.
    server.took = 300_000;
    void store.refresh();
    await later(1_000);
    server.took = 0;
    show(false);
    await later(5_000);
    arrive("$1", "meanwhile");
    await later(200_000);
    show(true);
    await later(120_000);
    expect(told).toEqual(["$1 meanwhile +1"]);
    stop();
  });

  it("[TC-PDCOORD-279] what a lost connection held back for over a minute before that is counted only", async () => {
    const { told, arrive, server, store, stop } = await inbox();
    await later(10_000);
    server.down = true;
    arrive("$1", "while the connection was lost");
    await later(300_000);
    show(false);
    await later(20_000);
    server.down = false;
    show(true);
    await later(70_000);
    expect(store.sessions).toBe(1);
    expect(told).toEqual([]);
    stop();
  });
});
