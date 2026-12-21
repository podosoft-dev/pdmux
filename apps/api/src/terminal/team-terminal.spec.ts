import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import type { AgentDownstream, MuxSession, TerminalClientFrame } from "@pdmux/protocol";
import type { ShareLevel } from "@pdmux/protocol/shares";
import { API_KEY_PREFIX, AppException } from "@podosoft/podokit-contracts";
import { AgentRegistryService, type AgentSocket } from "../agents/agent-registry.service";
import { setAuditRecorder } from "../audit/audit-events";
import type { AuthSession } from "../auth/auth.service";
import { AccessService, type ShareTarget } from "../fleet/access";
import { PdmuxGateway, type TerminalAcceptContext } from "../pdmux/pdmux.gateway";
import type { PdmuxServices } from "../pdmux/pdmux.services";
import { ACCESS_RECHECK_MS } from "./access-watch";
import { ACCESS_ENDED_CLOSE } from "./terminal-access";
import { TerminalRelayService } from "./terminal-relay.service";
import { knowsPassive, NO_SUCH_SESSION, VIEW_NEEDS_NEWER_AGENT } from "./team-terminal";

/** Terminals reached through team shares, on the real gateway, relay and access decision over fake rows. */

const HOST = "00000000-0000-4000-8000-0000000000a1";
/** The version the Go agent of this tree reports in its hello (`agent/internal/cli/version.go`). */
const CURRENT_AGENT = /AgentVersion = "([^"]+)"/.exec(readFileSync(join(__dirname, "../../../../agent/internal/cli/version.go"), "utf8"))?.[1] ?? "";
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

interface Share { target: ShareTarget; teamId: string; level: ShareLevel }

const person = (id: string): AuthSession => ({ user: { id, name: id, email: `${id}@example.com`, role: "user" }, session: {} }) as unknown as AuthSession;
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));
/** Lets every promise a fake clock's callback started settle, without moving the clock. */
const drain = async (): Promise<void> => { for (let index = 0; index < 300; index += 1) await Promise.resolve(); };

function setUp(options: { shares: Share[]; agentVersion?: string | null }) {
  const state = {
    shares: options.shares,
    teams: { owner: ["t1", "t2"], viewer: ["t1"], other: ["t2"] } as Record<string, string[]>,
    enabled: true,
    hostScope: "personal:owner",
    /** What the login behind the terminal is now; a throw is a refusal. */
    login: (): AuthSession | null => person("viewer"),
    /** What the agent connected now reported running: a view pane attaches only these (`decideOpen`). */
    reported: [S1, S2].map((sessionId) => ({ name: sessionId.slice(-2), backend: "native", sessionId, attached: 0, windows: 1 })) as MuxSession[],
  };
  const access = new AccessService({
    hostScope: async (id) => (id === HOST ? state.hostScope : null),
    workflowScope: async () => null,
    // The host reports every session these tests share.
    reportsSession: async () => true,
    sharesOf: async (target) => state.shares.filter((row) => JSON.stringify(row.target) === JSON.stringify(target)).map((row) => ({ ...row, homeScope: "personal:owner", ownerTeamMemberId: `tm-owner-${row.teamId}` })),
    // PodoKit's `teamMember.id` of each membership: a share holds while its owner keeps the one it was made from.
    teamMemberIds: async (userId) => new Map((state.teams[userId] ?? []).map((teamId) => [teamId, `tm-${userId}-${teamId}`])),
    memberships: () => ({ teams: async (userId: string) => (state.teams[userId] ?? []).map((teamId) => ({ teamId, name: teamId, organizationId: "org-1", manager: false })) }),
    enabled: async () => state.enabled,
  });
  const registry = new AgentRegistryService();
  const relay = new TerminalRelayService(registry);
  relay.attach();
  const agent = new FakeAgent();
  registry.register(HOST, agent, "token-1");
  registry.noteWelcomed(HOST, agent);
  registry.setTerminalAbility(HOST, { nativeSessions: true, screenProtocol: 1 });
  const host = { id: HOST, label: "owner-box", enabled: true, agentVersion: options.agentVersion === undefined ? CURRENT_AGENT : options.agentVersion };
  const services = {
    database: { assertReady: (): void => undefined },
    auth: { session: async () => state.login() },
    hosts: {
      get: async (scope: string, id: string) => {
        if (id === HOST && scope === state.hostScope) return host;
        throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
      },
      // Its report arrived after the agent connected now.
      heartbeatReceivedAt: () => Date.now(),
      getView: async (scope: string, id: string) => {
        if (id === HOST && scope === state.hostScope) return { ...host, sessions: state.reported };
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
    sharedSessions: async (hostId) => state.shares.flatMap((row) => (row.target.resourceType === "session" && row.target.hostId === hostId ? [row.target.sessionKey] : [])),
  });
  // The key header makes the access watch ask `auth.session` for the login, as it does for a key.
  const upgrade = (): Promise<TerminalAcceptContext> => gateway.authorizeTerminal(new Request(`http://localhost/terminal/ws?hostId=${HOST}`, { headers: { "x-api-key": `${API_KEY_PREFIX}fake` } }));
  const connect = async (): Promise<{ socket: FakeSocket; send(frame: Record<string, unknown>): Promise<void> }> => {
    const socket = new FakeSocket();
    gateway.openTerminal(socket, await upgrade());
    return { socket, send: async (frame) => { gateway.terminalMessage(socket, JSON.stringify(frame)); await settle(); } };
  };
  return { state, relay, agent, gateway, upgrade, connect };
}

const sessionShare = (sessionKey: string, level: ShareLevel, teamId = "t1"): Share => ({ target: { resourceType: "session", hostId: HOST, sessionKey }, teamId, level });
const hostShare = (level: ShareLevel, teamId = "t1"): Share => ({ target: { resourceType: "host", hostId: HOST }, teamId, level });
const attach = (termId: string, sessionId: string, more: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: "open", termId, target: { kind: "session", backend: "native", sessionId, intent: "attach", cols: 100, rows: 30, ...more },
});
const errorsOf = (socket: FakeSocket): unknown[] => socket.frames.filter((frame) => frame.type === "error").map((frame) => frame.message);

