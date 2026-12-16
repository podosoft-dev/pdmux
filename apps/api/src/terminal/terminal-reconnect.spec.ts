import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AgentDownstream, TerminalClientFrame, TerminalServerFrame } from "@pdmux/protocol";
import { AgentIngestService } from "../agents/agent-ingest.service";
import { AgentRegistryService } from "../agents/agent-registry.service";
import { setAuditRecorder, type AuditEntry } from "../audit/audit-events";
import { PdmuxGateway, type TerminalAcceptContext } from "../pdmux/pdmux.gateway";
import type { PdmuxServices } from "../pdmux/pdmux.services";
import { TerminalRelayService } from "./terminal-relay.service";

const HOST = "host-1";
type Open = Extract<TerminalClientFrame, { type: "open" }>;
type Target = Open["target"];
const TMUX = { kind: "session", session: "work", cols: 80, rows: 24 } as Target;
const SHELL = { kind: "shell", cols: 80, rows: 24 } as Target;
const settle = async (): Promise<void> => { for (let turn = 0; turn < 20; turn++) await Promise.resolve(); };

/** One run of the server: the real gateway, registry, ingest and relay. Its welcome waits for `database`, as the real one does. */
class Server {
  readonly registry = new AgentRegistryService();
  readonly relay = new TerminalRelayService(this.registry);
  readonly gateway: PdmuxGateway;
  /** The reads each `openAgent` waits for before it welcomes, oldest first. */
  private readonly reads: Array<() => void> = [];

  constructor() {
    const none = undefined as never;
    const ingest = new AgentIngestService({ applyHello: async () => undefined } as never, none, none, none, { publish: () => undefined } as never, this.registry, none, none, none);
    this.gateway = new PdmuxGateway({
      database: { assertReady: () => undefined },
      agentTokens: { markUsed: async () => undefined },
      agentConfig: { build: () => new Promise((resolve) => { this.reads.push(() => { resolve({}); }); }) },
      agentAck: { ackAllRepos: async () => 0 },
      agentRegistry: this.registry,
      agentIngest: ingest,
      terminalRelay: this.relay,
    } as unknown as PdmuxServices);
    this.relay.attach();
  }

  /** The oldest connection whose welcome is still to come gets it. */
  async welcome(): Promise<void> {
    await settle();
    this.reads.shift()!();
    await settle();
  }

  stop(): void {
    this.gateway.close();
    this.relay.detach();
  }
}

/** The sessions of a host, which outlive its agent and the server, and what was typed into each. */
class HostSessions {
  readonly typed = new Map<string, string>();
  create(): string { const id = randomUUID(); this.typed.set(id, ""); return id; }
}

/**
 * An agent process. ⚠ IT REFUSES WHAT THE REAL ONE REFUSES (`onDownstream` in `agent/internal/agent/agent.go`): until this
 * process has read a welcome, a native open ends as NATIVE_SESSIONS_UNSUPPORTED. That outlives a dropped socket, not the process.
 */
class Agent {
  private readonly welcomed = { ever: false };
  /** What came over the present socket, in order. */
  received: string[] = [];
  private readonly panes = new Map<string, string>();
  private hang: (() => void) | null = null;

  constructor(private readonly host: HostSessions, private readonly native = true) {}

  dial(server: Server): { hello: () => Promise<void> } {
    this.received = [];
    const answer = (frame: TerminalServerFrame): void => { queueMicrotask(() => { server.gateway.agentMessage(socket, { type: "terminal", frame }); }); };
    const socket = {
      send: (data: string): number => { this.read(JSON.parse(data) as AgentDownstream, answer); return 1; },
      close: (): void => undefined, terminate: (): void => undefined, ping: (): void => undefined,
    };
    void server.gateway.openAgent(socket, { hostId: HOST, organizationId: "org", tokenId: "token", tokenExpiresAt: null, verify: false });
    this.hang = () => { server.gateway.agentClose(socket); };
    return {
      hello: async () => {
        server.gateway.agentMessage(socket, { type: "hello", hello: { protocolVersion: 1, agentVersion: "0.1.49", hostname: "build-01", os: "linux", arch: "amd64", terminal: { nativeSessions: this.native, screenProtocol: this.native ? 1 : 0 } } });
        await settle();
        expect(server.registry.hasHello(HOST)).toBe(true);
      },
    };
  }

  /** The process ends, or its socket drops. */
  leave(): void { this.hang?.(); this.hang = null; }

  private read(frame: AgentDownstream, answer: (frame: TerminalServerFrame) => void): void {
    if (frame.type === "welcome") { this.received.push("welcome"); this.welcomed.ever = true; return; }
    if (frame.type !== "terminal") return;
    const { frame: terminal } = frame;
    this.received.push(`${terminal.type} ${terminal.termId.split(":")[1]}`);
    if (terminal.type === "open") {
      const native = terminal.target.backend === "native";
      if (native && !(this.welcomed.ever && this.native)) return answer({ type: "error", termId: terminal.termId, message: "NATIVE_SESSIONS_UNSUPPORTED" });
      const session = native ? (terminal.target.sessionId ?? this.host.create()) : `${terminal.target.kind}:${terminal.target.session ?? ""}`;
      this.panes.set(terminal.termId, session);
      return answer(native
        ? { type: "ready", termId: terminal.termId, pid: 1, backend: "native", sessionId: session }
        : { type: "ready", termId: terminal.termId, pid: 1 });
    }
    const session = this.panes.get(terminal.termId);
    if (terminal.type === "input" && session) this.host.typed.set(session, (this.host.typed.get(session) ?? "") + terminal.data);
  }
}

