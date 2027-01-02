import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import type { AgentDownstream, TerminalClientFrame, TerminalServerFrame } from "@pdmux/protocol";
import { AgentRegistryService } from "../agents/agent-registry.service";
import { setAuditRecorder } from "../audit/audit-events";
import { TerminalRelayService } from "./terminal-relay.service";

/** The page's half (`apps/web`), as far as these tests use it. Loaded by path: it is not part of this package's build. */
interface PageSocket {
  readyState: number;
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  onerror: (() => void) | null;
}
interface PageTerminal {
  send(data: string): void;
  close(): void;
  onData(listener: (data: string) => void): () => void;
  onExit(listener: (code: number | null) => void): () => void;
  onSession(listener: (id: string) => void): () => void;
}
interface PageRelay {
  open(target: Record<string, unknown>): PageTerminal;
  dispose(): void;
}
type PageRelayClass = new (options: { url: string; createSocket: () => PageSocket; schedule: (run: () => void) => unknown; cancel: () => void }) => PageRelay;
let TerminalRelay: PageRelayClass;
beforeAll(async () => {
  const path = join(__dirname, "../../../web/src/lib/dashboard/terminal-relay.ts");
  ({ TerminalRelay } = (await import(path)) as { TerminalRelay: PageRelayClass });
});

const HOST = "host-1";
const NATIVE_ID = "11111111-2222-4333-8444-555555555555";

/**
 * The agent, as `agent/internal/term` does it: a closed tmux client or shell still sends what it had printed and
 * then its `exit`, under the id it was opened with, after the close and so before the `ready` of what is opened
 * next. An open under an id that is in use is ignored. Nothing it says arrives before `arrive()`.
 */
class SlowAgent {
  private readonly running = new Map<string, { name: string; native: boolean }>();
  private says: TerminalServerFrame[] = [];
  readonly typed: Record<string, string> = {};
  /** What it was asked to open, in order. */
  readonly targets: Extract<TerminalClientFrame, { type: "open" }>["target"][] = [];

  constructor(private readonly registry: AgentRegistryService) {}

  send(data: string): void {
    const message = JSON.parse(data) as AgentDownstream;
    if (message.type === "terminal") this.handle(message.frame);
  }
  close(): void {
    /* The registry closes a replaced socket; its panes went with `dropped`. */
  }

  private handle(frame: TerminalClientFrame): void {
    const { termId } = frame;
    if (frame.type === "open") {
      if (this.running.has(termId)) return;
      const native = frame.target.backend === "native";
      const name = frame.target.session ?? "shell";
      this.running.set(termId, { name, native });
      this.targets.push(frame.target);
      this.says.push(native ? { type: "ready", termId, pid: 1, backend: "native", sessionId: NATIVE_ID } : { type: "ready", termId, pid: 1, backend: "tmux" });
      this.says.push({ type: "output", termId, data: `<${name}>`, dropped: 0 });
    } else if (frame.type === "input") {
      const pane = this.running.get(termId);
      if (pane) this.typed[pane.name] = (this.typed[pane.name] ?? "") + frame.data;
    } else if (frame.type === "close") {
      this.end(termId);
    }
  }

  private end(termId: string): void {
    const pane = this.running.get(termId);
    if (!pane) return;
    this.running.delete(termId);
    // A native viewer's leaving is not an end of its session: no `exit`.
    if (!pane.native) this.says.push({ type: "output", termId, data: `LATE ${pane.name}`, dropped: 0 }, { type: "exit", termId, code: 0 });
  }

  /** The connection to the server drops: every pane is ended, and what they say comes over the next connection. */
  dropped(): void {
    for (const termId of [...this.running.keys()]) this.end(termId);
  }

  arrive(): void {
    for (const frame of this.says.splice(0)) this.registry.emitTerminalFrame(HOST, frame);
  }

  /** The ids of its terminals, by the name of the session. */
  get ids(): Record<string, string> {
    return Object.fromEntries([...this.running].map(([termId, pane]) => [pane.name, termId]));
  }

  get open(): string[] {
    return [...this.running.values()].map((pane) => pane.name).sort();
  }
}

/** What a person sees of one opened pane. */
interface Seen {
  terminal: PageTerminal;
  text: string;
  ended: number;
  sessions: string[];
}