let restoreAudit = (): void => {};
beforeEach(() => { restoreAudit = setAuditRecorder({ record: async () => undefined, recordLater: () => undefined }); });
afterEach(() => restoreAudit());

describe("one shared native session", () => {
  it("[TC-PDTEAM-075] a view share reaches that one session, read only, and nothing else", async () => {
    const { agent, connect } = setUp({ shares: [sessionShare(S1, "view")] });
    const { socket, send } = await connect();
    await send(attach("a", S1));
    await send(attach("b", S2));
    const opens = agent.terminal().filter((frame) => frame.type === "open");
    expect(opens).toHaveLength(1);
    expect(opens[0]?.type === "open" && opens[0].target).toMatchObject({ sessionId: S1, intent: "attach", passive: true });
    expect(errorsOf(socket)).toEqual([NO_SUCH_SESSION]);
  });

  it("[TC-PDTEAM-076] an operate share types, renames and ends that session", async () => {
    const { agent, connect } = setUp({ shares: [sessionShare(S1, "operate")] });
    const { send } = await connect();
    await send(attach("a", S1));
    await send({ type: "input", termId: "a", data: "ls\r" });
    await send({ type: "session-control", termId: "a", action: "rename", sessionId: S1, name: "work" });
    await send({ type: "session-control", termId: "a", action: "terminate", sessionId: S1 });
    expect(agent.terminal().map((frame) => frame.type)).toEqual(["open", "input", "session-control", "session-control"]);
  });

  it("[TC-PDTEAM-077] another session of the host is not there: not opened, not named from the shared pane", async () => {
    const { agent, connect } = setUp({ shares: [sessionShare(S1, "operate")] });
    const { socket, send } = await connect();
    await send(attach("a", S1));
    await send({ type: "session-control", termId: "a", action: "history", sessionId: S2 });
    await send({ type: "session-control", termId: "a", action: "terminate", sessionId: S2 });
    await send(attach("b", S2));
    expect(agent.terminal().map((frame) => frame.type)).toEqual(["open"]);
    expect(errorsOf(socket)).toEqual([NO_SUCH_SESSION]);
  });

  it("[TC-PDTEAM-078] it opens no new terminal: no shell, no new session, no tmux", async () => {
    const { agent, connect } = setUp({ shares: [sessionShare(S1, "operate")] });
    const { socket, send } = await connect();
    await send({ type: "open", termId: "a", target: { kind: "shell", cols: 80, rows: 24 } });
    await send({ type: "open", termId: "b", target: { kind: "session", backend: "native", intent: "create", session: "new", cols: 80, rows: 24 } });
    await send({ type: "open", termId: "c", target: { kind: "session", backend: "tmux", tmuxId: "$1", cols: 80, rows: 24 } });
    // A shell that names the shared session is still a new shell.
    await send({ type: "open", termId: "e", target: { kind: "shell", backend: "native", sessionId: S1, cols: 80, rows: 24 } });
    await send(attach("d", S1, { intent: "create" }));
    const opens = agent.terminal();
    expect(opens).toHaveLength(1);
    expect(opens[0]?.type === "open" && opens[0].target.intent).toBe("attach");
    expect(errorsOf(socket)).toEqual([NO_SUCH_SESSION, NO_SUCH_SESSION, NO_SUCH_SESSION, NO_SUCH_SESSION]);
  });

  it("[TC-PDTEAM-078] the relay opens nothing on a shared connection that the gateway did not decide", () => {
    const { relay, agent } = setUp({ shares: [hostShare("operate")] });
    const socket = new FakeSocket();
    const id = relay.openConnection({
      socket: { send: (data) => socket.send(data), close: () => undefined, bufferedAmount: 0 },
      hostId: HOST, hostLabel: "owner-box", bufferBytes: 1 << 20, team: true,
      principal: { userId: "viewer", userName: null, userEmail: null, scopeId: "personal:viewer" },
    });
    relay.handleClientFrame(id, { type: "open", termId: "a", target: { kind: "shell", cols: 80, rows: 24 } });
    expect(agent.frames).toHaveLength(0);
    expect(errorsOf(socket)).toEqual([NO_SUCH_SESSION]);
  });

  it("[TC-PDTEAM-082] a new session of the same name is not shared: only the id is", async () => {
    const { agent, connect } = setUp({ shares: [sessionShare(S1, "operate")] });
    const { send } = await connect();
    await send({ type: "open", termId: "a", target: { kind: "session", backend: "native", session: "main", intent: "ensure", cols: 80, rows: 24 } });
    await send(attach("b", S2, { session: "main" }));
    expect(agent.terminal()).toHaveLength(0);
  });

  it("[TC-PDTEAM-083] the share goes on when the agent comes back while the session lives", async () => {
    const { agent, relay, connect } = setUp({ shares: [sessionShare(S1, "view")] });
    const { socket, send } = await connect();
    await send(attach("a", S1));
    const registry = (relay as unknown as { registry: AgentRegistryService }).registry;
    registry.unregister(HOST, agent);
    const back = new FakeAgent();
    registry.register(HOST, back, "token-1");
    registry.noteWelcomed(HOST, back);
    // Its hello says its version: a view pane opens again only on an agent that keeps it passive.
    registry.setTerminalAbility(HOST, { nativeSessions: true, screenProtocol: 1 }, CURRENT_AGENT);
    // The held view pane is not attached by id again (after a host restart that restores the session): it is told to
    // ask again, and the browser does once the agent reported the session running. The terminal stays open.
    expect(back.terminal()).toEqual([]);
    expect(errorsOf(socket)).toEqual(["TERMINAL_VIEW_RECONNECT"]);
    expect(socket.closed).toBeNull();
    await send(attach("a", S1));
    const reopened = back.terminal();
    expect(reopened).toHaveLength(1);
    expect(reopened[0]?.type === "open" && reopened[0].target).toMatchObject({ sessionId: S1, passive: true });
  });

  it("[TC-PDTEAM-085] one host shared to one team by a session and to another whole: each team gets its own share", async () => {
    const shares = [sessionShare(S1, "operate", "t1"), hostShare("view", "t2")];
    const viewer = setUp({ shares });
    const mine = await viewer.connect();
    await mine.send(attach("a", S1));
    await mine.send({ type: "input", termId: "a", data: "x" });
    await mine.send(attach("b", S2));
    expect(viewer.agent.terminal().map((frame) => frame.type)).toEqual(["open", "input"]);
    const other = setUp({ shares });
    other.state.login = () => person("other");
    other.state.teams = { owner: ["t1", "t2"], other: ["t2"] };
    const theirs = await other.connect();
    await theirs.send(attach("a", S2));
    await theirs.send({ type: "input", termId: "a", data: "x" });
    expect(other.agent.terminal().map((frame) => frame.type)).toEqual(["open"]);
  });

  it("[TC-PDTEAM-073] the phone app opens no shared terminal, whole host or one session: the same 404 as no host", async () => {
    for (const shares of [[hostShare("operate")], [sessionShare(S1, "operate")]]) {
      const { state, agent, upgrade } = setUp({ shares });
      state.login = () => ({ ...person("viewer"), session: { clientApp: "pdmux-ios" } }) as unknown as AuthSession;
      expect(upgrade()).rejects.toMatchObject({ statusCode: 404, message: "host not found" });
      await settle();
      expect(agent.frames).toHaveLength(0);
    }
  });

  it("[TC-PDTEAM-003] with the switch off an operate share opens nothing: the same 404 as no host", async () => {
    const { state, agent, upgrade } = setUp({ shares: [hostShare("operate")] });
    state.enabled = false;
    expect(upgrade()).rejects.toMatchObject({ statusCode: 404, message: "host not found" });
    await settle();
    expect(agent.frames).toHaveLength(0);
  });
});

