import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import type { AgentDownstream, MuxSession, TerminalClientFrame, TerminalServerFrame } from "@pdmux/protocol";
import { AgentRegistryService, type AgentSocket } from "../agents/agent-registry.service";
import { setAuditRecorder, type AuditEntry } from "../audit/audit-events";
import { TerminalRelayService, type BrowserSocket } from "./terminal-relay.service";
import type { TerminalPrincipal } from "./terminal-auth";

const HOST = "host-1";
const OTHER_HOST = "host-2";

/** What an agent was last asked to open each pane as, by `<connection>:<the browser's id>`. */
const opened = new Map<string, string>();
/** The id a pane goes by on its agent now: the relay adds a number of its own to every open. */
function addressOf(pane: string): string {
  const termId = opened.get(pane);
  if (!termId) throw new Error(`No agent was asked to open ${pane}`);
  return termId;
}

class FakeAgent implements AgentSocket {
  readonly frames: AgentDownstream[] = [];
  send(data: string): void {
    const frame = JSON.parse(data) as AgentDownstream;
    this.frames.push(frame);
    if (frame.type === "terminal" && frame.frame.type === "open") opened.set(frame.frame.termId.split(":", 2).join(":"), frame.frame.termId);
  }
  close(): void {
    /* unused */
  }

  /** Terminal frames this agent was asked to act on. */
  terminalFrames(): TerminalClientFrame[] {
    return this.frames.flatMap((frame) => (frame.type === "terminal" ? [frame.frame] : []));
  }
}

class FakeBrowser implements BrowserSocket {
  readonly frames: TerminalServerFrame[] = [];
  closed: { code?: number; reason?: string } | null = null;
  bufferedAmount = 0;

  send(data: string): void {
    this.frames.push(JSON.parse(data) as TerminalServerFrame);
  }
  close(code?: number, reason?: string): void {
    this.closed = { code, reason };
  }
  types(): string[] {
    return this.frames.map((frame) => frame.type);
  }
}

const principal = (userId: string): TerminalPrincipal => ({
  userId,
  userName: userId,
  userEmail: `${userId}@example.com`,
  scopeId: "org-a",
});

const openFrame = (termId: string): unknown => ({
  type: "open",
  termId,
  target: { kind: "session", session: "main", cols: 120, rows: 40 },
});

