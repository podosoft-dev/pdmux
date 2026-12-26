import { NOTE_LIMITS } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import { loadMessages } from "#lib/i18n/messages.js";
import { at, HIDDEN, HOST_B, note, sender, session } from "./testing";
import { counted, endWords, keptWords, mergeNotes, noteFate, runningRef } from "./thread-model";

const API = session("api");
const CART = session("web-cart", { hostId: HOST_B, hostLabel: "build-02", backend: "native", sessionKey: "33333333-3333-4333-8333-333333333333" });
const PAT = sender("person", "Pat");
const RUN = sender("run", "Fix issue");
const PDMUX = sender("pdmux", "pdmux");
const DAY = NOTE_LIMITS.ttlSec * 1000;

describe("the session an end is", () => {
  it("[TC-PDCOORD-126] offers a note only for a session that runs, as the routes name it", () => {
    const ended = session("nightly", { sessionKey: "$9", ended: true, endedAt: at(-5) });
    const gone = session("old", { hostId: null, hostLabel: null, backend: null, sessionKey: null, ended: true });
    expect([ended, gone, HIDDEN, PAT, RUN, PDMUX].map(runningRef)).toEqual([null, null, null, null, null, null]);
    expect(runningRef(API)).toEqual({ hostId: API.hostId, backend: "tmux", tmuxId: API.sessionKey });
    expect(runningRef(CART)).toEqual({ hostId: HOST_B, backend: "native", sessionId: CART.sessionKey });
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
      expect(counted(1, "one", "{n} of them")).toBe("one");
      expect(counted(12, "one", "{n} of them")).toBe("12 of them");
    }
  });

  it("[TC-PDCOORD-125] puts what was received and what was sent in one order, each note once, the later reading of it", () => {
    const merged = mergeNotes([note("a", CART, API, { createdAt: at(3) }), note("b", API, CART, { createdAt: at(1) })], [note("a", CART, API, { createdAt: at(3), readAt: at(4), readBy: "session" }), note("c", PAT, API, { createdAt: at(2) })]);
    expect(merged.map((one) => one.id)).toEqual(["b", "c", "a"]);
    expect(merged[2]?.readAt).toBe(at(4));
  });
});
