import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AgentDownstream, MuxSession, TerminalClientFrame } from "@pdmux/protocol";
import type { ShareLevel } from "@pdmux/protocol/shares";
import { API_KEY_PREFIX, AppException } from "@podosoft/podokit-contracts";
import { AgentRegistryService, type AgentSocket } from "../agents/agent-registry.service";
import { setAuditRecorder } from "../audit/audit-events";
import type { AuthSession } from "../auth/auth.service";
import { AccessService, type ShareTarget } from "../fleet/access";
import { fleetTeamReach } from "../pdmux/fleet-events";
import { PdmuxGateway } from "../pdmux/pdmux.gateway";
import type { PdmuxServices } from "../pdmux/pdmux.services";
import { ACCESS_RECHECK_MS } from "./access-watch";
import { ACCESS_ENDED_CLOSE } from "./terminal-access";
import { TerminalRelayService } from "./terminal-relay.service";
import { NO_SUCH_SESSION } from "./team-terminal";

/**
 * A pane opened through a share stays what its share allows while it is open: one session at that
 * session's level, unless the whole host is shared to operate. Also: a view pane names only what the host
 * reported, the person's own personal host opens while an organization is active, and with the switch off
 * the checks read no share.
 */

const HOST = "00000000-0000-4000-8000-0000000000a1";
const S1 = "00000000-0000-4000-8000-0000000000b1";
const S2 = "00000000-0000-4000-8000-0000000000b2";

class FakeAgent implements AgentSocket {
  readonly frames: AgentDownstream[] = [];
  send(data: string): void { this.frames.push(JSON.parse(data) as AgentDownstream); }
  close(): void { /* unused */ }
  terminal(): TerminalClientFrame[] { return this.frames.flatMap((frame) => (frame.type === "terminal" ? [frame.frame] : [])); }
}

class FakeSocket {
  readonly frames: Record<string, unknown>[] = [];
  closed: { code?: number; reason?: string } | null = null;
  send(data: string): void { this.frames.push(JSON.parse(data) as Record<string, unknown>); }
  close(code?: number, reason?: string): void { this.closed = { code, reason }; }
  terminate(): void { /* unused */ }
  ping(): void { /* unused */ }
}

interface Share { target: ShareTarget; level: ShareLevel }

const person = (id: string, activeOrganizationId: string | null = null): AuthSession =>
  ({ user: { id, name: id, email: `${id}@example.com`, role: "user" }, session: { activeOrganizationId } }) as unknown as AuthSession;
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

function setUp(shares: Share[], login: AuthSession = person("viewer")) {
  // `beatAt`: when the stored heartbeat arrived; unset reads as just now, after the connection began.
  const state = { shares, enabled: true, login, sessions: [] as MuxSession[], beatAt: undefined as number | undefined, version: "0.23.0", reads: { shares: 0, teams: 0, owners: 0, sessions: 0 } };
  const access = new AccessService({
    hostScope: async (id) => (id === HOST ? "personal:owner" : null),
    workflowScope: async () => null,
    // The host reports every session these tests share.
    reportsSession: async () => true,
    sharesOf: async (target) => {
      state.reads.shares += 1;
      return state.shares.filter((row) => JSON.stringify(row.target) === JSON.stringify(target)).map((row) => ({ ...row, teamId: "t1", homeScope: "personal:owner", ownerTeamMemberId: "tm-owner-t1" }));
    },
    teamMemberIds: async () => { state.reads.owners += 1; return new Map([["t1", "tm-owner-t1"]]); },
    memberships: () => ({ teams: async () => { state.reads.teams += 1; return [{ teamId: "t1", name: "t1", organizationId: "org-1", manager: false }]; } }),
    enabled: async () => state.enabled,
  });
  const registry = new AgentRegistryService();
  const relay = new TerminalRelayService(registry);
  relay.attach();
  const agent = new FakeAgent();
  registry.register(HOST, agent, "token-1");
  registry.noteWelcomed(HOST, agent);
  registry.setTerminalAbility(HOST, { nativeSessions: true, screenProtocol: 1 });
  const services = {
    database: { assertReady: (): void => undefined },
    auth: { session: async () => state.login },
    hosts: {
      get: async (scope: string, id: string) => {
        if (id === HOST && scope === "personal:owner") return { id: HOST, label: "owner-box", enabled: true, agentVersion: state.version };
        throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
      },
      heartbeatReceivedAt: () => state.beatAt ?? Date.now(),
      // The view carries what the host reported in its last heartbeat.
      getView: async (scope: string, id: string) => {
        if (id === HOST && scope === "personal:owner") return { id: HOST, label: "owner-box", sessions: state.sessions };
        throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
      },
    },
    fleetSettings: { resolve: async () => ({ terminalBufferBytes: 1 << 20 }) },
    terminalRelay: relay,
    agentRegistry: registry,
    access,
  } as unknown as PdmuxServices;
  const gateway = new PdmuxGateway(services, undefined, {
    access,
    sharedSessions: async (hostId) => {
      state.reads.sessions += 1;
      return state.shares.flatMap((row) => (row.target.resourceType === "session" && row.target.hostId === hostId ? [row.target.sessionKey] : []));
    },
  });
  // The key header makes the access watch ask `auth.session` for the login, as it does for a key.
  const upgrade = () => gateway.authorizeTerminal(new Request(`http://localhost/terminal/ws?hostId=${HOST}`, { headers: { "x-api-key": `${API_KEY_PREFIX}fake` } }));
  const connect = async (): Promise<{ socket: FakeSocket; send(frame: Record<string, unknown>): Promise<void> }> => {
    const socket = new FakeSocket();
    gateway.openTerminal(socket, await upgrade());
    return { socket, send: async (frame) => { gateway.terminalMessage(socket, JSON.stringify(frame)); await settle(); } };
  };
  const controls = (): string[] => agent.terminal().flatMap((frame) => (frame.type === "session-control" ? [`${frame.action}:${frame.sessionId}`] : []));
  return { state, agent, registry, relay, gateway, access, upgrade, connect, controls };
}

