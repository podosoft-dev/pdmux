import { describe, expect, it } from "bun:test";
import type { ShareLevel } from "@pdmux/protocol/shares";
import type { AgentExecService } from "../agents/agent-exec.service";
import type { AgentRegistryService } from "../agents/agent-registry.service";
import type { AuthSession } from "../auth/auth.service";
import { AccessService, type ShareTarget } from "../fleet/access";
import type { HostsService } from "../hosts/hosts.service";
import { TerminalMuxController } from "./terminal-mux.controller";

/** The terminal's HTTP routes (`/terminal/:hostId/*`) through the access decision, over fake rows and a fake agent. */

const HOST = "00000000-0000-4000-8000-0000000000a1";
const S1 = "00000000-0000-4000-8000-0000000000b1";
const S2 = "00000000-0000-4000-8000-0000000000b2";
const viewer = { user: { id: "viewer", name: "viewer", email: "viewer@example.com", role: "user" }, session: {} } as unknown as AuthSession;

function controller(shares: { target: ShareTarget; level: ShareLevel }[]) {
  const scopes: string[] = [];
  const access = new AccessService({
    hostScope: async (id) => (id === HOST ? "personal:owner" : null),
    workflowScope: async () => null,
    // The host reports every session these tests share.
    reportsSession: async () => true,
    sharesOf: async (target) => shares.filter((row) => JSON.stringify(row.target) === JSON.stringify(target)).map((row) => ({ ...row, homeScope: "personal:owner", teamId: "t1", ownerTeamMemberId: "tm-owner-t1" })),
    teamMemberIds: async (userId) => new Map([["t1", `tm-${userId}-t1`]]),
    memberships: () => ({ teams: async () => [{ teamId: "t1", name: "t1", organizationId: "org-1", manager: false }] }),
    enabled: async () => true,
  });
  let listener: ((hostId: string, frame: Record<string, unknown>) => void) | null = null;
  const registry = {
    isReady: () => true,
    terminalAbility: () => ({ nativeSessions: true, screenProtocol: 1, renameSessions: true }),
    onTerminalFrame: (next: typeof listener) => { listener = next; return () => { listener = null; }; },
    sendToHost: (hostId: string, frame: { type: string; frame?: { termId: string; name?: string } }) => {
      if (frame.type === "terminal" && frame.frame) listener?.(hostId, { type: "session-result", termId: frame.frame.termId, lines: ["x"], screenOnly: false, error: "", ...(frame.frame.name ? { name: frame.frame.name } : {}) });
      return true;
    },
  } as unknown as AgentRegistryService;
  const hosts = { get: async (scope: string) => { scopes.push(scope); return { enabled: true }; } } as unknown as HostsService;
  const exec = { run: async (scope: string) => { scopes.push(scope); return { stdout: "0 0", stderr: "", exitCode: 0 }; } } as unknown as AgentExecService;
  return { mux: new TerminalMuxController(exec, registry, hosts, undefined, access), scopes };
}

const session = (sessionKey: string, level: ShareLevel) => ({ target: { resourceType: "session" as const, hostId: HOST, sessionKey }, level });
const native = (sessionId: string) => ({ backend: "native" as const, sessionId, session: "main" });

describe("the terminal routes through a team share", () => {
  it("[TC-PDTEAM-041] a whole host shared at view reads history; copy mode, rename and terminate are refused and reach no agent", async () => {
    const { mux, scopes } = controller([{ target: { resourceType: "host", hostId: HOST }, level: "view" }]);
    expect((await mux.history(viewer, HOST, native(S1) as never)).lines).toEqual(["x"]);
    expect(scopes).toEqual(["personal:owner"]);
    scopes.length = 0;
    await expect(mux.copyMode(viewer, HOST, { action: "enter", session: "main" } as never)).rejects.toMatchObject({ code: "SHARE_LEVEL_TOO_LOW", statusCode: 403 });
    await expect(mux.rename(viewer, HOST, { ...native(S1), name: "work" } as never)).rejects.toMatchObject({ code: "SHARE_LEVEL_TOO_LOW", statusCode: 403 });
    await expect(mux.terminate(viewer, HOST, native(S1) as never)).rejects.toMatchObject({ code: "SHARE_LEVEL_TOO_LOW", statusCode: 403 });
    expect(scopes).toEqual([]);
  });

  it("[TC-PDTEAM-075][TC-PDTEAM-077] one shared session's history reads in the owner's scope; another session's is a host that does not exist", async () => {
    const { mux, scopes } = controller([session(S1, "view")]);
    expect((await mux.history(viewer, HOST, native(S1) as never)).lines).toEqual(["x"]);
    expect(scopes).toEqual(["personal:owner"]);
    await expect(mux.history(viewer, HOST, native(S2) as never)).rejects.toMatchObject({ code: "HOST_NOT_FOUND", statusCode: 404 });
  });

  it("[TC-PDTEAM-076] an operate share renames and ends that session; a view share may not", async () => {
    const operate = controller([session(S1, "operate")]);
    expect(await operate.mux.terminate(viewer, HOST, native(S1) as never)).toEqual({ ok: true });
    expect((await operate.mux.rename(viewer, HOST, { ...native(S1), name: "work" } as never)).name).toBe("work");
    const view = controller([session(S1, "view")]);
    await expect(view.mux.terminate(viewer, HOST, native(S1) as never)).rejects.toMatchObject({ code: "SHARE_LEVEL_TOO_LOW", statusCode: 403 });
  });

  it("[TC-PDTEAM-079] one shared session reaches no tmux command on its host; a whole-host share does, in the owner's scope", async () => {
    const one = controller([session(S1, "operate")]);
    await expect(one.mux.copyMode(viewer, HOST, { action: "enter", session: "main" } as never)).rejects.toMatchObject({ statusCode: 404 });
    await expect(one.mux.history(viewer, HOST, { backend: "tmux", session: "main" } as never)).rejects.toMatchObject({ statusCode: 404 });
    const whole = controller([{ target: { resourceType: "host", hostId: HOST }, level: "operate" }]);
    expect(await whole.mux.copyMode(viewer, HOST, { action: "enter", session: "main" } as never)).toEqual({ ok: true });
    expect(whole.scopes).toEqual(["personal:owner"]);
  });
});