describe("TerminalRelayService", () => {
  let registry: AgentRegistryService;
  let relay: TerminalRelayService;
  let agent: FakeAgent;
  let audits: AuditEntry[];
  let restoreAudit = (): void => {};

  beforeEach(() => {
    registry = new AgentRegistryService();
    relay = new TerminalRelayService(registry);
    relay.attach();
    agent = new FakeAgent();
    registry.register(HOST, agent, "token-1");
    registry.noteWelcomed(HOST, agent);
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

  describe("[TC-PDAUTO-485] a pane opened since the host's last report counts as somebody at the session", () => {
    const NATIVE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const tmux = (tmuxId: string, name: string, attached = 0): MuxSession => ({ name, backend: "tmux", tmuxId, attached, windows: 1 });
    const native = (sessionId: string, name: string): MuxSession => ({ name, backend: "native", sessionId, attached: 0, windows: 1 });
    const counted = (hostId: string, sessions: MuxSession[]): number[] => relay.countOpenPanes([{ id: hostId, sessions }])[0]!.sessions.map((session) => session.attached);
    const connect = (): string => relay.openConnection({ socket: new FakeBrowser(), hostId: HOST, hostLabel: "h", principal: principal("u1"), bufferBytes: 1 << 20 });
    const opens = (connection: string, termId: string, target: object): void => relay.handleClientFrame(connection, { type: "open", termId, target: { cols: 80, rows: 24, ...target } });

    it("[TC-PDAUTO-485] by its name until the agent answered, by its id from then on, and until it is closed", () => {
      const connection = connect();
      const sessions = [tmux("$1", "main"), tmux("$2", "other")];
      expect(counted(HOST, sessions)).toEqual([0, 0]);
      opens(connection, "t1", { kind: "session", session: "main" });
      expect(counted(HOST, sessions)).toEqual([1, 0]);
      relay.handleAgentFrame(HOST, { type: "ready", termId: addressOf(`${connection}:t1`), pid: 1, backend: "tmux", tmuxId: "$2" });
      expect(counted(HOST, sessions)).toEqual([0, 1]);
      relay.handleClientFrame(connection, { type: "close", termId: "t1" });
      expect(counted(HOST, sessions)).toEqual([0, 0]);
    });

    it("[TC-PDAUTO-485] a native session by its id, never another host's, a bare shell or the other kind under the same name", () => {
      registry.setTerminalAbility(HOST, { nativeSessions: true, screenProtocol: 1 });
      const connection = connect();
      opens(connection, "t1", { kind: "session", backend: "native", sessionId: NATIVE_ID, session: "main", intent: "attach" });
      opens(connection, "t2", { kind: "shell" });
      const sessions = [native(NATIVE_ID, "renamed"), native("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "main"), tmux("$1", "main")];
      expect(counted(HOST, sessions)).toEqual([1, 0, 0]);
      expect(counted(OTHER_HOST, sessions)).toEqual([0, 0, 0]);
      // A tmux pane its agent has not answered yet goes by its name, and a native session may have the same one.
      opens(connection, "t3", { kind: "session", session: "main" });
      expect(counted(HOST, sessions)).toEqual([1, 0, 1]);
    });

    it("[TC-PDAUTO-485] never fewer than the host counted, which sees viewers that do not come through here", () => {
      const connection = connect();
      opens(connection, "t1", { kind: "session", session: "main" });
      expect(counted(HOST, [tmux("$1", "main", 3), tmux("$2", "other", 2)])).toEqual([3, 2]);
    });
  });

  function connect(browser: FakeBrowser, userId = "user-1", hostId = HOST, bufferBytes = 65_536, clientAddress?: string | null): string {
    return relay.openConnection({
      ...(clientAddress === undefined ? {} : { clientAddress }),
      socket: browser,
      hostId,
      hostLabel: "build-01",
      principal: principal(userId),
      bufferBytes,
    });
  }

  it("[TC-PDTERM-023] resumes the same native UUID and never substitutes a same-name tmux session", () => {
    registry.setTerminalAbility(HOST, { nativeSessions: true, screenProtocol: 1 });
    const browser = new FakeBrowser();
    const id = connect(browser);
    relay.handleClientFrame(id, { type: "open", termId: "native", target: { kind: "session", backend: "native", intent: "create", session: "same" } });
    const sessionId = "11111111-2222-4333-8444-555555555555";
    relay.handleAgentFrame(HOST, { type: "ready", termId: addressOf(`${id}:native`), pid: 42, backend: "native", sessionId });
    registry.unregister(HOST, agent);
    const replacement = new FakeAgent();
    registry.register(HOST, replacement, "token-1");
    registry.noteWelcomed(HOST, replacement);
    expect(replacement.terminalFrames()).toHaveLength(0);
    registry.setTerminalAbility(HOST, { nativeSessions: true, screenProtocol: 1 });
    expect(replacement.terminalFrames()).toEqual([{ type: "open", termId: addressOf(`${id}:native`), target: { kind: "session", backend: "native", intent: "attach", session: "same", sessionId, cols: 80, rows: 24 } }]);
  });

  it("[TC-PDUI-237] reopens a renamed legacy session by ID after the agent reconnects", () => {
    const browser = new FakeBrowser();
    const id = connect(browser);
    relay.handleClientFrame(id, openFrame("legacy"));
    relay.handleAgentFrame(HOST, { type: "ready", termId: addressOf(`${id}:legacy`), pid: 42, tmuxId: "$9" });
    registry.unregister(HOST, agent);
    const replacement = new FakeAgent();
    registry.register(HOST, replacement, "token-1");
    registry.noteWelcomed(HOST, replacement);
    expect(replacement.terminalFrames()).toEqual([{ type: "open", termId: addressOf(`${id}:legacy`), target: { kind: "session", backend: "tmux", tmuxId: "$9", session: "main", cols: 120, rows: 40 } }]);
  });

  it("[TC-PDTERM-167] a tmux pane the host reopened as native reattaches the native UUID and keeps its name", () => {
    registry.setTerminalAbility(HOST, { nativeSessions: true, screenProtocol: 1 });
    const browser = new FakeBrowser();
    const id = connect(browser);
    relay.handleClientFrame(id, { type: "open", termId: "s12", target: { kind: "session", backend: "tmux", tmuxId: "$0", session: "claude-1", cols: 80, rows: 24 } });
    expect(agent.terminalFrames().at(-1)).toMatchObject({ target: { tmuxId: "$0", session: "claude-1" } });
    const sessionId = "d5ac0000-0000-4000-8000-000000000001";
    relay.handleAgentFrame(HOST, { type: "ready", termId: addressOf(`${id}:s12`), pid: 7, backend: "native", sessionId, restored: { reason: "reboot" } });
    expect(browser.frames.at(-1)).toEqual({ type: "ready", termId: "s12", pid: 7, backend: "native", sessionId, restored: { reason: "reboot" } });
    registry.unregister(HOST, agent);
    const replacement = new FakeAgent();
    registry.register(HOST, replacement, "token-1");
    registry.noteWelcomed(HOST, replacement);
    registry.setTerminalAbility(HOST, { nativeSessions: true, screenProtocol: 1 });
    const [reopen] = replacement.terminalFrames() as Array<{ target: Record<string, unknown> }>;
    expect(reopen?.target).toEqual({ kind: "session", backend: "native", session: "claude-1", sessionId, intent: "attach", cols: 80, rows: 24 });
  });

  it("[TC-PDTERM-178] a refused native open frees the pane so the same slot can reopen by name", () => {
    registry.setTerminalAbility(HOST, { nativeSessions: true, screenProtocol: 1 });
    const browser = new FakeBrowser();
    const id = connect(browser);
    const gone = "d5ac0000-0000-4000-8000-000000000002";
    relay.handleClientFrame(id, { type: "open", termId: "s14", target: { kind: "session", backend: "native", session: "w2", sessionId: gone, intent: "attach", cols: 80, rows: 24 } });
    relay.handleAgentFrame(HOST, { type: "error", termId: addressOf(`${id}:s14`), message: "SESSION_NOT_FOUND" });
    expect(browser.frames.at(-1)).toEqual({ type: "error", termId: "s14", message: "SESSION_NOT_FOUND" });
    const before = agent.terminalFrames().length;
    relay.handleClientFrame(id, { type: "open", termId: "s14", target: { kind: "session", backend: "native", session: "w2", intent: "ensure", cols: 80, rows: 24 } });
    expect(browser.frames.at(-1)).not.toEqual({ type: "error", termId: "s14", message: "terminal already open" });
    expect(agent.terminalFrames()).toHaveLength(before + 1);
    expect(agent.terminalFrames().at(-1)).toMatchObject({ type: "open", target: { session: "w2", intent: "ensure" } });
  });

  it("[TC-PDTERM-022] reconnects a slow native viewer instead of losing screen updates", () => {
    registry.setTerminalAbility(HOST, { nativeSessions: true, screenProtocol: 1 });
    const browser = new FakeBrowser();
    const id = connect(browser);
    relay.handleClientFrame(id, { type: "open", termId: "native", target: { backend: "native", intent: "create", session: "same" } });
    browser.bufferedAmount = 100_000;
    relay.handleAgentFrame(HOST, { type: "screen", termId: addressOf(`${id}:native`), data: "snapshot", sequence: 1, cols: 40, rows: 12, canvasCols: 120, canvasRows: 40, x: 0, y: 0, follow: true });
    expect(browser.closed).not.toBeNull();
    expect(browser.frames.filter(frame => frame.type === "screen")).toHaveLength(0);
    expect(agent.terminalFrames().at(-1)).toEqual({ type: "close", termId: addressOf(`${id}:native`) });
  });

  it("[TC-PDTERM-051] namespaces termIds per browser connection so two tabs cannot address each other", () => {
    const alice = new FakeBrowser();
    const bob = new FakeBrowser();
    const aliceId = connect(alice, "user-1");
    const bobId = connect(bob, "user-2");

    // Both tabs picked the SAME id — the classic collision.
    relay.handleClientFrame(aliceId, openFrame("t1"));
    relay.handleClientFrame(bobId, openFrame("t1"));

    const forwarded = agent.terminalFrames();
    expect(forwarded).toHaveLength(2);
    const [first, second] = forwarded;
    expect(first?.termId).toBe(addressOf(`${aliceId}:t1`));
    expect(second?.termId).toBe(addressOf(`${bobId}:t1`));
    expect(first?.termId).not.toBe(second?.termId);
    // Every namespaced id still fits the protocol's 64-char cap.
    for (const frame of forwarded) expect(frame.termId.length).toBeLessThanOrEqual(64);

    // Output for Alice's pane reaches Alice only, under her own id.
    relay.handleAgentFrame(HOST, { type: "output", termId: addressOf(`${aliceId}:t1`), data: "hello", dropped: 0 });
    expect(alice.frames).toEqual([{ type: "output", termId: "t1", data: "hello", dropped: 0 }]);
    expect(bob.frames).toEqual([]);

    // Bob cannot reach Alice's PTY by guessing her namespaced id either: his frame
    // is rewritten with HIS prefix, so it addresses a pane he owns (or none).
    relay.handleClientFrame(bobId, { type: "input", termId: "t1", data: "whoami\n" });
    expect(agent.terminalFrames().at(-1)?.termId).toBe(addressOf(`${bobId}:t1`));
  });

  it("[TC-PDTERM-052] relays input, resize and output both ways", () => {
    const browser = new FakeBrowser();
    const id = connect(browser);
    relay.handleClientFrame(id, openFrame("pane"));

    relay.handleClientFrame(id, { type: "input", termId: "pane", data: "ls\n" });
    relay.handleClientFrame(id, { type: "resize", termId: "pane", cols: 100, rows: 30 });

    const forwarded = agent.terminalFrames();
    expect(forwarded.map((frame) => frame.type)).toEqual(["open", "input", "resize"]);
    expect(forwarded[1]).toMatchObject({ type: "input", data: "ls\n", termId: addressOf(`${id}:pane`) });
    expect(forwarded[2]).toMatchObject({ type: "resize", cols: 100, rows: 30 });

    relay.handleAgentFrame(HOST, { type: "ready", termId: addressOf(`${id}:pane`), pid: 4242 });
    relay.handleAgentFrame(HOST, { type: "output", termId: addressOf(`${id}:pane`), data: "file.txt\n", dropped: 0 });
    expect(browser.frames).toEqual([
      { type: "ready", termId: "pane", pid: 4242 },
      { type: "output", termId: "pane", data: "file.txt\n", dropped: 0 },
    ]);
  });

  it("[TC-PDTERM-204] relays a passive open, a resize that takes the session and the size frame untouched", () => {
    const browser = new FakeBrowser();
    const id = connect(browser);
    relay.handleClientFrame(id, { type: "open", termId: "pane", target: { kind: "session", session: "main", cols: 120, rows: 40, passive: true } });
    relay.handleClientFrame(id, { type: "resize", termId: "pane", cols: 100, rows: 30, take: true });

    const forwarded = agent.terminalFrames();
    expect(forwarded[0]).toMatchObject({ type: "open", target: { passive: true } });
    expect(forwarded[1]).toEqual({ type: "resize", termId: addressOf(`${id}:pane`), cols: 100, rows: 30, take: true });

    relay.handleAgentFrame(HOST, { type: "ready", termId: addressOf(`${id}:pane`), pid: 4242 });
    relay.handleAgentFrame(HOST, { type: "size", termId: addressOf(`${id}:pane`), cols: 132, rows: 40, owner: false });
    expect(browser.frames.at(-1)).toEqual({ type: "size", termId: "pane", cols: 132, rows: 40, owner: false });
  });

  it("[TC-PDTERM-256] hands a copied text to the one pane it was sent to, and to no pane that only views", () => {
    const [user, other, viewer] = [new FakeBrowser(), new FakeBrowser(), new FakeBrowser()];
    const userId = connect(user);
    const otherId = connect(other, "user-2");
    relay.handleClientFrame(userId, openFrame("pane"));
    relay.handleClientFrame(userId, openFrame("second"));
    relay.handleClientFrame(otherId, openFrame("pane"));
    const viewerId = relay.openConnection({ socket: viewer, hostId: HOST, hostLabel: "build-01", principal: principal("viewer"), bufferBytes: 65_536, team: true });
    const grant = { readOnly: true, sessionId: "", via: { teamId: "t1", level: "view" as const, homeScope: "personal:owner" } };
    relay.handleClientFrame(viewerId, openFrame("pane"), grant);

    const text = "copied \u{1F389}\n".repeat(20_000); // larger than the output buffer, which does not apply to it
    for (const id of [userId, viewerId]) relay.handleAgentFrame(HOST, { type: "clipboard", termId: addressOf(`${id}:pane`), text });
    relay.handleAgentFrame(OTHER_HOST, { type: "clipboard", termId: addressOf(`${otherId}:pane`), text: "from another host" });
    // The viewer's pane is open and is sent what it may see.
    relay.handleAgentFrame(HOST, { type: "output", termId: addressOf(`${viewerId}:pane`), data: "seen", dropped: 0 });

    expect(user.frames).toEqual([{ type: "clipboard", termId: "pane", text }]);
    expect(other.frames).toEqual([]);
    expect(viewer.frames).toEqual([{ type: "output", termId: "pane", data: "seen", dropped: 0 }]);
    expect([user.closed, other.closed, viewer.closed]).toEqual([null, null, null]);
  });

  it("[TC-PDTERM-255] writes a copied text to no log and no audit record, also when the browser cannot be reached", () => {
    const written: string[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((name) => spyOn(console, name).mockImplementation((...line: unknown[]) => { written.push(line.map(String).join(" ")); }));
    const streams = [process.stdout, process.stderr].map((stream) => spyOn(stream, "write").mockImplementation((line: unknown) => { written.push(String(line)); return true; }));
    try {
      const browser = new FakeBrowser();
      const id = connect(browser);
      relay.handleClientFrame(id, openFrame("pane"));
      relay.handleAgentFrame(HOST, { type: "clipboard", termId: addressOf(`${id}:pane`), text: "copied-secret" });
      expect(browser.types()).toEqual(["clipboard"]);
      browser.send = () => { throw new Error("gone"); };
      relay.handleAgentFrame(HOST, { type: "clipboard", termId: addressOf(`${id}:pane`), text: "copied-secret" });
      relay.handleClientFrame(id, { type: "close", termId: "pane" });
    } finally {
      for (const spy of [...spies, ...streams]) spy.mockRestore();
    }
    // The failed send is logged, which shows that the log was being read.
    expect(written.join("\n")).toContain("Send to browser failed");
    expect(written.join("\n")).not.toContain("copied-secret");
    expect(audits.map((entry) => entry.action)).toContain("terminal.close");
    expect(JSON.stringify(audits)).not.toContain("copied-secret");
  });

  it("[TC-PDTERM-053] errors instead of hanging: offline host, unknown pane, duplicate open, bad frame", () => {
    const browser = new FakeBrowser();
    const id = connect(browser);

    // Unknown pane — the pane ends cleanly, the socket (and its other panes) live on.
    relay.handleClientFrame(id, { type: "input", termId: "ghost", data: "x" });
    expect(browser.frames).toEqual([
      { type: "error", termId: "ghost", message: "unknown terminal" },
      { type: "exit", termId: "ghost", code: null },
    ]);
    expect(browser.closed).toBeNull();

    // Malformed frame and an out-of-charset termId are answered, never ignored.
    browser.frames.length = 0;
    relay.handleClientFrame(id, { type: "nope" });
    relay.handleClientFrame(id, { type: "input", termId: "../etc", data: "x" });
    expect(browser.types()).toEqual(["error", "error"]);

    // Duplicate open on the same id.
    browser.frames.length = 0;
    relay.handleClientFrame(id, openFrame("dup"));
    relay.handleClientFrame(id, openFrame("dup"));
    expect(browser.frames.at(-1)).toEqual({ type: "error", termId: "dup", message: "terminal already open" });

    // A transport close preserves the browser's pane for its reconnect loop.
    // Sending an error first permanently releases it before onclose can retry.
    const offline = new FakeBrowser();
    const offlineId = connect(offline, "user-1", OTHER_HOST);
    relay.handleClientFrame(offlineId, openFrame("t1"));
    expect(offline.frames).toEqual([]);
    expect(offline.closed).toEqual({ code: 4001, reason: "host offline" });
    expect(relay.paneCount(offlineId)).toBe(0);
  });

  it("[TC-PDTERM-054] closing the browser socket closes its PTYs on the agent", () => {
    const browser = new FakeBrowser();
    const id = connect(browser);
    relay.handleClientFrame(id, openFrame("a"));
    relay.handleClientFrame(id, openFrame("b"));
    expect(relay.paneCount(id)).toBe(2);

    relay.closeConnection(id);

    const closes = agent.terminalFrames().filter((frame) => frame.type === "close");
    expect(closes.map((frame) => frame.termId).sort()).toEqual([addressOf(`${id}:a`), addressOf(`${id}:b`)]);
    expect(relay.connectionCount()).toBe(0);
    // A pane left running on the host after its browser is gone is a leaked shell.
    expect(audits.filter((entry) => entry.action === "terminal.close")).toHaveLength(2);
  });

  it("[TC-PDTERM-054] an agent disconnect holds the panes instead of ending them", () => {
    /**
     * ⚠ THIS USED TO ASSERT `error` + `exit`, AND THAT WAS THE WRONG HALF OF THE TRUTH. The old
     * PTY ids really are dead when an agent goes away — but the default target is a MULTIPLEXER
     * SESSION on the host, which is not. The browser's own socket never dropped either, so
     * nothing on that side re-opened anything and the pane stayed frozen until the person
     * reloaded the page. Reported from a phone, where it looks exactly like a gesture that does
     * nothing.
     */
    const browser = new FakeBrowser();
    const id = connect(browser);
    relay.handleClientFrame(id, openFrame("a"));
    browser.frames.length = 0;

    registry.unregister(HOST, agent);

    // Nothing is said and nothing is ended: the session is still running on the host.
    expect(browser.frames).toEqual([]);
    expect(relay.paneCount(id)).toBe(1);
    expect(browser.closed).toBeNull();
  });

  it("[TC-PDTERM-054] refuses input while the agent is away", () => {
    // The id it would be addressed to exists on no host, and a `resize` for it would come back as
    // an error frame that ends the very pane this hold exists to keep.
    const browser = new FakeBrowser();
    const id = connect(browser);
    relay.handleClientFrame(id, openFrame("a"));
    registry.unregister(HOST, agent);

    relay.handleClientFrame(id, { type: "input", termId: "a", data: "ls\r" });
    expect(agent.terminalFrames().filter((frame) => frame.type === "input")).toHaveLength(0);
    expect(browser.types()).toEqual([]);
  });

  it("[TC-PDTERM-054] re-opens the waiting panes when an agent attaches again", () => {
    const browser = new FakeBrowser();
    const id = connect(browser);
    relay.handleClientFrame(id, openFrame("a"));
    browser.frames.length = 0;
    registry.unregister(HOST, agent);

    const returned = new FakeAgent();
    registry.register(HOST, returned, "token-1");
    registry.noteWelcomed(HOST, returned);

    // The SAME open frame, so the namespaced id and the target are the ones the pane had: a
    // session target reattaches the multiplexer and the work comes back with it.
    const opens = returned.terminalFrames().filter((frame) => frame.type === "open");
    expect(opens).toHaveLength(1);
    expect(opens[0]?.termId).toBe(addressOf(`${id}:a`));
    expect(relay.paneCount(id)).toBe(1);
    // And the browser is not told anything: from its side the pane simply resumes.
    expect(browser.types()).toEqual([]);

    // Typing works again.
    relay.handleClientFrame(id, { type: "input", termId: "a", data: "ls\r" });
    expect(returned.terminalFrames().filter((frame) => frame.type === "input")).toHaveLength(1);
  });

  it("[TC-PDTERM-054] a replaced agent re-opens them on the new socket", () => {
    const browser = new FakeBrowser();
    const id = connect(browser);
    relay.handleClientFrame(id, openFrame("a"));
    browser.frames.length = 0;

    // The agent process restarted: its new socket knows nothing about the old PTY ids, which is
    // exactly why the pane has to be opened again rather than ended.
    const replacement = new FakeAgent();
    registry.register(HOST, replacement, "token-1");
    registry.noteWelcomed(HOST, replacement);

    expect(replacement.terminalFrames().filter((frame) => frame.type === "open")).toHaveLength(1);
    expect(relay.paneCount(id)).toBe(1);
    expect(browser.types()).toEqual([]);
  });

  it("[TC-PDTERM-054] closes the transport after the grace period so the browser keeps retrying", async () => {
    const browser = new FakeBrowser();
    const id = connect(browser);
    relay.setGracePeriod(10);
    relay.handleClientFrame(id, openFrame("a"));
    browser.frames.length = 0;

    registry.unregister(HOST, agent);
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(browser.frames).toEqual([]);
    expect(relay.paneCount(id)).toBe(0);
    expect(browser.closed).toEqual({ code: 4001, reason: "host offline" });
    expect(relay.connectionCount()).toBe(0);
  });

  it("[TC-PDTERM-055] bounds in-flight output and passes the agent's dropped count through untouched", () => {
    const browser = new FakeBrowser();
    const id = connect(browser, "user-1", HOST, 1000);
    relay.handleClientFrame(id, openFrame("t1"));

    // Agent-reported drops are forwarded verbatim — that number is the agent's.
    relay.handleAgentFrame(HOST, { type: "output", termId: addressOf(`${id}:t1`), data: "ok", dropped: 77 });
    expect(browser.frames.at(-1)).toEqual({ type: "output", termId: "t1", data: "ok", dropped: 77 });

    // Browser stops reading: the queue is what grows until the process dies.
    browser.bufferedAmount = 990;
    relay.handleAgentFrame(HOST, { type: "output", termId: addressOf(`${id}:t1`), data: "x".repeat(50), dropped: 0 });
    relay.handleAgentFrame(HOST, { type: "output", termId: addressOf(`${id}:t1`), data: "y".repeat(30), dropped: 0 });
    expect(browser.frames).toHaveLength(1); // nothing queued while over budget

    // It drains: one relay-originated notice reports what the RELAY dropped, then
    // normal delivery resumes with the agent's own count intact.
    browser.bufferedAmount = 0;
    relay.handleAgentFrame(HOST, { type: "output", termId: addressOf(`${id}:t1`), data: "z", dropped: 5 });
    expect(browser.frames.slice(1)).toEqual([
      { type: "output", termId: "t1", data: "", dropped: 80 },
      { type: "output", termId: "t1", data: "z", dropped: 5 },
    ]);
  });

  it("[TC-PDTERM-056] records terminal open and close in the audit trail", () => {
    const browser = new FakeBrowser();
    const id = connect(browser, "user-7");
    relay.handleClientFrame(id, openFrame("t1"));

    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: "terminal.open",
      actorId: "user-7",
      actorEmail: "user-7@example.com",
      targetType: "host",
      targetId: HOST,
      targetLabel: "build-01",
      metadata: { termId: "t1", kind: "session", session: "main" },
    });

    relay.handleClientFrame(id, { type: "close", termId: "t1" });
    expect(audits.at(-1)).toMatchObject({ action: "terminal.close", actorId: "user-7", targetId: HOST });
    expect(agent.terminalFrames().at(-1)).toMatchObject({ type: "close", termId: addressOf(`${id}:t1`) });
    expect(relay.paneCount(id)).toBe(0);
  });

  it("[TC-PDTERM-196] every terminal audit row carries the address of the browser that opened the connection", () => {
    registry.setTerminalAbility(HOST, { nativeSessions: true, screenProtocol: 1 });
    const browser = new FakeBrowser();
    const id = connect(browser, "user-1", HOST, 65_536, "203.0.113.7");
    relay.handleClientFrame(id, openFrame("t1"));
    relay.handleClientFrame(id, openFrame("t2"));
    relay.handleClientFrame(id, { type: "close", termId: "t1" });
    // The agent restarts: the held pane is reopened and audited again.
    registry.unregister(HOST, agent);
    const back = new FakeAgent();
    registry.register(HOST, back, "token-1");
    registry.noteWelcomed(HOST, back);
    registry.setTerminalAbility(HOST, { nativeSessions: true, screenProtocol: 1 });
    // The host ends a pane, then the socket drops with one still open.
    relay.handleAgentFrame(HOST, { type: "exit", termId: addressOf(`${id}:t2`), code: 0 });
    relay.handleClientFrame(id, openFrame("t3"));
    relay.closeConnection(id);

    const outcomes = audits.map((entry) => `${entry.action}:${String((entry.metadata as { outcome?: string }).outcome)}`);
    expect(outcomes).toContain("terminal.open:agent-reattached");
    expect(outcomes).toContain("terminal.close:closed");
    expect(outcomes).toContain("terminal.close:exited");
    expect(outcomes).toContain("terminal.close:socket-closed");
    expect(audits.length).toBeGreaterThanOrEqual(7);
    expect(audits.map((entry) => entry.ip)).toEqual(audits.map(() => "203.0.113.7"));
  });

  it("[TC-PDTERM-196] a connection opened without an address records null, not an invented one", () => {
    const browser = new FakeBrowser();
    const id = connect(browser, "user-1", HOST, 65_536);
    relay.handleClientFrame(id, openFrame("t1"));
    relay.closeConnection(id);
    expect(audits).toHaveLength(2);
    expect(audits.map((entry) => entry.ip)).toEqual([null, null]);
  });

  it("[TC-PDTERM-051] drops an agent frame whose host does not match the connection", () => {
    const browser = new FakeBrowser();
    const id = connect(browser);
    relay.handleClientFrame(id, openFrame("t1"));
    browser.frames.length = 0;

    // Same namespaced id, wrong host — defence in depth behind the namespace.
    relay.handleAgentFrame(OTHER_HOST, { type: "output", termId: addressOf(`${id}:t1`), data: "leak", dropped: 0 });
    // And an id that belongs to no connection at all.
    relay.handleAgentFrame(HOST, { type: "output", termId: "deadbeef:t1", data: "leak", dropped: 0 });
    relay.handleAgentFrame(HOST, { type: "output", termId: "no-prefix", data: "leak", dropped: 0 });

    expect(browser.frames).toEqual([]);
  });

  it("[TC-PDTERM-053] reconnects when the agent vanishes before a disconnect notification", () => {
    const browser = new FakeBrowser();
    const id = connect(browser);
    relay.handleClientFrame(id, openFrame("t1"));
    browser.frames.length = 0;

    // Socket gone without a close frame (process killed): the next keystroke must
    // not disappear silently.
    relay.detach();
    registry.unregister(HOST, agent);
    relay.handleClientFrame(id, { type: "input", termId: "t1", data: "x" });

    expect(browser.frames).toEqual([]);
    expect(browser.closed).toEqual({ code: 4001, reason: "host offline" });
    expect(relay.paneCount(id)).toBe(0);
    expect(relay.connectionCount()).toBe(0);
  });
});