const hostShare = (level: ShareLevel): Share => ({ target: { resourceType: "host", hostId: HOST }, level });
const sessionShare = (key: string, level: ShareLevel): Share => ({ target: { resourceType: "session", hostId: HOST, sessionKey: key }, level });
const attach = (termId: string, sessionId: string, more: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: "open", termId, target: { kind: "session", backend: "native", sessionId, intent: "attach", cols: 100, rows: 30, ...more },
});
const tmux = (termId: string, tmuxId: string, session: string): Record<string, unknown> => ({
  type: "open", termId, target: { kind: "session", backend: "tmux", tmuxId, session, cols: 100, rows: 30 },
});
const errorsOf = (socket: FakeSocket): unknown[] => socket.frames.filter((frame) => frame.type === "error").map((frame) => frame.message);
const otherSession = (termId: string): Record<string, unknown>[] => [
  { type: "session-control", termId, action: "history", sessionId: S2 },
  { type: "session-control", termId, action: "rename", sessionId: S2, name: "x" },
  { type: "session-control", termId, action: "terminate", sessionId: S2 },
];

let restoreAudit = (): void => {};
beforeEach(() => { restoreAudit = setAuditRecorder({ record: async () => undefined, recordLater: () => undefined }); });
afterEach(() => restoreAudit());

