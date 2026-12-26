import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { noteLine } from "@pdmux/core";
import type { SessionNote } from "#lib/notes/types.js";
import type { TimelineItem } from "./timeline";
import { entriesOf, firstUnseen, isMine, isWake, lastWaiting, matches, otherEnds } from "./thread-view";

/** As the server gives a person: a hash that is no id, and `mine` on the reader's own notes alone. */
const person = (id: string, name: string) => ({ kind: "person" as const, key: createHash("sha256").update(id).digest("hex").slice(0, 32), name });
const me = { ...person("u1", "Ann"), mine: true as const };
const peer = { kind: "session" as const, hidden: false as const, key: "s:2", hostId: "h", hostLabel: "h", backend: "tmux" as const, sessionKey: "$2", name: "deploy", ended: false, endedAt: null };
const self = { ...peer, key: "s:1", sessionKey: "$1", name: "issues" };

function note(id: string, at: string, part: Partial<SessionNote> = {}): TimelineItem {
  const base: SessionNote = { id, from: peer, to: self, kind: "text", text: `note ${id}`, createdAt: at, readAt: null, readBy: null, deliverable: true, direction: "received" };
  return { kind: "note", key: `n/${id}`, at, note: { ...base, ...part } };
}
function message(id: string, at: string, role: "user" | "assistant", text = `${role} ${id}`): TimelineItem {
  return { kind: "message", key: `m/c/${id}`, at, message: { id, role, text, createdAt: at }, chat: { id: "c", provider: "claude" } };
}
const days = { day: (at: string) => at.slice(0, 10), heading: (at: string) => `day ${at.slice(8, 10)}` };

