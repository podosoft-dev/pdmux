import { NOTE_LIMITS } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import { loadMessages } from "#lib/i18n/messages.js";
import { at, exchange, HIDDEN, HOST_B, note, sender, session } from "./testing";
import { counted, endKey, endWords, keptWords, mergeNotes, noteFate, notePairs, notePreview, ofPair, pairEnds, pairSource, runningRef } from "./thread-model";
import type { NoteEnd } from "./types";

const API = session("api");
const CART = session("web-cart", { hostId: HOST_B, hostLabel: "build-02", backend: "native", sessionKey: "33333333-3333-4333-8333-333333333333" });
const PAT = sender("person", "Pat");
const RUN = sender("run", "Fix issue");
const PDMUX = sender("pdmux", "pdmux");
const DAY = NOTE_LIMITS.ttlSec * 1000;

describe("the pairs of every exchange", () => {
  it("[TC-PDCOORD-126] files a note under its two ends whoever wrote it, the last to write first", () => {
    const rows = notePairs([
      exchange(note("2", CART, API, { createdAt: at(2) }), 4, 1),
      exchange(note("5", PAT, API, { createdAt: at(5) }), 1, 1),
      exchange(note("1", API, CART, { createdAt: at(1) }), 3, 2),
    ]);
    expect(rows.map((row) => [row.last.id, row.notes, row.unread])).toEqual([
      ["5", 1, 1],
      ["2", 7, 3],
    ]);
    expect(pairEnds(note("x", CART, API))).toEqual(pairEnds(note("y", API, CART)));
  });

  it("[TC-PDCOORD-126] keeps apart two sessions that had one tmux id, and tells how many unseen sessions there are to nobody", () => {
    const ended = session("api", { ended: true, endedAt: at(-60) });
    expect(endKey(ended)).not.toBe(endKey(API));
    const rows = notePairs([
      exchange(note("1", HIDDEN, API, { createdAt: at(1) }), 2, 1),
      exchange(note("2", HIDDEN, API, { createdAt: at(2) }), 1, 0, false),
    ]);
    // One row, and what it says of a search is said of the note it shows.
    expect(rows.map((row) => [row.last.id, row.notes, row.unread, row.foundInLast])).toEqual([["2", 3, 1, false]]);
  });

  it("[TC-PDCOORD-145] files a sender by its key: renamed it is one, and two of one name are two, with a host or without", () => {
    const gone = { hostId: null, hostLabel: null, backend: null, sessionKey: null, ended: true } as const;
    for (const [first, second] of [
      [sender("person", "Sam", "k1"), sender("person", "Sam", "k2")],
      [sender("run", "Nightly", "k1"), sender("run", "Nightly", "k2")],
      [session("deploy", { ...gone, key: "k1" }), session("deploy", { ...gone, key: "k2" })],
    ] as const) {
      const renamed = { ...first, name: "another name" };
      const all = [note("1", first, API, { createdAt: at(1) }), note("2", second, API, { createdAt: at(2) }), note("3", renamed, API, { createdAt: at(3) })];
      const rows = notePairs([exchange(all[2]!, 2), exchange(all[1]!)]);
      // What a row counts is what its thread holds.
      expect(rows.map((row) => [row.notes, all.filter(ofPair(row)).map((one) => one.id)])).toEqual([[2, ["1", "3"]], [1, ["2"]]]);
    }
  });

  it("[TC-PDCOORD-126] puts the running session first, so each end keeps its place and its colour", () => {
    for (const end of [HIDDEN, RUN, PAT, PDMUX]) expect(pairEnds(note("1", end, API))).toEqual([API, end]);
    // Two sessions keep theirs when one ends, whichever of their keys is the smaller then.
    for (const key of ["0", "z"]) expect(pairEnds(note("1", session("web-cart", { ...CART, key, ended: true, endedAt: at(1) }), API))[0]).toBe(API);
  });

  it("[TC-PDCOORD-126] reads a pair from a session it can ask about, the ended one by when it ended", () => {
    const ended = session("nightly", { sessionKey: "$9", ended: true, endedAt: at(-5) });
    const gone = session("old", { hostId: null, hostLabel: null, backend: null, sessionKey: null, ended: true });
    const pair = (from: NoteEnd, to: NoteEnd) => notePairs([exchange(note("1", from, to))])[0]!;
    expect(pairSource(pair(HIDDEN, ended))).toEqual({ hostId: ended.hostId, backend: "tmux", tmuxId: "$9", endedAt: at(-5) });
    expect(pairSource(pair(gone, CART))).toEqual({ hostId: HOST_B, backend: "native", sessionId: CART.sessionKey });
    // Only a session that runs can be left a note.
    expect([ended, gone, HIDDEN, PAT, RUN, PDMUX].map(runningRef)).toEqual([null, null, null, null, null, null]);
    expect(runningRef(API)).toEqual({ hostId: API.hostId, backend: "tmux", tmuxId: API.sessionKey });
    // One session's notes hold every other end's; the pair's are the ones between its two.
    const keep = ofPair(pair(API, CART));
    expect([note("a", CART, API), note("b", API, CART), note("c", PAT, API), note("d", HIDDEN, API)].filter(keep).map((one) => one.id)).toEqual(["a", "b"]);
  });
});