describe("a pane of one session stays in that session", () => {
  it("[TC-PDTEAM-168] host at view and the session at operate: the pane types and controls that session only, and opens nothing new", async () => {
    const s = setUp([hostShare("view"), sessionShare(S1, "operate")]);
    const { send } = await s.connect();
    await send(attach("a", S1, { intent: "create" }));
    const open = s.agent.terminal().find((frame) => frame.type === "open");
    expect(open?.type === "open" && open.target).toMatchObject({ sessionId: S1, intent: "attach" });
    for (const frame of otherSession("a")) await send(frame);
    await send({ type: "input", termId: "a", data: "ls\r" });
    await send({ type: "session-control", termId: "a", action: "rename", sessionId: S1, name: "work" });
    expect(s.controls()).toEqual([`rename:${S1}`]);
    expect(s.agent.terminal().some((frame) => frame.type === "input")).toBe(true);
    s.gateway.close();
  });

  it("[TC-PDTEAM-168] the whole-host share taken back: the open pane keeps its session at that session's level and reaches no other", async () => {
    const s = setUp([hostShare("operate"), sessionShare(S1, "operate")]);
    const { socket, send } = await s.connect();
    await send(attach("a", S1));
    s.state.shares = [sessionShare(S1, "operate")];
    await s.gateway.recheckTerminals();
    expect(socket.closed).toBeNull();
    for (const frame of otherSession("a")) await send(frame);
    await send({ type: "session-control", termId: "a", action: "history", sessionId: S1 });
    expect(s.controls()).toEqual([`history:${S1}`]);
    s.gateway.close();
  });

  it("[TC-PDTEAM-168] the whole host lowered to view, the session at view: the pane reads only, and only its own session's history", async () => {
    const s = setUp([hostShare("operate"), sessionShare(S1, "view")]);
    const { send } = await s.connect();
    await send(attach("a", S1));
    s.state.shares = [hostShare("view"), sessionShare(S1, "view")];
    await s.gateway.recheckTerminals();
    for (const frame of otherSession("a")) await send(frame);
    await send({ type: "input", termId: "a", data: "ls\r" });
    await send({ type: "session-control", termId: "a", action: "history", sessionId: S1 });
    await send({ type: "session-control", termId: "a", action: "terminate", sessionId: S1 });
    expect(s.controls()).toEqual([`history:${S1}`]);
    expect(s.agent.terminal().some((frame) => frame.type === "input")).toBe(false);
    s.gateway.close();
  });

  it("[TC-PDTEAM-168] the whole host shared to operate still controls every session from one pane", async () => {
    const s = setUp([hostShare("operate")]);
    const { send } = await s.connect();
    await send(attach("a", S1));
    await send({ type: "session-control", termId: "a", action: "terminate", sessionId: S2 });
    expect(s.controls()).toEqual([`terminate:${S2}`]);
    s.gateway.close();
  });
});

describe("a view pane names only what the host reported", () => {
  it("[TC-PDTEAM-169] a tmux id the host did not report, or with another name, is refused and nothing reaches the agent", async () => {
    const s = setUp([hostShare("view")]);
    s.state.sessions = [{ name: "main", backend: "tmux", tmuxId: "$1", attached: 0, windows: 1 }];
    const { socket, send } = await s.connect();
    await send(tmux("a", "$9", "ghost"));
    await send(tmux("b", "$1", "other"));
    expect(s.agent.terminal()).toEqual([]);
    expect(errorsOf(socket)).toEqual([NO_SUCH_SESSION, NO_SUCH_SESSION]);
    await send(tmux("c", "$1", "main"));
    const opens = s.agent.terminal().filter((frame) => frame.type === "open");
    expect(opens).toHaveLength(1);
    expect(opens[0]?.type === "open" && opens[0].target).toMatchObject({ tmuxId: "$1", session: "main", passive: true });
    s.gateway.close();
  });
});

describe("the person's own personal host while an organization is active", () => {
  it("[TC-PDTEAM-172] with the switch on its terminal opens as their own; with it off it is the 404 of no host", async () => {
    const s = setUp([], person("owner", "org-1"));
    const context = await s.upgrade();
    expect(context.hostId).toBe(HOST);
    expect(context.team).toBeUndefined();
    expect(context.principal.scopeId).toBe("personal:owner");
    s.state.enabled = false;
    await expect(s.upgrade()).rejects.toMatchObject({ statusCode: 404 });
    s.gateway.close();
  });
});

