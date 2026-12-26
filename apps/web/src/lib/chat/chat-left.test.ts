import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatInbox } from "./chat-inbox.svelte";
import { ChatPanel } from "./chat-panel.svelte";
import { chatKey } from "./model";
import { PanePreviews } from "./pane-previews.svelte";
import { tellArrivals } from "./tell-arrivals";
import type { ChatRef, UnseenRow, Waiting } from "./types";

vi.mock("$app/state", () => ({ page: { url: new URL("http://localhost/terminal") } }));
vi.mock("$app/navigation", () => ({ goto: vi.fn() }));

/**
 * A message that came to the chat a person has open is on screen a moment after the counts know of it (`pace.ts`).
 * Who leaves in between was not told of it by the chat, so it is told like any other.
 */

const ref: ChatRef = { hostId: "h1", backend: "tmux", sessionKey: "$1" };
const KEY = chatKey(ref);
const ASK: Waiting = { id: "q1", kind: "permission", text: "Bash: git push" };
const iso = (): string => new Date(Date.now()).toISOString();
const later = (ms: number) => vi.advanceTimersByTimeAsync(ms);

let page: EventTarget & { visibilityState: string; hidden: boolean };
function show(shown: boolean): void {
  Object.assign(page, { visibilityState: shown ? "visible" : "hidden", hidden: !shown });
  page.dispatchEvent(new Event("visibilitychange"));
}

