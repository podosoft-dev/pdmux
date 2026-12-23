import { describe, expect, it } from "bun:test";

import type { AuthSession } from "../auth/auth.service";
import { AppException } from "../common/app-exception";
import { runSessions, type RunSessionsDeps } from "./run-sessions";

/** The doors a run's own sessions go through: those of a signed-in person, as the run's owner. */
const OWNER = { userId: "u1", userName: "Robin", scopeId: "org-1" };

function doors(beats: Array<number | null> = [], connected = true) {
  const calls: unknown[] = [];
  let asked = 0;
  const deps = {
    terminals: { createSession: async (...args: unknown[]) => { calls.push(["open", ...args]); return { sessionId: "s1", name: "flow-1" }; } },
    mux: { terminate: async (session: AuthSession, ...rest: unknown[]) => { calls.push(["end", session, ...rest]); return { ok: true }; } },
    // A report comes some time after it is asked for; null: the host makes none.
    hosts: { heartbeatReceivedAt: () => { const after = beats[asked - 1]; return after === undefined || after === null ? 0 : Date.now() + after; } },
    ask: () => { asked++; return connected; },
    waitMs: 30, everyMs: 1,
  } as unknown as RunSessionsDeps;
  return { sessions: runSessions(deps), calls, asked: () => asked };
}

describe("the sessions of a run, as its owner", () => {
  it("[TC-PDAUTO-758] opens through the terminal's door and ends through the route's, as the owner in the run's scope", async () => {
    const { sessions, calls } = doors();
    expect(await sessions.open(OWNER, "h1", "flow-1")).toMatchObject({ sessionId: "s1" });
    await sessions.end(OWNER, "h1", "s1");
    await sessions.end({ ...OWNER, scopeId: "personal:u1" }, "h1", "s1");
    const who = (activeOrganizationId: string | null) => ({ user: { id: "u1", name: "Robin" }, session: { activeOrganizationId } });
    expect(calls).toEqual([["open", OWNER, "h1", "flow-1"], ["end", who("org-1"), "h1", { backend: "native", sessionId: "s1" }, { untyped: true }], ["end", who(null), "h1", { backend: "native", sessionId: "s1" }, { untyped: true }]]);
  });

  it("[TC-PDAUTO-803] an engine too old to look ends the session as before, and no other refusal does", async () => {
    const refusing = (code: string) => {
      const asked: unknown[] = [];
      const mux = { terminate: async (_: AuthSession, _host: string, _dto: unknown, how?: { untyped?: boolean }) => {
        asked.push(how?.untyped ?? false);
        if (how?.untyped) throw new AppException(code, "refused", 409);
        return { ok: true as const };
      } };
      return { asked, end: () => runSessions({ mux } as unknown as RunSessionsDeps).end(OWNER, "h1", "s1") };
    };
    const old = refusing("SESSION_ENGINE_UPDATE_REQUIRED");
    await old.end();
    expect(old.asked).toEqual([true, false]);
    for (const code of ["SESSION_TYPED", "SESSION_TIMEOUT", "HOST_OFFLINE"]) {
      const other = refusing(code);
      await expect(other.end()).rejects.toMatchObject({ code });
      expect(other.asked).toEqual([true]);
    }
  });

  it("[TC-PDAUTO-767] a report counts only as the second one asked for, and none is none", async () => {
    const both = doors([5, 5]);
    expect([await both.sessions.report("h1"), both.asked()]).toEqual([true, 2]);
    expect(await doors([5, null]).sessions.report("h1")).toBe(false);
    expect(await doors([5, 5], false).sessions.report("h1")).toBe(false);
  });
});
