import { describe, expect, it, vi } from "vitest";
import { ChatList } from "./chat-list.svelte";
import { fromMatch, marks, mergeNext, mergeRefreshed, previewOf, sessionOf, sessionQuery } from "./chat-list-model";
import type { SessionRow, SessionsPage } from "./types";

const row = (key: string, at: string, part: Partial<SessionRow> = {}): SessionRow => ({
  hostId: "h", backend: "tmux", sessionKey: key, hostLabel: "build", name: key, ended: false, endedAt: null, chat: null,
  notes: 0, answers: 0, waiting: null, last: { kind: "answer", id: key, at, text: key }, conversations: [], ...part,
});
const page = (sessions: SessionRow[], next: string | null = null): SessionsPage => ({ sessions, next, asOf: "x" });
const keys = (rows: readonly SessionRow[]): string[] => rows.map((one) => one.sessionKey);

describe("the list of chats", () => {
  it("[TC-PDCOORD-298] joins a fresh first page over what was read further, each session once", () => {
    const held = [row("a", "05"), row("b", "04"), row("c", "03"), row("d", "02")];
    // `d` moved to the top and `b` is gone: the page is the truth down to its last row.
    expect(keys(mergeRefreshed(held, [row("d", "06"), row("a", "05")], "next"))).toEqual(["d", "a", "b", "c"]);
    expect(keys(mergeRefreshed(held, [row("d", "06"), row("c", "03")], "next"))).toEqual(["d", "c"]);
    expect(keys(mergeRefreshed(held, [row("a", "05")], null))).toEqual(["a"]);
    expect(keys(mergeNext(held, [row("d", "02"), row("e", "01")]))).toEqual(["a", "b", "c", "d", "e"]);
    const answered = mergeRefreshed([row("w", "01", { waiting: { id: "1", kind: "question", text: "?" } })], [row("a", "05")], "next");
    expect(answered[1]?.waiting).toBeNull();
  });

  it("[TC-PDCOORD-294] drops the answer to words that were typed before", async () => {
    vi.useFakeTimers();
    let slow!: (value: SessionsPage) => void;
    const sessions = vi.fn(({ q }: { q?: string } = {}) => (q === "old" ? new Promise<SessionsPage>((resolve) => (slow = resolve)) : Promise.resolve(page([row(q ?? "all", "01")]))));
    const list = new ChatList({ sessions });
    await list.read();
    list.search("old");
    await vi.advanceTimersByTimeAsync(249);
    expect(sessions).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    list.search("new");
    await vi.advanceTimersByTimeAsync(250);
    slow(page([row("old", "01")]));
    await vi.advanceTimersByTimeAsync(0);
    expect(keys(list.rows)).toEqual(["new"]);
    expect(list.words).toBe("new");
    vi.useRealTimers();
  });

  it("[TC-PDCOORD-295] reads the chosen filter from its first page", async () => {
    const sessions = vi.fn(async (_options?: { show?: string; cursor?: string }) => page([row("a", "01")]));
    const list = new ChatList({ sessions });
    await list.read();
    list.filter("notes");
    expect(list.status).toBe("reading");
    await vi.waitFor(() => expect(list.status).toBe("ready"));
    expect(sessions).toHaveBeenLastCalledWith({ q: undefined, show: "notes" });
  });

  it("[TC-PDCOORD-298] keeps the open session's row when a filter lets it go", async () => {
    let answer = page([row("a", "02", { notes: 1 }), row("b", "01", { notes: 1 })]);
    const list = new ChatList({ sessions: async () => answer });
    list.show = "new";
    await list.read();
    list.keep = "h/tmux/b";
    answer = page([row("a", "02", { notes: 1 })]);
    await list.refresh();
    expect(keys(list.rows)).toEqual(["a", "b"]);
    expect(list.rows[1]?.notes).toBe(0);
  });

  it("[TC-PDCOORD-302] says the first read failed, and keeps the rows when a later one does", async () => {
    let down = true;
    const list = new ChatList({ sessions: async () => (down ? Promise.reject(new Error("no")) : page([row("a", "01")])) });
    await list.read();
    expect(list.status).toBe("failed");
    down = false;
    await list.refresh();
    expect(list.status).toBe("ready");
    down = true;
    await list.refresh();
    expect(keys(list.rows)).toEqual(["a"]);
  });

  it("[TC-PDCOORD-294] starts a found line shortly before the words, cutting between characters", () => {
    expect(fromMatch("Please reject the empty title 🎯 needle now", "needle")).toBe("…title 🎯 needle now");
    expect(fromMatch("a needle", "needle")).toBe("a needle");
    expect(fromMatch("nothing here", "needle")).toBe("nothing here");
  });

  it("[TC-PDCOORD-294] marks the searched words as they are written", () => {
    expect(marks("Deploy and deploy (now)", "deploy")).toEqual([{ text: "Deploy", hit: true }, { text: " and ", hit: false }, { text: "deploy", hit: true }, { text: " (now)", hit: false }]);
    expect(marks("a (now)", "(now)")[1]).toEqual({ text: "(now)", hit: true });
  });

  it("[TC-PDCOORD-296] names a session in the address and reads it back", () => {
    const ref = { hostId: "h", backend: "tmux" as const, sessionKey: "$1", endedAt: "2026-12-25T00:00:00.000Z" };
    expect(sessionOf(sessionQuery(ref))).toEqual(ref);
    expect(sessionOf(new URLSearchParams("session=broken"))).toBeNull();
  });

  it("[TC-PDCOORD-293] says what a search found before what waits", () => {
    const copy = { list: { me: "me", waitsQuestion: "Q: {text}" }, notes: {}, wake: "woke" } as never;
    const waiting = { id: "1", kind: "question", text: "which?" };
    expect(previewOf({ waiting, last: null }, copy)).toEqual({ who: null, text: "Q: which?", waiting: true });
    expect(previewOf({ waiting, last: null, found: { kind: "answer", id: "x", at: "01", text: "hit" } }, copy)?.text).toBe("hit");
  });
});
