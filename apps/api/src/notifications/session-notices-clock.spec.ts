import { describe, expect, it } from "bun:test";
import type { MuxSession } from "@pdmux/protocol";

import type { PdmuxNotice } from "./pdmux-notices";
import { SessionNotices } from "./session-notices";

/** A session's times are the host's, and so is the "now" its notices tell them from. */
const CLOCKS: [string, number][] = [["right", 0], ["3 minutes behind", 180_000], ["3 minutes ahead", -180_000]];
const MINUTE = 60_000;

function setup(hostBehindMs: number) {
  const sent: PdmuxNotice[] = [];
  const clock = { now: Date.parse("2026-12-19T00:00:00Z") };
  const notices = new SessionNotices({ emit: async (notice) => { sent.push(notice); } }, { usagePct: 90, now: () => clock.now });
  const hostSec = (agoMs = 0): number => Math.floor((clock.now - agoMs - hostBehindMs) / 1000);
  return {
    clock,
    hostSec,
    events: () => sent.map((notice) => notice.event),
    /** The host reports one session, `since` when it has been so. */
    beat: (state: string, since?: number) => {
      const session: MuxSession = { name: "w1", tmuxId: "$1", attached: 0, windows: 1, activity: { state, source: "hook", profile: "claude", ...(since !== undefined ? { since } : {}) } };
      return notices.noteHeartbeat({ id: "h1", label: "build-1", reportedAt: hostSec() }, [session], []);
    },
  };
}

describe("[TC-PDAUTO-556] a session's notices go by the host's own now", () => {
  it.each(CLOCKS)("[TC-PDAUTO-556] a host whose clock is %s: a question first seen after a restart is told when it is under five minutes old", async (_name, behind) => {
    for (const [ago, events] of [[4 * MINUTE, ["session.waiting"]], [6 * MINUTE, []]] as const) {
      const h = setup(behind);
      await h.beat("waiting", h.hostSec(ago));
      expect(h.events()).toEqual([...events]);
    }
  });

  it.each(CLOCKS)("[TC-PDAUTO-556] a host whose clock is %s: a turn whose end has no time is as long as it was", async (_name, behind) => {
    for (const [ms, events] of [[2_000, []], [MINUTE, ["session.finished"]]] as const) {
      const h = setup(behind);
      await h.beat("idle", h.hostSec(MINUTE));
      await h.beat("busy", h.hostSec());
      h.clock.now += ms;
      await h.beat("idle");
      expect(h.events()).toEqual([...events]);
    }
  });
});