describe("late frames of a closed terminal, through the page's relay and the server's", () => {
  let registry: AgentRegistryService;
  let relay: TerminalRelayService;
  let agent: SlowAgent;
  let pages: PageRelay[];
  let restoreAudit = (): void => {};
  /** Holds what the server sent to the pages, as a slow line does; null while it is not slow. */
  let line: Array<() => void> | null;

  beforeEach(() => {
    registry = new AgentRegistryService();
    relay = new TerminalRelayService(registry);
    relay.attach();
    agent = new SlowAgent(registry);
    connectAgent();
    pages = [];
    line = null;
    restoreAudit = setAuditRecorder({ record: async () => undefined, recordLater: () => undefined });
  });
  afterEach(() => {
    for (const page of pages) page.dispose();
    relay.detach();
    restoreAudit();
  });

  function dialAgent(): void {
    registry.register(HOST, agent, "token-1");
    registry.setTerminalAbility(HOST, { nativeSessions: true, screenProtocol: 1 });
  }
  function connectAgent(): void {
    dialAgent();
    registry.noteWelcomed(HOST, agent);
  }

  function connection(receive: (data: string) => void): string {
    return relay.openConnection({
      socket: { bufferedAmount: 0, send: receive, close: () => undefined },
      hostId: HOST,
      hostLabel: "h",
      principal: { userId: "u", userName: "u", userEmail: "u@example.com", scopeId: "org" },
      bufferBytes: 1 << 20,
    });
  }

  function page(): PageRelay {
    const made = new TerminalRelay({
      url: "ws://test/terminal/ws",
      schedule: () => 0,
      cancel: () => undefined,
      createSocket: () => {
        let id = "";
        const socket: PageSocket = {
          readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null,
          send: (data) => relay.handleClientFrame(id, JSON.parse(data)),
          close: () => relay.closeConnection(id),
        };
        id = connection((data) => {
          const give = (): void => socket.onmessage?.({ data });
          if (line) line.push(give);
          else give();
        });
        return socket;
      },
    });
    pages.push(made);
    return made;
  }

  function open(on: PageRelay, slotId: string, session: string, more: Record<string, unknown> = {}): Seen {
    const terminal = on.open({ slotId, hostId: HOST, kind: "session", session, cols: 80, rows: 24, ...more });
    const seen: Seen = { terminal, text: "", ended: 0, sessions: [] };
    terminal.onData((data) => { seen.text += data; });
    terminal.onExit(() => { seen.ended += 1; });
    terminal.onSession((id) => { seen.sessions.push(id); });
    return seen;
  }

  const state = (seen: Seen): unknown => ({ text: seen.text, ended: seen.ended, sessions: seen.sessions });
  const only = (name: string): unknown => ({ text: `<${name}>`, ended: 0, sessions: [] });

  it("[TC-PDDESKTOP-100] one tmux session after another in a slot: the old one's last output and exit reach nobody", () => {
    const at = page();
    const first = open(at, "s1", "alpha");
    agent.arrive();
    first.terminal.close();
    const second = open(at, "s1", "beta");
    agent.arrive();
    second.terminal.send("echo hi\r");
    expect(state(second)).toEqual(only("beta"));
    expect(agent.typed).toEqual({ beta: "echo hi\r" });
    expect(agent.open).toEqual(["beta"]);
  });

  it("[TC-PDDESKTOP-100] a native session the slot left before it answered gives its id to nobody", () => {
    const at = page();
    const first = open(at, "s1", "build", { backend: "native", intent: "create" });
    first.terminal.close();
    const second = open(at, "s1", "beta", { backend: "tmux", tmuxId: "$2" });
    agent.arrive();
    second.terminal.send("x");
    expect(state(second)).toEqual(only("beta"));
    expect(agent.typed).toEqual({ beta: "x" });
  });

  it("[TC-PDDESKTOP-100] two slots that swap their sessions keep each to its own", () => {
    const at = page();
    const before = [open(at, "s1", "alpha"), open(at, "s2", "beta")];
    agent.arrive();
    for (const pane of before) pane.terminal.close();
    const one = open(at, "s1", "beta");
    const two = open(at, "s2", "alpha");
    agent.arrive();
    one.terminal.send("1");
    two.terminal.send("2");
    expect([state(one), state(two)]).toEqual([only("beta"), only("alpha")]);
    expect(agent.typed).toEqual({ beta: "1", alpha: "2" });
  });

  it("[TC-PDDESKTOP-100] a slot changed and changed back at once shows the session it came back to", () => {
    const at = page();
    const first = open(at, "s1", "alpha");
    agent.arrive();
    first.terminal.close();
    open(at, "s1", "beta").terminal.close();
    const back = open(at, "s1", "alpha");
    agent.arrive();
    back.terminal.send("y");
    expect(state(back)).toEqual(only("alpha"));
    expect(agent.typed).toEqual({ alpha: "y" });
    expect(agent.open).toEqual(["alpha"]);
  });

  it("[TC-PDDESKTOP-100] what the server had sent already is not the next pane's either", () => {
    const at = page();
    const first = open(at, "s1", "alpha");
    line = [];
    agent.arrive();
    first.terminal.close();
    const second = open(at, "s1", "beta");
    for (const give of line.splice(0)) give();
    expect(state(second)).toEqual({ text: "", ended: 0, sessions: [] });
    line = null;
    agent.arrive();
    expect(state(second)).toEqual(only("beta"));
  });

  it("[TC-PDDESKTOP-100] a slot opened again without a close leaves no viewer of the old session on the host", () => {
    const at = page();
    open(at, "s1", "alpha");
    agent.arrive();
    const second = open(at, "s1", "beta");
    agent.arrive();
    second.terminal.send("z");
    expect(agent.open).toEqual(["beta"]);
    expect(state(second)).toEqual(only("beta"));
    expect(agent.typed).toEqual({ beta: "z" });
  });

  it("[TC-PDDESKTOP-100] two tabs with the same slots share nothing", () => {
    const [a, b] = [page(), page()];
    const mine = open(a, "s1", "alpha");
    const theirs = open(b, "s1", "beta");
    agent.arrive();
    mine.terminal.close();
    const next = open(a, "s1", "gamma");
    agent.arrive();
    theirs.terminal.send("t");
    next.terminal.send("n");
    expect([state(theirs), state(next)]).toEqual([only("beta"), only("gamma")]);
    expect(agent.typed).toEqual({ beta: "t", gamma: "n" });
  });

  it("[TC-PDDESKTOP-100] the agent comes back: what the panes it ended still say does not end the ones opened again", () => {
    const at = page();
    const pane = open(at, "s1", "alpha");
    agent.arrive();
    agent.dropped();
    registry.unregister(HOST, agent);
    connectAgent();
    agent.arrive();
    pane.terminal.send("k");
    expect(pane.ended).toBe(0);
    expect(pane.text).not.toContain("LATE");
    expect(agent.typed).toEqual({ alpha: "k" });
  });

  it("[TC-PDDESKTOP-106] what an agent that is back says before its welcome ends no pane that waits to be opened again", () => {
    const at = page();
    const panes = [open(at, "s1", "alpha"), open(at, "s2", "beta")];
    agent.arrive();
    agent.dropped();
    registry.unregister(HOST, agent);
    dialAgent();
    agent.arrive();
    expect(panes.map(state)).toEqual([only("alpha"), only("beta")]);
    expect(agent.open).toEqual([]);
    registry.noteWelcomed(HOST, agent);
    agent.arrive();
    for (const pane of panes) pane.terminal.send("k");
    expect(panes.map((pane) => [pane.ended, pane.text])).toEqual([[0, "<alpha><alpha>"], [0, "<beta><beta>"]]);
    expect(agent.typed).toEqual({ alpha: "k", beta: "k" });
    expect(agent.open).toEqual(["alpha", "beta"]);
  });

  it("[TC-PDDESKTOP-106] a refusal of the open before the loss does not end it either, and a pane closed meanwhile opens nothing", () => {
    const at = page();
    const [kept, closed] = [open(at, "s1", "alpha"), open(at, "s2", "beta")];
    agent.arrive();
    const before = agent.ids;
    agent.dropped();
    registry.unregister(HOST, agent);
    dialAgent();
    registry.emitTerminalFrame(HOST, { type: "error", termId: before.alpha!, message: "SESSION_NOT_FOUND" });
    closed.terminal.close();
    registry.noteWelcomed(HOST, agent);
    agent.arrive();
    expect([kept.ended, agent.open]).toEqual([0, ["alpha"]]);
  });

  it("[TC-PDDESKTOP-106] the id of a native session that was being created still reaches the waiting pane, which is opened on it", () => {
    const at = page();
    const pane = open(at, "s1", "build", { backend: "native", intent: "create" });
    agent.dropped();
    registry.unregister(HOST, agent);
    dialAgent();
    agent.arrive();
    expect(pane.sessions).toEqual([NATIVE_ID]);
    registry.noteWelcomed(HOST, agent);
    expect(agent.targets.at(-1)).toMatchObject({ backend: "native", sessionId: NATIVE_ID, intent: "attach" });
    expect([pane.ended, agent.open]).toEqual([0, ["build"]]);
  });

  it("[TC-PDDESKTOP-100] a page of before, which opens every terminal of a slot under the slot's id, gets nothing of the closed one", () => {
    const target = { kind: "session", session: "alpha", cols: 80, rows: 24 };
    const got: Array<Record<string, unknown>> = [];
    const id = connection((data) => { got.push(JSON.parse(data) as Record<string, unknown>); });
    relay.handleClientFrame(id, { type: "open", termId: "s1", target });
    agent.arrive();
    got.length = 0;
    relay.handleClientFrame(id, { type: "close", termId: "s1" });
    relay.handleClientFrame(id, { type: "open", termId: "s1", target: { ...target, session: "beta" } });
    agent.arrive();
    relay.handleClientFrame(id, { type: "input", termId: "s1", data: "q" });
    expect(got.map((frame) => [frame.type, frame.termId, frame.data])).toEqual([["ready", "s1", undefined], ["output", "s1", "<beta>"]]);
    expect(agent.typed).toEqual({ beta: "q" });
  });
});