describe("the chat's thread", () => {
  it("[TC-PDCOORD-247] [TC-PDCOORD-318] takes a note for the person's own because the server says so, not by name", () => {
    const own = note("1", "2026-01-01T10:00:00Z", { from: me });
    const namesake = note("2", "2026-01-01T10:01:00Z", { from: person("u2", "Ann") });
    expect(own.kind === "note" && isMine(own.note)).toBe(true);
    expect(namesake.kind === "note" && isMine(namesake.note)).toBe(false);
  });

  it("[TC-PDCOORD-249] filters by AI, notes and the other end of a note, sent or received", () => {
    const items = [note("1", "2026-01-01T10:00:00Z"), note("2", "2026-01-01T10:01:00Z", { from: self, to: peer, direction: "sent" }), message("a", "2026-01-01T10:02:00Z", "assistant"), note("3", "2026-01-01T10:03:00Z", { from: me })];
    const take = (filter: Parameters<typeof matches>[1], words = "") => items.filter((item) => matches(item, filter, words)).map((item) => item.key);
    expect(take({ kind: "ai" })).toEqual(["m/c/a"]);
    expect(take({ kind: "notes" })).toEqual(["n/1", "n/2", "n/3"]);
    expect(take({ kind: "end", key: "s:2" })).toEqual(["n/1", "n/2"]);
    expect(take({ kind: "all" }, "NOTE 2")).toEqual(["n/2"]);
    expect(otherEnds(items)).toEqual([peer]);
  });

  it("[TC-PDCOORD-145] one filter for a sender who was renamed, and one each for two of one name", () => {
    const from = (id: string, at: string, key: string, name: string) => note(id, at, { from: { kind: "person", key, name } });
    const items = [from("1", "2026-01-01T10:00:00Z", "person:a", "Sam"), from("2", "2026-01-01T10:01:00Z", "person:b", "Samantha"), from("3", "2026-01-01T10:02:00Z", "person:a", "Samantha")];
    expect(otherEnds(items).map((end) => ("key" in end ? end.key : null))).toEqual(["person:a", "person:b"]);
    const of = (key: string) => items.filter((item) => matches(item, { kind: "end", key }, "")).map((item) => item.key);
    // What one wrote under the old name is still theirs, and the namesake's is not.
    expect([of("person:a"), of("person:b")]).toEqual([["n/1", "n/3"], ["n/2"]]);
  });

  it("[TC-PDCOORD-257] knows pdmux's own sentence among the user's messages", () => {
    expect(isWake(message("w", "2026-01-01T10:00:00Z", "user", noteLine(2, null)))).toBe(true);
    expect(isWake(message("x", "2026-01-01T10:00:00Z", "user", "read your notes"))).toBe(false);
    expect(isWake(message("y", "2026-01-01T10:00:00Z", "assistant", noteLine(2, null)))).toBe(false);
  });

  it("[TC-PDCOORD-254] starts what is new at the earliest unseen answer or note", () => {
    const items = [note("1", "2026-01-01T10:00:00Z"), message("a", "2026-01-01T10:01:00Z", "assistant"), note("2", "2026-01-01T10:02:00Z", { from: me }), note("3", "2026-01-01T10:03:00Z"), message("b", "2026-01-01T10:04:00Z", "assistant")];
    expect(firstUnseen(items, { notes: 1, answers: 1 })?.key).toBe("n/3");
    expect(firstUnseen(items, { notes: 0, answers: 2 })?.key).toBe("m/c/a");
    expect(firstUnseen(items, { notes: 0, answers: 0 })).toBeNull();
    expect(firstUnseen(items, undefined)).toBeNull();
  });

  it("[TC-PDCOORD-247] heads a day once, an AI turn once, and marks one place as new", () => {
    const items = [message("a", "2026-01-01T10:00:00Z", "assistant"), message("b", "2026-01-01T10:01:00Z", "assistant"), message("c", "2026-01-02T10:00:00Z", "assistant"), message("d", "2026-01-02T10:01:00Z", "assistant")];
    const entries = entriesOf(items, days, "2026-01-02T10:01:00Z");
    expect(entries.map((entry) => entry.day)).toEqual(["day 01", null, "day 02", null]);
    expect(entries.map((entry) => entry.head)).toEqual([true, false, true, true]);
    expect(entries.map((entry) => entry.fresh)).toEqual([false, false, false, true]);
  });

  it("[TC-PDCOORD-255] puts the request to read under the newest note that still waits", () => {
    const now = Date.parse("2026-01-01T12:00:00Z");
    const entries = entriesOf(
      [note("1", "2026-01-01T10:00:00Z"), note("2", "2026-01-01T10:01:00Z", { readAt: "2026-01-01T10:02:00Z" }), note("3", "2026-01-01T10:03:00Z", { direction: "sent" }), message("a", "2026-01-01T10:04:00Z", "assistant")],
      days,
      null,
    );
    expect(lastWaiting(entries, now)).toBe("n/1");
  });

  it("[TC-PDCOORD-382] an older conversation taken up again gets a line too, and the first item of a filtered thread none", () => {
    const of = (id: string, minute: number, conversation: string): TimelineItem => {
      const item = message(id, `2026-01-01T10:0${minute}:00Z`, "assistant") as Extract<TimelineItem, { kind: "message" }>;
      return { ...item, chat: { id: conversation, provider: "claude", conversation } };
    };
    const all = [of("a", 0, "x"), of("b", 1, "y"), of("c", 2, "x")];
    expect(entriesOf(all, days, null).map((entry) => entry.switched)).toEqual([false, true, true]);
    expect(entriesOf(all.slice(1), days, null)[0]!.switched).toBe(false);
  });

  it("[TC-PDCOORD-382] says where the messages of another conversation of the AI begin, and nothing while it is the same", () => {
    const of = (id: string, minute: number, chat: string, conversation?: string): TimelineItem => {
      const item = message(id, `2026-01-01T10:0${minute}:00Z`, "assistant") as Extract<TimelineItem, { kind: "message" }>;
      return { ...item, chat: { id: chat, provider: "claude", ...(conversation ? { conversation } : {}) } };
    };
    const switched = (items: TimelineItem[]) => entriesOf(items, days, null).filter((entry) => entry.switched).map((entry) => entry.item.key);
    // A note between the two says nothing about either.
    expect(switched([of("a", 0, "c1", "x"), note("n", "2026-01-01T10:01:00Z"), of("b", 2, "c2", "y"), of("c", 3, "c2", "y")])).toEqual(["m/c/b"]);
    // Disconnected and connected again: two chats of one conversation.
    expect(switched([of("a", 0, "c1", "x"), of("b", 1, "c2", "x")])).toEqual([]);
    // An older server names none.
    expect(switched([of("a", 0, "c1"), of("b", 1, "c2")])).toEqual([]);
    expect(switched([of("a", 0, "c1", "x"), of("b", 1, "c2")])).toEqual([]);
  });
});
