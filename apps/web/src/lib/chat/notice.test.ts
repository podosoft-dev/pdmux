import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatKey, figure, targetOf } from "./model";
import { ChatInbox, type Arrival, type ChatInboxApi } from "./chat-inbox.svelte";
import { chatMark, mergePreview, routeArrival } from "./notice-model";
import { PanePreviews, PREVIEW_MS } from "./pane-previews.svelte";
import { noteToldHere, ToldLedger, TOLD_FOR_MS } from "./told";
import type { ChatLine, UnseenAnswer, UnseenRow, Waiting } from "./types";

const HOST = "11111111-1111-4111-8111-111111111111";
const line = (at: string, kind: ChatLine["kind"] = "note", text = "a note"): ChatLine => ({ id: `l${at}`, kind, at, text });
const ask = (id: string): Waiting => ({ id, kind: "permission", text: "Bash: git push" });
const row = (more: Partial<UnseenRow> = {}): UnseenRow => ({
  hostId: HOST, backend: "tmux", sessionKey: "$1", hostLabel: "build-01", name: "issues", ended: false, endedAt: null, chat: null,
  notes: 1, answers: 0, waiting: null, last: line("2026-09-24T03:00:00.000Z"), ...more,
});
const KEY = chatKey(row());
const arrival = (more: Partial<Arrival> = {}): Arrival => ({ key: KEY, row: row(), message: { line: line("2026-09-24T03:00:00.000Z"), count: 1 }, waiting: null, ...more });

/** The feed answers in turn; the last answer stays. */
function inboxOf(...answers: UnseenAnswer[]): ChatInbox {
  const api: ChatInboxApi = {
    unseen: () => Promise.resolve(answers.length > 1 ? answers.shift()! : answers[0]!),
    seen: () => Promise.resolve(),
    seenAll: () => Promise.resolve(),
  };
  return new ChatInbox(api);
}

describe("[TC-PDCOORD-270] the number at a session", () => {
  it("[TC-PDCOORD-270] counts what I have not seen, none at zero, 99+ past 99", () => {
    expect(chatMark(undefined)).toEqual({ count: 0, waiting: false });
    expect(chatMark(row({ notes: 3, answers: 9 }))).toEqual({ count: 12, waiting: false });
    expect([figure(99), figure(100), figure(120)]).toEqual(["99", "99+", "99+"]);
  });
  it("[TC-PDCOORD-271] an AI that waits counts at least 1 and is the only thing marked for attention", () => {
    expect(chatMark(row({ notes: 0, waiting: ask("q1") }))).toEqual({ count: 1, waiting: true });
    expect(chatMark(row({ notes: 2, waiting: ask("q1") }))).toEqual({ count: 2, waiting: true });
    expect(chatMark(row({ notes: 2 })).waiting).toBe(false);
  });
});

describe("[TC-PDCOORD-276] one place tells an arrival", () => {
  const place = { watching: null, paneShows: () => false, listed: () => false };
  it("[TC-PDCOORD-275] says nothing for the session whose thread end is on screen", () => {
    expect(routeArrival(KEY, { ...place, watching: KEY, paneShows: () => true })).toBe("nothing");
  });
  it("[TC-PDCOORD-276] previews on the pane on screen, else notices, and not beside the list", () => {
    expect(routeArrival(KEY, { ...place, paneShows: (key) => key === KEY })).toBe("pane");
    expect(routeArrival(KEY, place)).toBe("notice");
    expect(routeArrival(KEY, { ...place, listed: (key) => key === KEY })).toBe("nothing");
    // The list is there, and this session's row is not on screen in it.
    expect(routeArrival(KEY, { ...place, listed: (key) => key !== KEY })).toBe("notice");
  });
  it("[TC-PDCOORD-276] names an ended session as ended", () => {
    expect(targetOf(row({ ended: true, endedAt: "2026-09-24T01:00:00.000Z" }))).toMatchObject({ endedAt: "2026-09-24T01:00:00.000Z", name: "issues", host: "build-01" });
    expect(targetOf(row())).not.toHaveProperty("endedAt");
  });
});

describe("[TC-PDCOORD-277] previews that follow each other are one", () => {
  it("[TC-PDCOORD-277] takes the newest text and says how many came", () => {
    const first = mergePreview(undefined, arrival({ message: { line: line("a", "note", "one"), count: 2 } }));
    const second = mergePreview(first, arrival({ message: { line: line("b", "answer", "two"), count: 1 } }));
    expect([second.line?.text, second.count]).toEqual(["two", 3]);
  });
  it("[TC-PDCOORD-274] keeps an ask while messages follow it", () => {
    const asked = mergePreview(undefined, arrival({ message: null, waiting: ask("q1") }));
    expect(asked).toMatchObject({ count: 1, line: null });
    expect(mergePreview(asked, arrival()).ask?.id).toBe("q1");
  });
});

