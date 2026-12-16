import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AgentDownstream, TerminalClientFrame, TerminalServerFrame } from "@pdmux/protocol";

import { AgentRegistryService, type AgentSocket } from "../agents/agent-registry.service";
import { setAuditRecorder, type AuditEntry } from "../audit/audit-events";
import { AppException } from "../common/app-exception";
import type { Host } from "../hosts/host.entity";
import { HeadlessTerminal } from "./headless-terminal";
import { TerminalRelayService } from "./terminal-relay.service";

/**
 * The headless terminal against the REAL relay and registry, with an agent that answers the
 * way the session engine does. What reaches the agent, and in which order, is the assertion:
 * that is the only thing the engine sees.
 */

const SCOPE = "org-a";
const HOST = "11111111-1111-4111-8111-111111111111";
const PARKED = "22222222-2222-4222-8222-222222222222";
const SESSION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CALLER = { userId: "user-1", userName: "Dana", scopeId: SCOPE };

/** Answers each frame on the next turn, as a socket would: never inside the relay's own call. */
class ScriptedAgent implements AgentSocket {
  readonly received: TerminalClientFrame[] = [];
  constructor(private readonly answer: (frame: TerminalClientFrame) => Omit<TerminalServerFrame, "termId">[]) {}
  relay: TerminalRelayService | null = null;

  send(data: string): void {
    const message = JSON.parse(data) as AgentDownstream;
    if (message.type !== "terminal") return;
    const frame = message.frame;
    this.received.push(frame);
    const replies = this.answer(frame);
    setTimeout(() => {
      for (const reply of replies) this.relay?.handleAgentFrame(HOST, { ...reply, termId: frame.termId } as TerminalServerFrame);
    }, 0);
  }

  close(): void {
    /* unused */
  }

  /** The frames with the namespaced id taken out, so the order reads plainly. */
  plain(): Record<string, unknown>[] {
    return this.received.map(({ termId: _termId, ...rest }) => rest);
  }
}

const hosts = {
  get: async (scope: string, id: string): Promise<Host> => {
    if (scope !== SCOPE || (id !== HOST && id !== PARKED)) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
    return { id, label: id === HOST ? "build-01" : "parked", enabled: id === HOST } as Host;
  },
};

function screen(canvasCols: number, canvasRows: number): Omit<TerminalServerFrame, "termId"> {
  return { type: "screen", data: "", sequence: 1, cols: 20, rows: 5, canvasCols, canvasRows, x: 0, y: 0, follow: true } as Omit<TerminalServerFrame, "termId">;
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error: unknown) {
    if (error instanceof AppException) return error.code;
    throw error;
  }
  return "none";
}