/** A window on a server that never hears what was seen; `look` is the chat of `$1`, open with its end in view. */
async function opened({ pane = false } = {}) {
  const row: UnseenRow = { ...ref, hostLabel: "build-01", name: "issues", ended: false, endedAt: null, chat: null, notes: 0, answers: 0, waiting: null, last: null };
  const store = new ChatInbox({
    unseen: async () => ({ sessions: row.last ? [structuredClone(row)] : [], asOf: iso() }),
    seen: () => new Promise(() => undefined),
    seenAll: async () => undefined,
  });
  const place = { pane };
  const told: string[] = [];
  const previews = new PanePreviews(() => true);
  previews.offer(KEY);
  vi.spyOn(previews, "put").mockImplementation((_key, came) => void told.push(`card ${came.waiting?.text ?? came.message?.line.text} +${came.message?.count}`));
  store.onArrivals((arrivals) => tellArrivals(arrivals, {
    source: { inbox: store, chat: new ChatPanel() },
    previews,
    place: () => ({ paneShows: () => place.pane, listed: () => false }),
    inFront: () => true,
    notify: (_key, preview) => told.push(`notice ${preview.ask?.text ?? preview.line?.text}`),
  }));
  await store.refresh();
  const listeners = new Set<() => void>();
  const stop = store.listen({
    onNotesChanged: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    onConversationsChanged: () => () => undefined,
    onChatSeen: () => () => undefined,
  });
  await later(20_000);
  return {
    store, told, place, row, stop,
    /** Returns the way to look away, as `chat-session.svelte` does it. */
    look: () => {
      const stop = store.watch(ref);
      return () => {
        stop();
        store.leave(ref);
      };
    },
    /** One more message, which the counts read at once after a quiet time; returns when it came. */
    async arrive(text: string, kind: "note" | "answer" = "note"): Promise<string> {
      row[kind === "note" ? "notes" : "answers"] += 1;
      row.last = { kind, id: text, at: iso(), text };
      const { at } = row.last;
      for (const listener of listeners) listener();
      await later(200);
      return at;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.UTC(2026, 11, 25, 10, 0, 0));
  page = Object.assign(new EventTarget(), { visibilityState: "visible", hidden: false });
  vi.stubGlobal("document", page);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a message that came to the open chat and was not drawn yet", () => {
  it.each([["over the pane that shows its session", true, "card too late +1"], ["as a notice where no pane does", false, "notice too late"]])(
    "[TC-PDCOORD-326] is told once when the person left, %s",
    async (_name, pane, said) => {
      const one = await opened({ pane: !pane });
      const leave = one.look();
      await one.arrive("too late");
      expect(one.told).toEqual([]);
      leave();
      // Where the person is now says how, not where they were.
      one.place.pane = pane;
      await later(2_000);
      expect(one.told).toEqual([said]);
      await later(200_000);
      expect([one.told, one.store.sessions]).toEqual([[said], 1]);
      one.stop();
    },
  );

  it("[TC-PDCOORD-326] is not told once it was on screen, though the server never heard of it", async () => {
    const one = await opened();
    const leave = one.look();
    one.store.see(ref, { notesAt: await one.arrive("on screen") });
    leave();
    await later(200_000);
    expect(one.told).toEqual([]);
    one.stop();
  });

  it("[TC-PDCOORD-326] is not told to who is back at once and sees it", async () => {
    const one = await opened();
    const leave = one.look();
    const at = await one.arrive("on screen after all");
    leave();
    one.look();
    await later(2_000);
    one.store.see(ref, { notesAt: at });
    await later(200_000);
    expect(one.told).toEqual([]);
    one.stop();
  });

  it("[TC-PDCOORD-326] says how many were not on screen, without those that were", async () => {
    const one = await opened({ pane: true });
    const leave = one.look();
    one.store.see(ref, { notesAt: await one.arrive("first") });
    await later(10_000);
    await one.arrive("second");
    await later(10_000);
    await one.arrive("third");
    leave();
    await later(2_000);
    expect(one.told).toEqual(["card third +2"]);
    one.stop();
  });

  it("[TC-PDCOORD-326] an answer is told where only the note after it was on screen", async () => {
    const one = await opened();
    const leave = one.look();
    await one.arrive("the answer", "answer");
    const answer = one.row.last;
    await later(10_000);
    one.store.see(ref, { notesAt: await one.arrive("the note") });
    leave();
    await later(2_000);
    // The server heard that the note was seen: the answer is the newest one that was not.
    Object.assign(one.row, { notes: 0, last: answer });
    await one.store.refresh();
    await one.store.refresh();
    expect(one.told).toEqual(["notice the answer"]);
    one.stop();
  });

  it("[TC-PDCOORD-326] brings the question that came with it", async () => {
    const one = await opened({ pane: true });
    const leave = one.look();
    one.row.waiting = ASK;
    await one.arrive("may I?", "answer");
    leave();
    await later(200_000);
    expect(one.told).toEqual(["card Bash: git push +1"]);
    one.stop();
  });

  it("[TC-PDCOORD-326] leaves out the question once its message was on screen", async () => {
    const one = await opened({ pane: true });
    const leave = one.look();
    one.row.waiting = ASK;
    one.store.see(ref, { answersAt: await one.arrive("may I?", "answer") });
    leave();
    await later(200_000);
    expect(one.told).toEqual([]);
    one.stop();
  });

  it("[TC-PDCOORD-326] [TC-PDCOORD-276] waits while the window is hidden, and is one with what came meanwhile", async () => {
    const one = await opened({ pane: true });
    const leave = one.look();
    await one.arrive("just before");
    leave();
    show(false);
    await later(300_000);
    await one.arrive("meanwhile");
    await later(300_000);
    expect(one.told).toEqual([]);
    show(true);
    await later(70_000);
    expect(one.told).toEqual(["card meanwhile +2"]);
    one.stop();
  });

  it("[TC-PDCOORD-326] [TC-PDCOORD-279] is only counted when the chat had not shown it for over a minute", async () => {
    const one = await opened();
    const leave = one.look();
    await one.arrive("never drawn");
    await later(130_000);
    leave();
    await later(200_000);
    expect([one.told, one.store.sessions]).toEqual([[], 1]);
    one.stop();
  });
});

describe("a chat that was scrolled up", () => {
  it("[TC-PDCOORD-326] what comes is told then and there, and nothing again when the chat is left", async () => {
    const one = await opened();
    // Out of view its end shows nothing that comes: nobody looks then (`chat-session.svelte`).
    const up = one.look();
    one.store.see(ref, { notesAt: await one.arrive("on screen") });
    await later(10_000);
    await one.arrive("not drawn yet");
    up();
    await later(10_000);
    await one.arrive("below");
    expect(one.told).toEqual(["notice not drawn yet", "notice below"]);
    // Down again for a moment, and gone.
    one.look()();
    await later(200_000);
    expect(one.told).toHaveLength(2);
    one.stop();
  });
});