describe("a view share reads only", () => {
  it("[TC-PDTEAM-086] its output arrives as it is written", async () => {
    const { relay, connect } = setUp({ shares: [hostShare("view")] });
    const { socket, send } = await connect();
    await send(attach("a", S1));
    const agentTermId = (relay as unknown as { connections: Map<string, unknown> }).connections.keys().next().value as string;
    relay.handleAgentFrame(HOST, { type: "output", termId: `${agentTermId}:a`, data: "hello", dropped: 0 });
    expect(socket.frames).toContainEqual({ type: "output", termId: "a", data: "hello", dropped: 0 });
  });

  it("[TC-PDTEAM-087][TC-PDTEAM-088][TC-PDTEAM-089][TC-PDTEAM-090] typing, pasting, resizing and mouse reports never reach the agent", async () => {
    const { agent, connect } = setUp({ shares: [hostShare("view")] });
    const { socket, send } = await connect();
    await send(attach("a", S1));
    await send({ type: "input", termId: "a", data: "rm -rf ~\r" });
    await send({ type: "input", termId: "a", data: `\u001b[200~${"x".repeat(64_000)}\u001b[201~` });
    await send({ type: "resize", termId: "a", cols: 40, rows: 10 });
    await send({ type: "resize", termId: "a", cols: 40, rows: 10, take: true });
    await send({ type: "input", termId: "a", data: "\u001b[<0;10;5M" });
    await send({ type: "input", termId: "a", data: "\u001b[<64;10;5M", source: "wheel" });
    await send({ type: "session-control", termId: "a", action: "terminate", sessionId: S1 });
    await send({ type: "session-control", termId: "a", action: "history", sessionId: S1 });
    await send({ type: "viewport", termId: "a", x: 0, y: 0, follow: true, history: 0 });
    expect(agent.terminal().map((frame) => frame.type)).toEqual(["open", "session-control", "viewport"]);
    expect(socket.closed).toBeNull();
  });

  it("[TC-PDTERM-280] a mouse report sent as numbers passes the check a click sent as text passes, and no other", async () => {
    const report = { type: "mouse", termId: "a", button: 0, x: 223, y: 5 };
    for (const [level, reaches] of [["view", ["open"]], ["operate", ["open", "mouse"]]] as const) {
      const { agent, connect } = setUp({ shares: [hostShare(level)] });
      const { socket, send } = await connect();
      await send(attach("a", S1));
      await send(report);
      await send({ ...report, x: 224 });
      expect(agent.terminal().map((frame) => frame.type)).toEqual([...reaches]);
      if (level === "operate") expect(agent.terminal()[1]).toMatchObject({ button: 0, x: 223, y: 5 });
      expect(socket.closed).toBeNull();
    }
  });

  it("[TC-PDTERM-282] the browser is told that a pane takes mouse reports only where the agent says so", async () => {
    const { relay, connect } = setUp({ shares: [hostShare("operate")] });
    const { socket, send } = await connect();
    await send(attach("a", S1));
    const connectionId = (relay as unknown as { connections: Map<string, unknown> }).connections.keys().next().value as string;
    relay.handleAgentFrame(HOST, { type: "ready", termId: `${connectionId}:a`, pid: 1, backend: "native", sessionId: S1 });
    relay.handleAgentFrame(HOST, { type: "ready", termId: `${connectionId}:a`, pid: 1, backend: "native", sessionId: S1, mouse: true });
    expect(socket.frames.filter((frame) => frame.type === "ready").map((frame) => frame.mouse)).toEqual([undefined, true]);
  });

  it("[TC-PDTEAM-091] the agent opens it passive whatever the browser says", async () => {
    const { agent, connect } = setUp({ shares: [hostShare("view")] });
    const { send } = await connect();
    await send(attach("a", S1, { passive: false }));
    const open = agent.terminal()[0];
    expect(open?.type === "open" && open.target.passive).toBe(true);
  });

  it.each([["0.1.48"], ["0.1.47"], [null], ["not-a-version"]])("[TC-PDTEAM-092] on an agent from before passive (%p) nothing is sent, not even the open's size", async (agentVersion) => {
    const { agent, connect } = setUp({ shares: [hostShare("view")], agentVersion });
    const { socket, send } = await connect();
    await send(attach("a", S1));
    await send({ type: "resize", termId: "a", cols: 40, rows: 10 });
    expect(agent.frames).toHaveLength(0);
    expect(errorsOf(socket)).toContain(VIEW_NEEDS_NEWER_AGENT);
  });

  it("[TC-PDTEAM-092] the passive release and later ones count as knowing it", () => {
    expect([knowsPassive("0.1.49"), knowsPassive("0.1.51"), knowsPassive("0.2.0"), knowsPassive("0.1.48"), knowsPassive(undefined)]).toEqual([true, true, true, false, false]);
  });

  it("[TC-PDTEAM-179] the agent built from this tree knows passive, so a view pane opens on it", async () => {
    expect(CURRENT_AGENT).toMatch(/^\d+\.\d+\.\d+$/);
    expect(knowsPassive(CURRENT_AGENT)).toBe(true);
    const { agent, connect } = setUp({ shares: [hostShare("view")], agentVersion: CURRENT_AGENT });
    const { socket, send } = await connect();
    await send(attach("a", S1));
    expect(errorsOf(socket)).not.toContain(VIEW_NEEDS_NEWER_AGENT);
    expect(agent.terminal()[0]).toMatchObject({ type: "open", target: { passive: true } });
  });

  it("[TC-PDTEAM-093] an operate share types and resizes as today, and is not made passive", async () => {
    const { agent, connect } = setUp({ shares: [hostShare("operate")], agentVersion: "0.22.0" });
    const { send } = await connect();
    await send({ type: "open", termId: "a", target: { kind: "shell", cols: 80, rows: 24 } });
    await send({ type: "input", termId: "a", data: "ls\r" });
    await send({ type: "resize", termId: "a", cols: 100, rows: 30 });
    const frames = agent.terminal();
    expect(frames.map((frame) => frame.type)).toEqual(["open", "input", "resize"]);
    expect(frames[0]?.type === "open" && frames[0].target.passive).toBeUndefined();
  });

  it("[TC-PDTEAM-094] taken down from operate to view, an open pane stops typing at the next check", async () => {
    const { state, agent, gateway, connect } = setUp({ shares: [hostShare("operate")] });
    const { socket, send } = await connect();
    await send(attach("a", S1));
    state.shares = [hostShare("view")];
    await gateway.recheckTerminals();
    await send({ type: "input", termId: "a", data: "x" });
    await send({ type: "resize", termId: "a", cols: 40, rows: 10 });
    expect(agent.terminal().map((frame) => frame.type)).toEqual(["open"]);
    expect(socket.closed).toBeNull();
  });
});