describe("a pane on a host that went away and came back", () => {
  const RECONNECT = "TERMINAL_VIEW_RECONNECT";
  const MAIN: MuxSession = { name: "main", backend: "tmux", tmuxId: "$1", attached: 0, windows: 1 } as MuxSession;
  // The new agent says its version in its hello.
  const comeBack = (s: ReturnType<typeof setUp>, version = "0.23.0", gone: FakeAgent = s.agent): FakeAgent => {
    s.registry.unregister(HOST, gone);
    const next = new FakeAgent();
    s.registry.register(HOST, next, "token-2");
    s.registry.setTerminalAbility(HOST, { nativeSessions: true, screenProtocol: 1 }, version);
    s.registry.noteWelcomed(HOST, next);
    return next;
  };
  const opens = (agent: FakeAgent): TerminalClientFrame[] => agent.terminal().filter((frame) => frame.type === "open");

  it("[TC-PDTEAM-175] a view pane opens no tmux target from a report older than the host's connection, nor while the host is away", async () => {
    const s = setUp([hostShare("view")]);
    s.state.sessions = [MAIN];
    s.state.beatAt = 0;
    const { socket, send } = await s.connect();
    await send(tmux("a", "$1", "main"));
    expect(s.agent.terminal()).toEqual([]);
    s.state.beatAt = undefined;
    s.registry.unregister(HOST, s.agent);
    await send(tmux("b", "$1", "main"));
    expect(errorsOf(socket)).toEqual([RECONNECT, RECONNECT]);
    // Nothing waited for the host: it opens nothing when it is back.
    s.state.beatAt = 0;
    const next = comeBack(s);
    await settle();
    expect(next.terminal()).toEqual([]);
    // Its first report after it came back: the same session opens, passive.
    s.state.beatAt = undefined;
    await send(tmux("c", "$1", "main"));
    expect(opens(next).map((frame) => frame.type === "open" && frame.target)).toMatchObject([{ tmuxId: "$1", session: "main", passive: true }]);
    s.gateway.close();
  });

  it("[TC-PDTEAM-175] a waiting view pane is not opened again on its saved tmux target: it ends with the reconnect answer", async () => {
    const s = setUp([hostShare("view")]);
    s.state.sessions = [MAIN];
    const { socket, send } = await s.connect();
    await send(tmux("a", "$1", "main"));
    await send(attach("n", S1));
    expect(opens(s.agent)).toHaveLength(2);
    s.state.beatAt = 0;
    const next = comeBack(s);
    await settle();
    // The native pane attaches its session again, passive; it starts none.
    expect(opens(next).map((frame) => frame.type === "open" && frame.target)).toMatchObject([{ backend: "native", sessionId: S1, intent: "attach", passive: true }]);
    expect(errorsOf(socket)).toEqual([RECONNECT]);
    expect(socket.frames.filter((frame) => frame.type === "exit").map((frame) => frame.termId)).toEqual(["a"]);
    s.gateway.close();
  });

  const ENDED = "TERMINAL_ACCESS_ENDED";
  const NEWER = "TERMINAL_VIEW_UNSUPPORTED";
  const shell = (termId: string): Record<string, unknown> => ({ type: "open", termId, target: { kind: "shell", cols: 100, rows: 30 } });
  const paneErrors = (socket: FakeSocket): unknown[] => socket.frames.filter((frame) => frame.type === "error").map((frame) => [frame.termId, frame.message]);

  it("[TC-PDTEAM-184] a shell opened at host operate ends when the host goes down to view, and the agent's restart starts no shell", async () => {
    const s = setUp([hostShare("operate")]);
    const { socket, send } = await s.connect();
    await send(shell("a"));
    expect(opens(s.agent)).toHaveLength(1);
    s.state.shares = [hostShare("view")];
    await s.gateway.recheckTerminals();
    expect(paneErrors(socket)).toEqual([["a", ENDED]]);
    expect(s.agent.terminal().filter((frame) => frame.type === "close")).toHaveLength(1);
    const next = comeBack(s);
    await settle();
    expect(next.terminal()).toEqual([]);
    s.gateway.close();
  });

  it("[TC-PDTEAM-184] gone down to view, a native pane reads on and attaches again; a tmux pane the host did not report ends", async () => {
    const s = setUp([hostShare("operate")]);
    s.state.sessions = [MAIN];
    const { socket, send } = await s.connect();
    await send({ type: "open", termId: "n", target: { kind: "session", backend: "native", sessionId: S1, intent: "create", cols: 100, rows: 30 } });
    await send(tmux("t", "$1", "main"));
    await send(tmux("g", "$9", "gone"));
    expect(opens(s.agent)).toHaveLength(3);
    s.state.shares = [hostShare("view")];
    await s.gateway.recheckTerminals();
    expect(paneErrors(socket)).toEqual([["g", ENDED]]);
    expect(socket.frames.filter((frame) => frame.type === "access").map((frame) => frame.termId)).toEqual(["n", "t"]);
    // Asked only as it goes down: a later check while the host's report is stale ends nothing.
    s.state.beatAt = 0;
    await s.gateway.recheckTerminals();
    expect(paneErrors(socket)).toEqual([["g", ENDED]]);
    const next = comeBack(s);
    await settle();
    expect(opens(next).map((frame) => frame.type === "open" && frame.target)).toMatchObject([{ backend: "native", sessionId: S1, intent: "attach", passive: true }]);
    expect(paneErrors(socket)).toEqual([["g", ENDED], ["t", RECONNECT]]);
    s.gateway.close();
  });

  it("[TC-PDTEAM-184] a waiting view pane that names no session it attaches is ended when its agent comes back, not opened", async () => {
    const s = setUp([hostShare("operate")]);
    const { socket, send } = await s.connect();
    await send(shell("a"));
    // Read-only from before the check that ends it: the agent's restart must still start no shell for it.
    const connectionId = String(opens(s.agent)[0]?.termId).split(":")[0] ?? "";
    s.relay.narrowPane(connectionId, "a", { readOnly: true, sessionId: "", via: { teamId: "t1", level: "view", homeScope: "personal:owner" } });
    const next = comeBack(s);
    await settle();
    expect(opens(next)).toEqual([]);
    expect(paneErrors(socket)).toEqual([["a", ENDED]]);
    s.gateway.close();
  });

  it("[TC-PDTEAM-185] a view pane is decided by the agent connected when it opens and when it opens again, not when the terminal connected", async () => {
    const s = setUp([hostShare("view")]);
    // The stored version is an older agent's; the agent connected now said a newer one.
    s.state.version = "0.1.40";
    const { socket, send } = await s.connect();
    s.registry.setTerminalAbility(HOST, { nativeSessions: true, screenProtocol: 1 }, "0.23.0");
    await send(attach("a", S1));
    expect(opens(s.agent).map((frame) => frame.type === "open" && frame.target)).toMatchObject([{ sessionId: S1, passive: true }]);
    // An older agent replaces it: the waiting view pane is not opened on it, and a new one is refused.
    const older = comeBack(s, "0.1.40");
    await settle();
    await send(attach("b", S1));
    expect(opens(older)).toEqual([]);
    expect(paneErrors(socket)).toEqual([["a", NEWER], ["b", NEWER]]);
    // A newer agent again: a view pane opens.
    const newer = comeBack(s, "0.23.0", older);
    await settle();
    await send(attach("c", S1));
    expect(opens(newer).map((frame) => frame.type === "open" && frame.termId)).toEqual([expect.stringContaining(":c")]);
    // A new agent that has not said hello yet: the view pane waits for its version, then opens.
    s.registry.unregister(HOST, newer);
    const quiet = new FakeAgent();
    s.registry.register(HOST, quiet, "token-3");
    s.registry.noteWelcomed(HOST, quiet);
    await settle();
    expect([opens(quiet), paneErrors(socket).length]).toEqual([[], 2]);
    s.registry.setTerminalAbility(HOST, { nativeSessions: true, screenProtocol: 1 }, "0.23.0");
    await settle();
    expect(opens(quiet).map((frame) => frame.type === "open" && frame.target)).toMatchObject([{ sessionId: S1, intent: "attach", passive: true }]);
    s.gateway.close();
  });
});

