import { ApiError } from "@podosoft/podokit-api-client";
import { describe, expect, it } from "vitest";
import en from "#lib/i18n/catalogs/app/en.json";
import ko from "#lib/i18n/catalogs/app/ko.json";
import { mayNudge, nudgeFailure, nudgeHold, nudgeOutcome, type NudgeDispatch, type NudgeHost } from "./note-nudge";
import { SessionNudge } from "./session-nudge.svelte";
import type { NoteSessionRef } from "./types";

const ref: NoteSessionRef = { hostId: "h1", backend: "tmux", tmuxId: "$3" };
const dispatch = (status: string, code: string | null = null, sentAt: string | null = "2026-12-18T02:09:00.000Z"): NudgeDispatch => ({ id: "d1", status, code, sentAt });

function host(activity: unknown, more: { automation?: unknown; host?: Partial<NudgeHost> } = {}): NudgeHost {
  return {
    id: "h1", enabled: true, connected: true,
    sessions: [{ name: "a", backend: "tmux", tmuxId: "$9", activity: { state: "idle" } }, { name: "w1", backend: "tmux", tmuxId: "$3", activity, automation: more.automation }],
    ...more.host,
  } as unknown as NudgeHost;
}
/** The server's refusal, as the API client hands it on. */
const refusal = (status: number, code: string): ApiError => new ApiError(code, "The server's own sentence.", status);

describe("[TC-PDCOORD-183] asking a session to read its notes", () => {
  it("is offered to an idle CLI, also one that left commands running", () => {
    expect(nudgeHold(host({ state: "idle" }), ref)).toBeNull();
    expect(nudgeHold(host({ state: "idle", background: { agents: 0, others: 2 } }), ref)).toBeNull();
  });

  it("says that the session reads them only once the sentence was accepted", () => {
    expect(nudgeOutcome(dispatch("done", "ok"))).toEqual({ kind: "reading", said: "reading" });
    for (const status of ["queued", "sent"]) expect(nudgeOutcome(dispatch(status))).toBeNull();
  });

  it("waits on for one that has no answer yet, also past a read that fails", async () => {
    const answers: (NudgeDispatch | Error)[] = [dispatch("sent"), new Error("no network"), dispatch("done", "ok")];
    const seen: string[] = [];
    const nudge: SessionNudge = new SessionNudge(ref, {
      ask: async () => { seen.push(nudge.phase); return dispatch("sent"); },
      dispatch: async () => { seen.push(nudge.phase); const next = answers.shift()!; if (next instanceof Error) throw next; return next; },
    }, async () => {});
    await nudge.ask();
    expect(seen).toEqual(["asking", "sent", "sent", "sent"]);
    expect(nudge.phase).toBe("none");
    expect(nudge.outcome?.kind).toBe("reading");
  });

  it("asks once while it waits", async () => {
    let asked = 0;
    let answer = (_: NudgeDispatch): void => {};
    const nudge = new SessionNudge(ref, { ask: () => { asked += 1; return new Promise((resolve) => (answer = resolve)); }, dispatch: async () => dispatch("sent") });
    const first = nudge.ask();
    await nudge.ask();
    answer(dispatch("done"));
    await first;
    expect(asked).toBe(1);
  });
});

describe("[TC-PDCOORD-185] a session somebody types in", () => {
  it("is not asked, and the page says so before and after", () => {
    expect(nudgeHold(host({ state: "draft" }), ref)).toBe("typing");
    expect(nudgeFailure(refusal(409, "NUDGE_SESSION_DRAFT"))).toEqual({ kind: "refused", said: "typing" });
    // The agent looks again, so a draft begun since the report is refused there.
    expect(nudgeOutcome(dispatch("refused", "NOT_READY"))).toEqual({ kind: "refused", said: "changed" });
  });
});