describe("what became of a note", () => {
  const now = Date.parse(at(30));

  it("[TC-PDCOORD-127] tells the session's reading from a person's mark, and says no more than read of an old one", () => {
    expect(noteFate(note("1", API, CART, { readAt: at(7), readBy: "session", deliverable: false }), now)).toEqual({ kind: "read", at: at(7) });
    expect(noteFate(note("1", API, CART, { readAt: at(7), readBy: "person", deliverable: false }), now)).toEqual({ kind: "marked", at: at(7) });
    expect(noteFate(note("1", API, CART, { readAt: at(7), readBy: null, deliverable: false }), now)).toEqual({ kind: "read", at: at(7) });
  });

  it("[TC-PDCOORD-127] says a note waits only while the session can still receive it, and otherwise why not", () => {
    const left = note("1", API, CART);
    expect(noteFate(left, now).kind).toBe("waiting");
    // The page may be older than the note's day: the clock ends the wait, not the next answer.
    expect(noteFate(left, Date.parse(left.createdAt) + DAY).kind).toBe("expired");
    expect(noteFate({ ...left, to: { ...CART, ended: true, endedAt: at(3) }, deliverable: false }, now).kind).toBe("ended");
    expect(noteFate({ ...left, deliverable: false }, now).kind).toBe("pushed");
    // Whether a session nobody here may see has ended is not said.
    expect(noteFate({ ...left, to: HIDDEN, deliverable: false }, now).kind).toBe("unread");
  });
});

describe("the words of the notes' screens", () => {
  it("[TC-PDCOORD-130] names a person, a run, pdmux's notice and a session apart, in both languages", async () => {
    for (const locale of ["en", "ko"]) {
      const copy = (await loadMessages(locale)).notes;
      expect(endWords(API, copy)).toEqual({ name: "api", host: "build-01", chip: null });
      const chips = [PAT, RUN, PDMUX].map((end) => endWords(end, copy));
      expect(chips.map((words) => words.name)).toEqual(["Pat", "Fix issue", "pdmux"]);
      expect(new Set(chips.map((words) => words.chip)).size).toBe(3);
      expect(chips.every((words) => words.chip)).toBe(true);
      expect(endWords(HIDDEN, copy)).toEqual({ name: copy.hiddenSession, host: null, chip: null });
    }
  });

  it("[TC-PDCOORD-133] keeps an ended session's name and says it ended, with its host removed too", async () => {
    const copy = (await loadMessages("en")).notes;
    expect(endWords(session("nightly", { ended: true, endedAt: at(1) }), copy)).toEqual({ name: "nightly", host: "build-01", chip: copy.endedSession });
    expect(endWords(session("nightly", { ended: true, hostId: null, hostLabel: null, backend: null, sessionKey: null }), copy)).toEqual({ name: "nightly", host: null, chip: copy.endedSession });
  });

  it("[TC-PDCOORD-131] says how long notes are kept, 0 and 1 days in their own words", async () => {
    for (const locale of ["en", "ko"]) {
      const copy = (await loadMessages(locale)).notes;
      expect(keptWords(30, copy)).toBe(copy.kept.replace("{days}", "30"));
      expect(keptWords(1, copy)).toBe(copy.keptOne);
      expect(keptWords(0, copy)).toBe(copy.keptNone);
      expect(counted(1, copy.olderOne, copy.older)).toBe(copy.olderOne);
      expect(counted(12, copy.olderOne, copy.older)).toContain("12");
    }
  });

  it("[TC-PDCOORD-126] shows the place the search found", () => {
    expect(notePreview("The schema\nchanged. Run the migration before the tests.", "MIGRATION")).toEqual({ before: "…ed. Run the ", found: "migration", after: " before the tests." });
    expect(notePreview("short", "")).toEqual({ before: "short", found: "", after: "" });
    // Cut by character: no half of an emoji at the start of what is left.
    expect(notePreview(`${"\u{1f600}".repeat(20)}found`, "found").before).toBe(`…${"\u{1f600}".repeat(12)}`);
  });

  it("[TC-PDCOORD-125] puts what was received and what was sent in one order, each note once, the later reading of it", () => {
    const merged = mergeNotes([note("a", CART, API, { createdAt: at(3) }), note("b", API, CART, { createdAt: at(1) })], [note("a", CART, API, { createdAt: at(3), readAt: at(4), readBy: "session" }), note("c", PAT, API, { createdAt: at(2) })]);
    expect(merged.map((one) => one.id)).toEqual(["b", "c", "a"]);
    expect(merged[2]?.readAt).toBe(at(4));
  });
});