describe("HeadlessTerminal", () => {
  let registry: AgentRegistryService;
  let relay: TerminalRelayService;
  let audits: AuditEntry[];
  let restoreAudit = (): void => {};

  beforeEach(() => {
    registry = new AgentRegistryService();
    relay = new TerminalRelayService(registry);
    relay.attach();
    audits = [];
    restoreAudit = setAuditRecorder({
      record: async (entry) => { audits.push(entry); },
      recordLater: (entry) => { audits.push(entry); },
    });
  });

  afterEach(() => {
    relay.detach();
    restoreAudit();
  });

  function withAgent(answer: (frame: TerminalClientFrame) => Omit<TerminalServerFrame, "termId">[], timeoutMs = 2_000): { agent: ScriptedAgent; terminal: HeadlessTerminal } {
    const agent = new ScriptedAgent(answer);
    agent.relay = relay;
    registry.register(HOST, agent, "token-1");
    registry.noteWelcomed(HOST, agent);
    registry.setTerminalAbility(HOST, { nativeSessions: true, screenProtocol: 1 });
    return { agent, terminal: new HeadlessTerminal({ relay, hosts, bufferBytes: async () => 1 << 20, timeoutMs }) };
  }

  /** An engine with one session, watched by a pane whose size makes the screen `canvas`. */
  const engine = (canvas: [number, number], options: { refuse?: string } = {}) => (frame: TerminalClientFrame): Omit<TerminalServerFrame, "termId">[] => {
    if (frame.type !== "open") return [];
    if (options.refuse) return [{ type: "error", message: options.refuse } as Omit<TerminalServerFrame, "termId">];
    const target = frame.target;
    const sessionId = target.sessionId ?? SESSION;
    // As the engine sizes a screen nobody typed in: to its largest viewer, this one included.
    const cols = Math.max(canvas[0], target.cols);
    const rows = Math.max(canvas[1], target.rows);
    return [{ type: "ready", pid: 7, backend: "native", sessionId } as Omit<TerminalServerFrame, "termId">, screen(cols, rows)];
  };

  it("[TC-PDMCP-078] creates a named native session at 80 × 24, returns its id and lets go of it", async () => {
    const { agent, terminal } = withAgent(engine([1, 1]));
    expect(await terminal.createSession(CALLER, HOST, "build")).toEqual({ sessionId: SESSION, name: "build" });
    expect(agent.plain()).toEqual([
      // Passive: a session a tool creates has no size owner, so the first person alone in it owns it.
      { type: "open", target: { kind: "session", backend: "native", intent: "create", session: "build", passive: true, cols: 80, rows: 24 } },
      // Closing the pane detaches the viewer; the session stays.
      { type: "close" },
    ]);
    expect(relay.connectionCount()).toBe(0);
    // Audited as any pane is: opened and closed, by the token's person.
    expect(audits.map((entry) => [entry.action, entry.actorId, entry.actorName])).toEqual([
      ["terminal.open", "user-1", "Dana"],
      ["terminal.close", "user-1", "Dana"],
    ]);
  });

  it("[TC-PDMCP-078] passes the engine's refusal on as its code, and lets go", async () => {
    const { terminal } = withAgent(engine([1, 1], { refuse: "SESSION_EXISTS" }));
    expect(await codeOf(terminal.createSession(CALLER, HOST, "build"))).toBe("SESSION_EXISTS");
    expect(relay.connectionCount()).toBe(0);
  });

  it("[TC-PDMCP-078] is authorised as a person opening a terminal: another scope is not found, a parked host is refused, and nothing is sent", async () => {
    const { agent, terminal } = withAgent(engine([1, 1]));
    expect(await codeOf(terminal.createSession({ ...CALLER, scopeId: "org-b" }, HOST, "build"))).toBe("HOST_NOT_FOUND");
    expect(await codeOf(terminal.createSession(CALLER, PARKED, "build"))).toBe("HOST_DISABLED");
    expect(await codeOf(terminal.createSession(CALLER, HOST, "no spaces"))).toBe("INVALID_SESSION_NAME");
    expect(agent.received).toEqual([]);
  });

  it("[TC-PDMCP-078] answers HOST_OFFLINE without an agent, and TERMINAL_TIMEOUT when the agent does not answer", async () => {
    const offline = new HeadlessTerminal({ relay, hosts, bufferBytes: async () => 1 << 20 });
    expect(await codeOf(offline.createSession(CALLER, HOST, "build"))).toBe("HOST_OFFLINE");
    const { terminal } = withAgent(() => [], 50);
    expect(await codeOf(terminal.createSession(CALLER, HOST, "build"))).toBe("TERMINAL_TIMEOUT");
    expect(relay.connectionCount()).toBe(0);
  });

  it("[TC-PDMCP-079] resizes to the screen a watching pane gave the session BEFORE the first key, then types in order", async () => {
    const { agent, terminal } = withAgent(engine([132, 40]));
    const sent = await terminal.pressKeys(CALLER, HOST, SESSION, ["1", "\r"], true);
    expect(sent).toEqual({ cols: 132, rows: 40, sent: 2 });
    expect(agent.plain()).toEqual([
      // Passive, so it never owns or sizes the session. For an engine older than size owners it
      // also opens smaller than the person's pane, so attaching moves nothing.
      { type: "open", target: { kind: "session", backend: "native", intent: "attach", sessionId: SESSION, passive: true, cols: 20, rows: 5 } },
      // For such an engine a resize makes this viewer the one the screen follows, so it is the screen's own size.
      { type: "resize", cols: 132, rows: 40 },
      { type: "input", data: "1" },
      { type: "input", data: "\r" },
      { type: "close" },
    ]);
  });

  it("[TC-PDMCP-079] types into a session nobody watches at 80 × 24, also when the host's count was stale", async () => {
    const quiet = withAgent(engine([1, 1]));
    expect(await quiet.terminal.pressKeys(CALLER, HOST, SESSION, ["y"], false)).toEqual({ cols: 80, rows: 24, sent: 1 });
    expect(quiet.agent.plain().slice(0, 2)).toEqual([
      { type: "open", target: { kind: "session", backend: "native", intent: "attach", sessionId: SESSION, passive: true, cols: 80, rows: 24 } },
      { type: "resize", cols: 80, rows: 24 },
    ]);
    // The host said watched; the screen came back at the peek size, so only this pane drew it.
    quiet.agent.received.length = 0;
    expect(await quiet.terminal.pressKeys(CALLER, HOST, SESSION, ["y"], true)).toEqual({ cols: 80, rows: 24, sent: 1 });
    expect(quiet.agent.plain()[1]).toEqual({ type: "resize", cols: 80, rows: 24 });
  });

  it("[TC-PDMCP-079] reads past the size frames an agent with size owners sends before the screen", async () => {
    const { agent, terminal } = withAgent((frame) => {
      const replies = engine([132, 40])(frame);
      if (frame.type !== "open") return replies;
      const [ready, first] = replies;
      return [ready, { type: "size", cols: 132, rows: 40, owner: false } as Omit<TerminalServerFrame, "termId">, first];
    });
    expect(await terminal.pressKeys(CALLER, HOST, SESSION, ["y"], true)).toEqual({ cols: 132, rows: 40, sent: 1 });
    expect(agent.plain()[1]).toEqual({ type: "resize", cols: 132, rows: 40 });
  });

  it("[TC-PDMCP-079] reports an engine that refuses the input", async () => {
    const { terminal } = withAgent((frame) => {
      if (frame.type === "input") return [{ type: "error", message: "SESSION_INPUT_BUSY" } as Omit<TerminalServerFrame, "termId">];
      return engine([132, 40])(frame);
    });
    expect(await codeOf(terminal.pressKeys(CALLER, HOST, SESSION, ["y"], true))).toBe("SESSION_INPUT_BUSY");
    expect(relay.connectionCount()).toBe(0);
  });
});