describe("a shared terminal when the access ends", () => {
  const triggers: [string, (state: ReturnType<typeof setUp>["state"]) => void][] = [
    ["the share is taken back", (state) => { state.shares = []; }],
    ["the person leaves the team", (state) => { state.teams.viewer = []; }],
    ["the person leaves the organization (and with it its teams)", (state) => { state.teams.viewer = []; }],
    ["the team is deleted", (state) => { state.teams = { owner: ["t2"], viewer: [] }; }],
    ["the person signs out", (state) => { state.login = () => null; }],
    ["the person is banned", (state) => { state.login = () => { throw new AppException("UNAUTHORIZED", "Banned", 401); }; }],
    ["the host moves to another scope", (state) => { state.hostScope = "org-1"; }],
    ["the sharing switch is turned off", (state) => { state.enabled = false; }],
  ];

  /** The trigger named `name` ends an open shared terminal at the next check, and it does not open again. */
  async function endsAtNextCheck(name: string): Promise<void> {
    const end = triggers.find(([trigger]) => trigger === name)?.[1];
    if (!end) throw new Error(`No trigger ${name}`);
    const setup = setUp({ shares: [hostShare("operate"), sessionShare(S1, "operate")] });
    const { socket, send } = await setup.connect();
    await send(attach("a", S1));
    end(setup.state);
    // No membership event: the bus may be down. The periodic check is this same call.
    await setup.gateway.recheckTerminals();
    expect(socket.closed).toEqual({ code: ACCESS_ENDED_CLOSE, reason: "access ended" });
    expect(setup.agent.terminal().map((frame) => frame.type)).toEqual(["open", "close"]);
    await expect(setup.upgrade()).rejects.toBeDefined();
  }

  it("[TC-PDTEAM-097] the share is taken back: the terminal ends with the access code at the next check, and does not open again", () => endsAtNextCheck("the share is taken back"));
  it("[TC-PDTEAM-098] the person leaves the team: the terminal ends with the access code at the next check, and does not open again", () => endsAtNextCheck("the person leaves the team"));
  it("[TC-PDTEAM-099] the person leaves the organization (and with it its teams): the terminal ends with the access code at the next check, and does not open again", () => endsAtNextCheck("the person leaves the organization (and with it its teams)"));
  it("[TC-PDTEAM-100] the team is deleted: the terminal ends with the access code at the next check, and does not open again", () => endsAtNextCheck("the team is deleted"));
  it("[TC-PDTEAM-101] the person signs out: the terminal ends with the access code at the next check, and does not open again", () => endsAtNextCheck("the person signs out"));
  it("[TC-PDTEAM-102] the person is banned: the terminal ends with the access code at the next check, and does not open again", () => endsAtNextCheck("the person is banned"));
  it("[TC-PDTEAM-103] the host moves to another scope: the terminal ends with the access code at the next check, and does not open again", () => endsAtNextCheck("the host moves to another scope"));
  it("[TC-PDTEAM-009] the sharing switch is turned off: the terminal ends with the access code at the next check, and does not open again", () => endsAtNextCheck("the sharing switch is turned off"));

  it.each(triggers)("[TC-PDTEAM-104][TC-PDTEAM-105] %s: on a fake clock, the interval alone ends it within one interval", async (_name, end) => {
    const setup = setUp({ shares: [hostShare("operate"), sessionShare(S1, "operate")] });
    const { socket, send } = await setup.connect();
    await send(attach("a", S1));
    jest.useFakeTimers();
    try {
      setup.gateway.start();
      end(setup.state);
      jest.advanceTimersByTime(ACCESS_RECHECK_MS - 1);
      await drain();
      expect(socket.closed).toBeNull();
      jest.advanceTimersByTime(1);
      await drain();
      expect(socket.closed).toEqual({ code: ACCESS_ENDED_CLOSE, reason: "access ended" });
      expect(ACCESS_RECHECK_MS).toBeLessThan(5_000);
    } finally {
      setup.gateway.close();
      jest.useRealTimers();
    }
  });

  it("[TC-PDTEAM-107] a person who still has it some other way keeps it", async () => {
    const setup = setUp({ shares: [hostShare("operate", "t1"), hostShare("view", "t2")] });
    setup.state.teams.viewer = ["t1", "t2"];
    const { socket, send } = await setup.connect();
    await send(attach("a", S1));
    setup.state.shares = [hostShare("view", "t2")];
    await setup.gateway.recheckTerminals();
    expect(socket.closed).toBeNull();
    await send({ type: "input", termId: "a", data: "x" });
    expect(setup.agent.terminal().map((frame) => frame.type)).toEqual(["open"]);
  });

  it("[TC-PDTEAM-107] a pane of a session share that is gone ends; the terminal stays for what is still shared", async () => {
    const setup = setUp({ shares: [sessionShare(S1, "view"), sessionShare(S2, "view")] });
    const { socket, send } = await setup.connect();
    await send(attach("a", S1));
    await send(attach("b", S2));
    setup.state.shares = [sessionShare(S2, "view")];
    await setup.gateway.recheckTerminals();
    expect(socket.closed).toBeNull();
    expect(socket.frames.filter((frame) => frame.termId === "a").map((frame) => frame.type)).toEqual(["error", "exit"]);
  });
});

