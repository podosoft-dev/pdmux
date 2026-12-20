import { describe, expect, it } from "vitest";

import { automationState, sessionAutomation } from "./session-automation.js";
import type { SessionAutomation } from "./types.js";

const open: SessionAutomation = { enabled: true, lease: null, pending: null };
const lease = { leaseId: "l1", expiresAt: "2026-12-09T01:00:00.000Z", intervenedAt: null };

describe("[TC-PDAUTO-482] automated input being on is the ordinary state", () => {
  it("[TC-PDAUTO-482] a pane has nothing to show for it, whoever decided it", () => {
    for (const from of ["session", "organization"] as const) {
      for (const enabled of [true, false]) expect(automationState({ ...open, enabled, enabledFrom: from })).toBeNull();
    }
  });
});

describe("[TC-PDAUTO-025] what a pane says about automated input", () => {
  it("finds the session by the id pdmux names it by, never by its name", () => {
    const host = {
      sessions: [
        { name: "work", backend: "tmux" as const, tmuxId: "$3", attached: 0, windows: 1, automation: open },
        { name: "work", backend: "native" as const, sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", attached: 0, windows: 0 },
      ],
    };
    expect(sessionAutomation(host, { tmuxId: "$3" })).toBe(open);
    expect(sessionAutomation(host, { sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" })).toBeUndefined();
    expect(sessionAutomation(host, {})).toBeUndefined();
    expect(sessionAutomation(undefined, { tmuxId: "$3" })).toBeUndefined();
  });

  it("puts a person who typed into a held session first, and says nothing for one where automated input is only on or off", () => {
    expect(automationState(undefined)).toBeNull();
    expect(automationState({ ...open, enabled: false })).toBeNull();
    expect(automationState(open)).toBeNull();
    expect(automationState({ ...open, pending: { id: "d", action: "send", status: "queued" } })).toBe("pending");
    expect(automationState({ ...open, lease, pending: { id: "d", action: "send", status: "sent" } })).toBe("leased");
    expect(automationState({ ...open, lease: { ...lease, intervenedAt: "2026-12-09T00:30:00.000Z" } })).toBe("intervened");
  });
});