/** A page that takes a refusal for the last word and opens its panes again when its socket ends, as a page of any version does. */
class Page {
  readonly refused: string[] = [];
  readonly ready: string[] = [];
  closed: number | null = null;
  private socket: object | null = null;
  private server: Server | null = null;
  constructor(private readonly panes: Record<string, Target>) {}

  connect(server: Server): void {
    this.server = server;
    this.closed = null;
    const socket = {
      send: (data: string): number => { this.read(JSON.parse(data) as TerminalServerFrame); return 1; },
      close: (code?: number): void => { this.closed = code ?? 1000; }, terminate: (): void => undefined, ping: (): void => undefined,
    };
    this.socket = socket;
    server.gateway.openTerminal(socket, { hostId: HOST, hostLabel: "build-01", principal: { userId: "u", userName: "u", userEmail: "u@example.com", scopeId: "org" }, bufferBytes: 65_536, credentials: new Headers(), clientAddress: null } as TerminalAcceptContext);
    for (const [termId, target] of Object.entries(this.panes)) this.frame({ type: "open", termId, target });
  }

  frame(frame: Record<string, unknown>): void { this.server!.gateway.terminalMessage(this.socket as never, frame); }
  type(termId: string, data: string): void { this.frame({ type: "input", termId, data }); }

  private read(frame: TerminalServerFrame): void {
    if (frame.type === "error" || frame.type === "exit") { this.refused.push(`${frame.termId} ${frame.type === "error" ? frame.message : "exit"}`); delete this.panes[frame.termId]; }
    if (frame.type !== "ready") return;
    this.ready.push(frame.termId);
    if (frame.backend === "native" && frame.sessionId) this.panes[frame.termId] = { ...this.panes[frame.termId]!, sessionId: frame.sessionId, intent: "attach" };
  }
}

const started: Server[] = [];
const serve = (): Server => { const server = new Server(); started.push(server); return server; };
let audits: AuditEntry[] = [];
let restoreAudit = (): void => undefined;
beforeEach(() => {
  audits = [];
  restoreAudit = setAuditRecorder({ record: async (entry) => { audits.push(entry); }, recordLater: (entry) => { audits.push(entry); } });
});
afterEach(() => { for (const server of started.splice(0)) server.stop(); restoreAudit(); });

/** An agent that is connected, welcomed and known, and a page with these panes open on it. */
async function running(native: boolean) {
  const server = serve();
  const host = new HostSessions();
  const agent = new Agent(host, native);
  const call = agent.dial(server);
  await call.hello();
  await server.welcome();
  const page = new Page({ tmux: TMUX, shell: SHELL, ...(native ? { native: { ...TMUX, backend: "native", intent: "create" } as Target } : {}) });
  page.connect(server);
  await settle();
  expect(page.ready).toEqual(native ? ["tmux", "shell", "native"] : ["tmux", "shell"]);
  page.ready.length = 0;
  return { server, host, agent, page, panes: native ? ["tmux", "shell", "native"] : ["tmux", "shell"] };
}