describe("the audit trail of a terminal opened through a share", () => {
  const record = (): { rows: Record<string, unknown>[] } => {
    const rows: Record<string, unknown>[] = [];
    restoreAudit();
    restoreAudit = setAuditRecorder({ record: async (entry) => { rows.push(entry as Record<string, unknown>); }, recordLater: (entry) => { rows.push(entry as Record<string, unknown>); } });
    return { rows };
  };

  it("[TC-PDTEAM-057] names the member, the host, the session, the level and the team that let it; the owner's own row has no via", async () => {
    const { rows } = record();
    const setup = setUp({ shares: [sessionShare(S1, "view"), hostShare("operate", "t2")] });
    setup.state.teams.viewer = ["t1"];
    const { send } = await setup.connect();
    await send(attach("a", S1));
    await send({ type: "close", termId: "a" });
    const opened = rows.find((row) => row.action === "terminal.open");
    expect(opened).toMatchObject({
      actorId: "viewer", targetType: "host", targetId: HOST,
      metadata: { termId: "a", kind: "session", via: { teamId: "t1", level: "view", homeScope: "personal:owner" } },
    });
    expect(rows.find((row) => row.action === "terminal.close")).toMatchObject({ actorId: "viewer", metadata: { via: { teamId: "t1", level: "view" } } });

    // Through the other team the whole host is operate: that team and level are named.
    rows.length = 0;
    setup.state.teams.viewer = ["t2"];
    const other = await setup.connect();
    await other.send(attach("b", S1));
    expect(rows.find((row) => row.action === "terminal.open")).toMatchObject({ actorId: "viewer", metadata: { via: { teamId: "t2", level: "operate", homeScope: "personal:owner" } } });

    rows.length = 0;
    setup.state.login = () => person("owner");
    const own = await setup.connect();
    await own.send(attach("c", S1));
    const mine = rows.find((row) => row.action === "terminal.open");
    expect(mine).toMatchObject({ actorId: "owner", targetId: HOST, metadata: { termId: "c" } });
    expect(Object.keys(mine?.metadata as object)).not.toContain("via");
  });

  it("[TC-PDTEAM-060] what is typed into a shared pane never reaches an audit row", async () => {
    const { rows } = record();
    const setup = setUp({ shares: [hostShare("operate", "t1")] });
    setup.state.teams.viewer = ["t1"];
    const { send } = await setup.connect();
    await send(attach("a", S1));
    await send({ type: "input", termId: "a", data: "TYPED-SECRET-SENTINEL\r" });
    await send({ type: "close", termId: "a" });
    expect(rows.some((row) => row.action === "terminal.open")).toBe(true);
    expect(JSON.stringify(rows)).not.toContain("TYPED-SECRET-SENTINEL");
  });
});