describe("the person's own personal terminal while an organization is active", () => {
  it("[TC-PDTEAM-177] turning the switch off ends it at the next check, which comes within 5 seconds", async () => {
    const s = setUp([], person("owner", "org-1"));
    const { socket, send } = await s.connect();
    await send(attach("a", S1));
    await s.gateway.recheckTerminals();
    expect(socket.closed).toBeNull();
    s.state.enabled = false;
    await s.gateway.recheckTerminals();
    expect(socket.closed?.code).toBe(ACCESS_ENDED_CLOSE);
    expect(ACCESS_RECHECK_MS).toBeLessThanOrEqual(5_000);
    s.gateway.close();
  });
});

describe("a pane whose share ended", () => {
  it("[TC-PDTEAM-182] ends with the access-ended answer, not the one of a session that is gone", async () => {
    const s = setUp([hostShare("view"), sessionShare(S2, "operate")]);
    const { socket, send } = await s.connect();
    await send(attach("a", S1));
    expect(s.agent.terminal().filter((frame) => frame.type === "open")).toHaveLength(1);
    s.state.shares = [sessionShare(S2, "operate")];
    await s.gateway.recheckTerminals();
    expect(errorsOf(socket)).toEqual(["TERMINAL_ACCESS_ENDED"]);
    expect(socket.closed).toBeNull();
    s.gateway.close();
  });

  it("[TC-PDTEAM-182] the last share taken back: each pane is told its access ended before the terminal closes", async () => {
    const s = setUp([sessionShare(S1, "view")]);
    const { socket, send } = await s.connect();
    await send(attach("a", S1));
    expect(s.agent.terminal().filter((frame) => frame.type === "open")).toHaveLength(1);
    s.state.shares = [];
    await s.gateway.recheckTerminals();
    // The pane's own answer, so the page says the access ended, not that the login did (the close alone says that).
    expect(errorsOf(socket)).toEqual(["TERMINAL_ACCESS_ENDED"]);
    expect(socket.frames.filter((frame) => frame.type === "exit").map((frame) => frame.termId)).toEqual(["a"]);
    expect(socket.closed?.code).toBe(ACCESS_ENDED_CLOSE);
    // The session goes on: the agent is told once to close this viewer's pane.
    expect(s.agent.terminal().filter((frame) => frame.type === "close")).toHaveLength(1);
    s.gateway.close();
  });
});

