import { NOTE_LIMITS } from "@pdmux/core";
import { ApiError } from "@podosoft/podokit-api-client";
import { describe, expect, it } from "vitest";
import { loadMessages } from "#lib/i18n/messages.js";
import { countsByKey, noteDraftProblem, noteFromWords, noteKey, noteRef, noteSendFailure, unreadFor } from "./notes-model";

const HOST = "11111111-1111-4111-8111-111111111111";
const SESSION = "22222222-2222-4222-8222-222222222222";

describe("[TC-PDWEB-251] a session is named for its notes by its id, never by its name", () => {
  it("[TC-PDWEB-251] names a tmux session by its tmux id and a native one by its session id, and nothing without one", () => {
    expect(noteRef({ hostId: HOST, backend: "tmux", tmuxId: "$3" })).toEqual({ hostId: HOST, backend: "tmux", tmuxId: "$3" });
    expect(noteRef({ hostId: HOST, backend: "native", sessionId: SESSION, tmuxId: "$9" })).toEqual({ hostId: HOST, backend: "native", sessionId: SESSION });
    expect(noteRef({ hostId: HOST, backend: "tmux" })).toBeNull();
    expect(noteRef({ hostId: HOST, backend: "native", tmuxId: "$3" })).toBeNull();
    // A slot from before the backend was recorded is a tmux session.
    expect(noteRef({ hostId: HOST, tmuxId: "$3" })).toEqual({ hostId: HOST, backend: "tmux", tmuxId: "$3" });
  });

  it("[TC-PDWEB-251] files a count under the same key the server answers with, and 0 for anything else", () => {
    const counts = countsByKey([
      { hostId: HOST, backend: "tmux", sessionKey: "$3", unread: 2, muted: false },
      { hostId: HOST, backend: "native", sessionKey: SESSION, unread: 5, muted: true },
    ]);
    expect(noteKey({ hostId: HOST, backend: "tmux", tmuxId: "$3" })).toBe(`${HOST}/tmux/$3`);
    expect(unreadFor(counts, { hostId: HOST, backend: "tmux", tmuxId: "$3" })).toBe(2);
    expect(unreadFor(counts, { hostId: HOST, backend: "native", sessionId: SESSION })).toBe(5);
    expect(unreadFor(counts, { hostId: HOST, backend: "native", tmuxId: "$3" })).toBe(0);
    expect(unreadFor(counts, { hostId: HOST, backend: "tmux", tmuxId: "$4" })).toBe(0);
  });
});

describe("[TC-PDWEB-252] the panel's words come from the catalogue, in both languages", () => {
  it("[TC-PDWEB-252] counts a draft as the server does, after cleaning and by code point", async () => {
    const copy = (await loadMessages("en")).notes;
    expect(noteDraftProblem("", copy)).toEqual({ empty: true, message: "" });
    expect(noteDraftProblem(" \n\t ", copy)).toEqual({ empty: true, message: "" });
    // An emoji is one character, as the server counts it: 1000 of them fit, 1001 do not.
    expect(noteDraftProblem("\u{1f600}".repeat(NOTE_LIMITS.text), copy)).toEqual({ empty: false, message: "" });
    expect(noteDraftProblem("\u{1f600}".repeat(NOTE_LIMITS.text + 1), copy).message).toBe(`A note is at most ${NOTE_LIMITS.text} characters.`);
    expect(noteDraftProblem(Array.from({ length: NOTE_LIMITS.lines + 1 }, () => "x").join("\n"), copy).message).toBe(`A note is at most ${NOTE_LIMITS.lines} lines.`);
    // Trailing blank lines are cleaned away before the lines are counted.
    expect(noteDraftProblem(Array.from({ length: NOTE_LIMITS.lines }, () => "x").join("\n") + "\n\n\n", copy).message).toBe("");
  });

  it("[TC-PDWEB-252] says a refusal in the person's language, not the server's English sentence", async () => {
    for (const locale of ["en", "ko"]) {
      const copy = (await loadMessages(locale)).notes;
      const refused = (code: string): string => noteSendFailure(new ApiError(code, "server words", 409), copy);
      expect(refused("NOTE_TARGET_OFF")).toBe(copy.acceptingOff);
      expect(refused("NOTE_RATE_LIMITED")).toBe(copy.rateLimited);
      expect(refused("NOTE_PEOPLE_FULL")).toBe(copy.peopleFull.replace("{max}", "10"));
      expect(refused("NOTE_SESSION_NOT_FOUND")).toBe(copy.sessionGone);
      expect(refused("NOTE_TOO_LONG")).toBe(copy.tooLong.replace("{max}", String(NOTE_LIMITS.text)));
      expect(refused("NOTE_TOO_MANY_LINES")).toBe(copy.tooManyLines.replace("{max}", String(NOTE_LIMITS.lines)));
      expect(refused("SOMETHING_ELSE")).toBe(copy.sendFailed);
      expect(noteSendFailure(new Error("network"), copy)).toBe(copy.sendFailed);
      expect(noteFromWords({ kind: "person", name: "Pat" }, copy)).toBe("Pat");
      expect(noteFromWords({ kind: "session", name: "docs (build-01)" }, copy)).toBe(copy.fromSession.replace("{name}", "docs (build-01)"));
      expect(noteFromWords({ kind: "run", name: "Fix issue 42" }, copy)).toBe(copy.fromRun.replace("{name}", "Fix issue 42"));
      expect(noteFromWords({ kind: "pdmux", name: "anything" }, copy)).toBe("pdmux");
    }
  });
});