describe("[TC-PDCOORD-186] a session that cannot be asked now", () => {
  it("says that nothing was sent only where that is known", () => {
    // The agent gives these after the paste too: the sentence may stand in the input box.
    for (const code of ["SEND_INPUT_CHANGED", "TMUX_PANE_IN_MODE", "SEND_FOREGROUND_CHANGED", "A_CODE_OF_LATER"]) {
      expect(nudgeOutcome(dispatch("refused", code)), code).toEqual({ kind: "unsure", said: "unsure" });
    }
    expect(nudgeOutcome(dispatch("refused", "DISPATCH_UNSUPPORTED"))).toEqual({ kind: "refused", said: "oldAgent" });
    // The server refused it itself, so no agent ever had it.
    expect(nudgeOutcome(dispatch("refused", "A_CODE_OF_LATER", null))).toEqual({ kind: "refused", said: "refused" });
  });

  it("says which it is", () => {
    expect(nudgeHold(host({ state: "busy" }), ref)).toBe("working");
    expect(nudgeHold(host({ state: "idle", background: { agents: 1, others: 0 } }), ref)).toBe("subagents");
    expect(nudgeHold(host({ state: "waiting" }), ref)).toBe("asks");
    expect(nudgeHold(host({ state: "shell" }), ref)).toBe("noCli");
    expect(nudgeHold(host({ state: "program" }), ref)).toBe("noCli");
    expect(nudgeHold(host({ state: "idle" }, { automation: { enabled: false, lease: { leaseId: "l1" }, pending: null } }), ref)).toBe("leased");
    expect(nudgeHold(host({ state: "idle" }, { host: { connected: false } }), ref)).toBe("offline");
    expect(nudgeHold(undefined, ref)).toBe("offline");
  });

  it("is never offered where nobody said what it does, or in words this page does not know", () => {
    expect(nudgeHold(host(undefined), ref)).toBe("unknown");
    expect(nudgeHold(host({ state: "compacting" }), ref)).toBe("unknown");
    expect(nudgeHold(host({ state: "idle" }), { ...ref, tmuxId: "$4" })).toBe("unknown");
  });

  it("is not offered through a team's share for viewing, and is through one that may operate it", () => {
    const share = (level: string) => ({ origin: "team", share: { teamId: "t1", teamName: "Core", level } }) as never;
    expect(mayNudge(host({ state: "idle" }))).toBe(true);
    expect(mayNudge(host({ state: "idle" }, { host: { sharing: share("view") } }))).toBe(false);
    expect(mayNudge(host({ state: "idle" }, { host: { sharing: share("operate") } }))).toBe(true);
    expect(mayNudge(undefined)).toBe(false);
  });

  it.each([
    [409, "NUDGE_NOTHING_UNREAD", "noneUnread"], [409, "NUDGE_NO_CLI", "noCli"], [409, "NUDGE_SESSION_BUSY", "working"], [409, "NUDGE_SESSION_ASKS", "asks"],
    [404, "NOTE_SESSION_NOT_FOUND", "gone"], [403, "FORBIDDEN", "notAllowed"], [403, "SHARE_LEVEL_TOO_LOW", "notAllowed"], [409, "SESSION_LEASED", "leased"],
    [403, "AUTOMATION_DISABLED", "serverOff"], [409, "AUTOMATION_PAUSED", "paused"], [409, "DISPATCH_DISABLED", "hostOff"], [409, "HOST_DISABLED", "hostDisabled"],
    [409, "HOST_OFFLINE", "offline"], [409, "HOST_DISPATCH_UNSUPPORTED", "oldAgent"], [429, "RATE_LIMIT_EXCEEDED", "tooMany"], [409, "A_NEWER_SERVERS_CODE", "refused"],
  ])("%i %s is a refusal with a sentence of its own", (status, code, said) => {
    expect(nudgeFailure(refusal(status, code))).toEqual({ kind: "refused", said });
  });

  it("a request that never went out says so, by what stopped it", () => {
    expect(nudgeOutcome(dispatch("expired", "NUDGE_NOT_SENT"))).toEqual({ kind: "refused", said: "notInTime" });
    expect(nudgeOutcome(dispatch("expired", "AGENT_BUSY"))).toEqual({ kind: "refused", said: "notInTime" });
    expect(nudgeOutcome(dispatch("expired", "NOTES_READ"))).toEqual({ kind: "refused", said: "noneUnread" });
    expect(nudgeOutcome(dispatch("expired", "SESSION_LEASED"))).toEqual({ kind: "refused", said: "leased" });
    expect(nudgeOutcome(dispatch("refused", "SESSION_ENGINE_UPDATE_REQUIRED"))).toEqual({ kind: "refused", said: "oldSession" });
  });
});

describe("[TC-PDCOORD-190] what came of it is said as it is", () => {
  it("is its own answer when nobody knows whether it arrived", () => {
    const unsure = { kind: "unsure", said: "unsure" };
    for (const code of ["SUBMIT_UNCONFIRMED", "PASTE_UNCONFIRMED", "AGENT_SILENT"]) expect(nudgeOutcome(dispatch("needs-attention", code))).toEqual(unsure);
    expect(nudgeOutcome(dispatch("failed", "ANYTHING"))).toEqual(unsure);
    expect(nudgeOutcome(dispatch("a-newer-status"))).toEqual(unsure);
    // No answer, and a server that broke: neither says that nothing was sent.
    expect(nudgeFailure(new TypeError("Failed to fetch"))).toEqual(unsure);
    expect(nudgeFailure(refusal(500, "INTERNAL_ERROR"))).toEqual(unsure);
  });

  it("stops waiting in the end, and does not claim to know", async () => {
    let reads = 0;
    const nudge = new SessionNudge(ref, { ask: async () => dispatch("sent"), dispatch: async () => { reads += 1; return dispatch("sent"); } }, async () => {});
    await nudge.ask();
    expect(nudge.outcome?.kind).toBe("unsure");
    expect(reads).toBeLessThan(100);
  });

  it("every refusal says in both languages that nothing was sent, and no other sentence does", () => {
    // Korean says it at the end of the sentence: the last three words of the plain refusal.
    const korean = ko.notes.nudge.said.refused.split(" ").slice(-3).join(" ");
    expect(korean.length).toBeGreaterThan(10);
    for (const [copy, words] of [[en, "Nothing was sent: "], [ko, korean]] as const) {
      const { reading, unsure, ...refusals } = copy.notes.nudge.said;
      for (const sentence of Object.values(refusals)) expect(sentence).toContain(words);
      for (const sentence of [reading, unsure]) expect(sentence).not.toContain(words);
      expect(new Set(Object.values(copy.notes.nudge.said)).size).toBe(Object.keys(copy.notes.nudge.said).length);
    }
  });
});

describe("[TC-PDWEB-547] a session that became another one under its number", () => {
  it("[TC-PDWEB-547] says that nothing was sent and why, and not that nobody can tell", () => {
    expect(nudgeOutcome(dispatch("refused", "SESSION_MAY_BE_ANOTHER"))).toEqual({ kind: "refused", said: "another" });
    // The server's own word for it, before anything went out.
    expect(nudgeOutcome(dispatch("refused", "SESSION_GONE", null))).toEqual({ kind: "refused", said: "gone" });
    // Text may have gone in by then.
    expect(nudgeOutcome(dispatch("failed", "SESSION_NOT_FOUND"))).toMatchObject({ kind: "unsure" });
    expect(en.notes.nudge.said.another).toContain("Nothing was sent");
    expect(ko.notes.nudge.said.another).not.toBe(ko.notes.nudge.said.unsure);
  });
});