describe("with the switch off nothing reads the shares", () => {
  it("[TC-PDTEAM-173] the terminal check ends a shared terminal without reading a share or a team", async () => {
    const s = setUp([hostShare("operate"), sessionShare(S1, "operate")]);
    const { socket, send } = await s.connect();
    await send(attach("a", S1));
    s.state.enabled = false;
    s.state.reads = { shares: 0, teams: 0, owners: 0, sessions: 0 };
    await s.gateway.recheckTerminals();
    expect(socket.closed?.code).toBe(ACCESS_ENDED_CLOSE);
    expect(s.state.reads).toEqual({ shares: 0, teams: 0, owners: 0, sessions: 0 });
    s.gateway.close();
  });

  it("[TC-PDTEAM-173] the event stream's check asks for no shared host", async () => {
    const s = setUp([hostShare("view")]);
    let candidates = 0;
    const reach = fleetTeamReach(s.access, async () => { candidates += 1; return [HOST]; });
    expect(await reach.hosts(person("viewer"))).toEqual([HOST]);
    s.state.enabled = false;
    candidates = 0;
    s.state.reads = { shares: 0, teams: 0, owners: 0, sessions: 0 };
    expect(await reach.hosts(person("viewer"))).toEqual([]);
    expect(candidates).toBe(0);
    expect(s.state.reads).toEqual({ shares: 0, teams: 0, owners: 0, sessions: 0 });
  });
});

describe("a pane that goes read-only is told so", () => {
  const accessFrames = (socket: { frames: Record<string, unknown>[] }): Record<string, unknown>[] => socket.frames.filter((frame) => frame.type === "access");

  it("[TC-PDTEAM-181] operate lowered to view: the check sends the pane's access frame at once, and only once", async () => {
    const s = setUp([hostShare("operate")]);
    const { socket, send } = await s.connect();
    await send(attach("a", S1));
    expect(accessFrames(socket)).toEqual([]);
    s.state.shares = [hostShare("view")];
    await s.gateway.recheckTerminals();
    expect(accessFrames(socket)).toEqual([{ type: "access", termId: "a", readOnly: true }]);
    await s.gateway.recheckTerminals();
    expect(accessFrames(socket)).toHaveLength(1);
    expect(socket.closed).toBeNull();
    s.gateway.close();
  });

  it("[TC-PDTEAM-181] a pane already read-only that only narrows to its own session is sent no second access frame", () => {
    const registry = new AgentRegistryService();
    const relay = new TerminalRelayService(registry);
    relay.attach();
    registry.register(HOST, new FakeAgent(), "token-1");
    registry.setTerminalAbility(HOST, { nativeSessions: true, screenProtocol: 1 });
    const socket = Object.assign(new FakeSocket(), { bufferedAmount: 0 });
    const id = relay.openConnection({ socket, hostId: HOST, hostLabel: "owner-box", principal: { userId: "member", userName: null, userEmail: null, scopeId: "personal:owner" }, bufferBytes: 1 << 20, team: true });
    const via = { teamId: "t1", level: "view" as const, homeScope: "personal:owner" };
    relay.handleClientFrame(id, attach("a", S1), { readOnly: true, sessionId: null, via });
    relay.narrowPane(id, "a", { readOnly: true, sessionId: S1, via });
    expect(accessFrames(socket)).toEqual([]);
    relay.detach();
  });

  it("[TC-PDTEAM-181] a pane that keeps operate and only stops reaching other sessions is sent no access frame", async () => {
    const s = setUp([hostShare("operate"), sessionShare(S1, "operate")]);
    const { socket, send } = await s.connect();
    await send(attach("a", S1));
    s.state.shares = [sessionShare(S1, "operate")];
    await s.gateway.recheckTerminals();
    expect(accessFrames(socket)).toEqual([]);
    s.gateway.close();
  });
});