describe("[TC-PDCOORD-274] how long a preview stays", () => {
  let visible = true;
  let previews: PanePreviews;
  beforeEach(() => {
    vi.useFakeTimers();
    visible = true;
    previews = new PanePreviews(() => visible);
  });
  afterEach(() => vi.useRealTimers());

  it("[TC-PDCOORD-274] goes after six seconds, and not while the pointer or the focus is in it", () => {
    previews.put(KEY, arrival());
    vi.advanceTimersByTime(PREVIEW_MS - 1);
    expect(previews.of(KEY)).toBeDefined();
    previews.hold(KEY, "pointer");
    previews.hold(KEY, "focus");
    vi.advanceTimersByTime(PREVIEW_MS * 3);
    previews.release(KEY, "pointer");
    vi.advanceTimersByTime(PREVIEW_MS * 3);
    expect(previews.of(KEY)).toBeDefined();
    previews.release(KEY, "focus");
    vi.advanceTimersByTime(PREVIEW_MS);
    expect(previews.of(KEY)).toBeUndefined();
  });

  it("[TC-PDCOORD-274] starts counting when the page is visible", () => {
    visible = false;
    previews.put(KEY, arrival());
    vi.advanceTimersByTime(PREVIEW_MS * 5);
    expect(previews.of(KEY)).toBeDefined();
  });

  it("[TC-PDCOORD-277] starts its time over at a second message", () => {
    previews.put(KEY, arrival());
    vi.advanceTimersByTime(PREVIEW_MS - 100);
    previews.put(KEY, arrival());
    vi.advanceTimersByTime(PREVIEW_MS - 100);
    expect(previews.of(KEY)?.count).toBe(2);
    vi.advanceTimersByTime(100);
    expect(previews.of(KEY)).toBeUndefined();
  });

  it("[TC-PDCOORD-274] keeps an ask until it is answered", () => {
    previews.put(KEY, arrival({ message: null, waiting: ask("q1") }));
    vi.advanceTimersByTime(PREVIEW_MS * 10);
    const inbox = (waiting: Waiting | null): Pick<ChatInbox, "rows" | "known"> => ({ known: true, rows: new Map([[KEY, row({ waiting })]]) });
    previews.settle(inbox(ask("q1")));
    expect(previews.of(KEY)).toBeDefined();
    previews.settle(inbox(null));
    expect(previews.of(KEY)).toBeUndefined();
  });
});

describe("[TC-PDCOORD-276] a note or an ask is told once in a window", () => {
  const ref = { hostId: HOST, backend: "tmux" as const, sessionKey: "$1" };
  const T1 = "2026-09-24T03:00:00.000Z";
  const T2 = "2026-09-24T03:05:00.000Z";
  const read = async (answer: UnseenAnswer): Promise<ChatInbox> => {
    const inbox = inboxOf(answer);
    await inbox.refresh();
    return inbox;
  };
  it("[TC-PDCOORD-276] counts a note as shown by its preview until a newer one is unseen", async () => {
    const ledger = new ToldLedger(() => 0);
    const inbox = await read({ asOf: T2, sessions: [row({ last: line(T1) })] });
    expect(noteToldHere(inbox, ledger, ref)).toBe(false);
    ledger.shown(ref, line(T1));
    expect(noteToldHere(inbox, ledger, ref)).toBe(true);
    const newer = await read({ asOf: T2, sessions: [row({ last: line(T2) })] });
    expect(noteToldHere(newer, ledger, ref)).toBe(false);
  });
  it("[TC-PDCOORD-276] counts a note seen in the thread as shown", async () => {
    const inbox = await read({ asOf: T2, sessions: [row({ last: line(T1) })] });
    inbox.see(ref, T1);
    expect(noteToldHere(inbox, new ToldLedger(), ref)).toBe(true);
  });
  it("[TC-PDCOORD-276] holds 'told' for a minute, apart for the app and the notification", () => {
    let now = 1000;
    const ledger = new ToldLedger(() => now);
    ledger.toldInApp(ref, "answer");
    expect([ledger.inApp(ref, "answer"), ledger.byNotification(ref)]).toEqual([true, false]);
    now += TOLD_FOR_MS;
    expect(ledger.inApp(ref, "answer")).toBe(false);
  });
});

describe("[TC-PDCOORD-279] what was there already is not announced", () => {
  const AT = "2026-09-24T03:00:00.000Z";
  it("[TC-PDCOORD-279] [TC-PDCOORD-230] says nothing on the first read, nor on a later read of the same", async () => {
    const inbox = inboxOf({ asOf: AT, sessions: [row({ waiting: ask("q1") })] });
    const heard: Arrival[] = [];
    inbox.onArrivals((all) => heard.push(...all));
    await inbox.refresh();
    await inbox.refresh();
    expect(heard).toEqual([]);
  });

  it("[TC-PDCOORD-279] a stream that comes back does not announce what was said, and announces a new ask", async () => {
    const inbox = inboxOf(
      { asOf: AT, sessions: [row()] },
      { asOf: "2026-09-24T09:00:00.000Z", sessions: [row()] },
      { asOf: "2026-09-24T09:00:01.000Z", sessions: [row({ waiting: ask("q2") })] },
    );
    const heard: Arrival[] = [];
    inbox.onArrivals((all) => heard.push(...all));
    await inbox.refresh();
    await inbox.refresh();
    expect(heard).toEqual([]);
    await inbox.refresh();
    expect(heard).toMatchObject([{ message: null, waiting: { id: "q2" } }]);
  });
});