for (const native of [true, false]) {
  const kind = native ? "with native sessions" : "with tmux only";

  describe(`[TC-PDAUTO-258] an agent ${kind} is asked for a terminal only after its welcome`, () => {
    for (const first of ["hello", "welcome"] as const) {
      it(`[TC-PDAUTO-258] when a page waits for a restarted agent, whose ${first} is handled first`, async () => {
        const { server, host, agent, page, panes } = await running(native);
        agent.leave();
        const next = new Agent(host, native);
        const call = next.dial(server);
        if (first === "hello") await call.hello();
        await settle();
        expect(next.received).toEqual([]);
        await server.welcome();
        if (first === "welcome") await call.hello();
        expect(next.received[0]).toBe("welcome");
        expect(next.received.slice(1).sort()).toEqual(panes.map((pane) => `open ${pane}`).sort());
        expect([page.refused, page.closed, [...page.ready].sort()]).toEqual([[], null, [...panes].sort()]);
      });

      it(`[TC-PDAUTO-258] when a page connects to a server whose agent has just dialled, its ${first} first`, async () => {
        const { host, page, panes } = await running(native);
        const server = serve();
        const agent = new Agent(host, native);
        const call = agent.dial(server);
        if (first === "hello") await call.hello();
        page.connect(server);
        await settle();
        expect(agent.received).toEqual([]);
        // Nothing was opened yet, so nothing says it was.
        expect(audits.filter((entry) => entry.action === "terminal.open")).toHaveLength(panes.length);
        await server.welcome();
        if (first === "welcome") await call.hello();
        expect(agent.received[0]).toBe("welcome");
        expect(agent.received.slice(1).sort()).toEqual(panes.map((pane) => `open ${pane}`).sort());
        expect([page.refused, page.closed, [...page.ready].sort()]).toEqual([[], null, [...panes].sort()]);
        expect(audits.filter((entry) => entry.action === "terminal.open").map((entry) => (entry.metadata as { outcome: string }).outcome)).toEqual(Array(panes.length * 2).fill("opened"));
      });
    }

    it("[TC-PDAUTO-258] a welcome sent late to a socket that was replaced says nothing about the new one", async () => {
      const { server, host, agent, panes } = await running(native);
      agent.leave();
      const lost = new Agent(host, native);
      await lost.dial(server).hello();
      const next = new Agent(host, native);
      await next.dial(server).hello();
      await server.welcome();
      expect(next.received).toEqual([]);
      await server.welcome();
      expect(next.received).toHaveLength(1 + panes.length);
    });
  });

  describe(`[TC-PDAUTO-259] an open terminal comes back on an agent ${kind}`, () => {
    /** What is typed into each pane reaches the session it had; a shell of its own ended with its agent. */
    const reaches = (host: HostSessions, page: Page, times: number): void => {
      for (const pane of native ? ["tmux", "native"] : ["tmux"]) page.type(pane, "x");
      expect([page.refused, page.closed]).toEqual([[], null]);
      expect([...host.typed.values()]).toEqual(Array(native ? 2 : 1).fill("x".repeat(times)));
    };

    it("[TC-PDAUTO-259] after the agent restarted, after the server did, and after both did at once", async () => {
      const { server, host, agent, page, panes } = await running(native);
      reaches(host, page, 1);
      // The agent alone: the page's socket stays, and the server asks the new process for the panes.
      agent.leave();
      const second = new Agent(host, native);
      await second.dial(server).hello();
      await server.welcome();
      reaches(host, page, 2);
      // The server alone: the same process dials the new server, and the page opens its panes there.
      second.leave();
      const restarted = serve();
      const call = second.dial(restarted);
      page.connect(restarted);
      await call.hello();
      await restarted.welcome();
      reaches(host, page, 3);
      // Both: a new process dials a new server, which the page reached between the hello and the welcome.
      const again = serve();
      const third = new Agent(host, native);
      await third.dial(again).hello();
      page.connect(again);
      await again.welcome();
      reaches(host, page, 4);
      expect(page.ready).toHaveLength(panes.length * 3);
    });
  });
}

describe("[TC-PDAUTO-258] a terminal that cannot be opened yet", () => {
  it("[TC-PDAUTO-258] of a host that is away: the page is sent off to try again, also when an agent was there before", async () => {
    const { server, agent, page } = await running(true);
    page.frame({ type: "close", termId: "tmux" });
    agent.leave();
    const other = new Page({ native: { ...TMUX, backend: "native", sessionId: randomUUID(), intent: "attach" } as Target });
    other.connect(server);
    expect([other.refused, other.closed]).toEqual([[], 4001]);
  });

  it("[TC-PDAUTO-258] of an agent that says it has no native sessions: the page is told once that is known", async () => {
    const server = serve();
    const agent = new Agent(new HostSessions(), false);
    const call = agent.dial(server);
    const page = new Page({ native: { ...TMUX, backend: "native", sessionId: randomUUID(), intent: "attach" } as Target });
    page.connect(server);
    await server.welcome();
    expect(page.refused).toEqual([]);
    await call.hello();
    expect([page.refused, agent.received]).toEqual([["native NATIVE_SESSIONS_UNSUPPORTED"], ["welcome"]]);
    page.connect(server);
    page.frame({ type: "open", termId: "native", target: { ...TMUX, backend: "native", intent: "create" } });
    await settle();
    expect([page.refused.length, agent.received]).toEqual([2, ["welcome"]]);
  });

  it("[TC-PDAUTO-258] waits no longer than a restart may take, and what never opened does not close in the audit", async () => {
    const server = serve();
    server.relay.setGracePeriod(10);
    const agent = new Agent(new HostSessions());
    agent.dial(server);
    const page = new Page({ native: { ...TMUX, backend: "native", intent: "create" } as Target, tmux: TMUX });
    page.connect(server);
    page.frame({ type: "close", termId: "tmux" });
    await Bun.sleep(40);
    expect([page.closed, page.refused, agent.received.filter((frame) => frame.startsWith("open"))]).toEqual([4001, [], []]);
    expect(audits).toEqual([]);
  });

  it("[TC-PDAUTO-258] a terminal that opened in time is not ended when that wait would have run out", async () => {
    const server = serve();
    server.relay.setGracePeriod(30);
    const agent = new Agent(new HostSessions());
    await agent.dial(server).hello();
    const page = new Page({ tmux: TMUX });
    page.connect(server);
    await server.welcome();
    await Bun.sleep(60);
    expect([page.closed, page.ready]).toEqual([null, ["tmux"]]);
  });
});
