import type { AuthSession } from "../auth/auth.service";
import type { HeadlessTerminal } from "../terminal/headless-terminal";
import type { TerminalMuxController } from "../terminal/terminal-mux.controller";
import type { RunSessions, SessionOwner } from "./session-open";

export interface RunSessionsDeps {
  terminals: Pick<HeadlessTerminal, "createSession">;
  mux: Pick<TerminalMuxController, "terminate">;
  hosts: { heartbeatReceivedAt(hostId: string): number | null };
  /** Asks the host's agent for a report now; false when it is not connected. */
  ask(hostId: string): boolean;
  /** How long one report may take, and how often it is looked for. */
  waitMs?: number;
  everyMs?: number;
}

/**
 * The sessions of a host for a run, by the doors a person's requests go through: the terminal that opens one and the route that
 * ends one, each with its own check of what this person may do on this host.
 */
export function runSessions({ terminals, mux, hosts, ask, waitMs = 8_000, everyMs = 200 }: RunSessionsDeps): RunSessions {
  const reported = async (hostId: string): Promise<boolean> => {
    const asked = Date.now();
    if (!ask(hostId)) return false;
    while (Date.now() - asked < waitMs) {
      if ((hosts.heartbeatReceivedAt(hostId) ?? 0) > asked) return true;
      await Bun.sleep(everyMs);
    }
    return false;
  };
  return {
    open: (owner, hostId, name) => terminals.createSession(owner, hostId, name),
    end: async (owner, hostId, sessionId) => {
      await mux.terminate(signedIn(owner), hostId, { backend: "native", sessionId } as Parameters<TerminalMuxController["terminate"]>[2]);
    },
    // ⚠ TWICE: an agent already at a report when it is asked makes no other, so the first to come may be from before the call.
    report: async (hostId) => (await reported(hostId)) && (await reported(hostId)),
  };
}

/** The run's owner as a signed-in person in the run's scope. */
function signedIn({ userId, userName, scopeId }: SessionOwner): AuthSession {
  return { user: { id: userId, name: userName }, session: { activeOrganizationId: scopeId.startsWith("personal:") ? null : scopeId } } as AuthSession;
}
