import { describe, expect, it } from "vitest";
import { TerminalRelay, type RelaySocket } from "$lib/dashboard/terminal-relay";

const SESSION = "11111111-2222-4333-8444-555555555555";
/** How often a pane asks again before it believes the answer. */
const ASKS = 5;

/**
 * A host behind the API relay, as far as this answer goes: `starting` is an agent that was not welcomed yet, `without` one
 * that has no native sessions. Both answer alike, and the relay forgets the pane it passed the refusal on for: a frame for
 * a pane it does not know is answered with an error and an exit.
 */
class Host {
  agent: "starting" | "native" | "without" = "native";
  readonly received: Array<Record<string, unknown>> = [];
  private readonly open = new Set<string>();
  private readonly late: Array<Record<string, unknown>> = [];
  socket: FakeSocket | null = null;

  frame(socket: FakeSocket, frame: Record<string, unknown>): void {
    const termId = String(frame.termId);
    this.received.push(frame);
    if (frame.type === "ping") return;
    if (frame.type === "open") return this.opened(socket, termId);
    if (this.open.has(termId)) { if (frame.type === "close") this.open.delete(termId); return; }
    this.late.push({ type: "error", termId, message: "unknown terminal" }, { type: "exit", termId, code: null });
  }

  opened(socket: FakeSocket, termId: string): void {
    if (this.agent === "native") {
      this.open.add(termId);
      socket.deliver({ type: "ready", termId, pid: 1, backend: "native", sessionId: SESSION });
      return;
    }
    this.open.delete(termId);
    socket.deliver({ type: "error", termId, message: "NATIVE_SESSIONS_UNSUPPORTED" });
  }

  /** The agent restarts: the API relay reopens the panes by itself, over a page socket that never dropped. */
  restarted(agent: "starting" | "native"): void {
    this.agent = agent;
    for (const termId of [...this.open]) this.opened(this.socket!, termId);
  }

  /** What the relay says to frames that were on their way. */
  deliverLate(): void { for (const frame of this.late.splice(0)) this.socket!.deliver(frame); }
  /** The id the pane was opened under last: another one each time. */
  addressOf(): string { return String(this.received.findLast((frame) => frame.type === "open")?.termId); }
  sent(type: string): number { return this.received.filter((frame) => frame.type === type).length; }
}

class FakeSocket implements RelaySocket {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(private readonly host: Host) {}
  send(data: string): void { this.host.frame(this, JSON.parse(data) as Record<string, unknown>); }
  close(): void { this.readyState = 3; }
  accept(): void { this.readyState = 1; this.host.socket = this; this.onopen?.(); }
  deliver(frame: unknown): void { this.onmessage?.({ data: JSON.stringify(frame) }); }
  drop(code: number): void { this.readyState = 3; this.onclose?.({ code }); }
}

function screen(saved: { sessionId?: string } = { sessionId: SESSION }, agent: Host["agent"] = "native") {
  const host = new Host();
  host.agent = agent;
  const sockets: FakeSocket[] = [];
  let timers: Array<{ fn: () => void; ms: number }> = [];
  const relay = new TerminalRelay({
    url: "ws://test/terminal/ws",
    createSocket: () => { const socket = new FakeSocket(host); sockets.push(socket); return socket; },
    messages: { reconnecting: "RELAY LOST", hostOffline: "HOST AWAY", restored: "RELAY BACK", failed: (message) => `REFUSED ${message}` },
    schedule: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; },
    cancel: (timer) => { timers = timers.filter((entry) => entry !== timer); },
    random: () => 0.5,
  });
  let text = "";
  const exits: Array<number | null> = [];
  const open = (): ReturnType<TerminalRelay["open"]> => {
    const pane = relay.open({ slotId: "t1", hostId: "h1", kind: "session", backend: "native", session: "main", ...(saved.sessionId ? { sessionId: saved.sessionId, intent: "attach" as const } : { intent: "create" as const }), cols: 80, rows: 24 });
    pane.onData((chunk) => { text += chunk; });
    pane.onExit((code) => { exits.push(code); });
    return pane;
  };
  const pane = open();
  sockets[0]!.accept();
  const due = () => timers.filter((timer) => timer.ms < 9_000);
  return {
    host, relay, sockets, pane, exits, open,
    /** Lets what is due by then happen once; says after how long. */
    pass: (within = 9_000): number[] => { const now = due().filter((timer) => timer.ms <= within); timers = timers.filter((timer) => !now.includes(timer)); for (const timer of now) timer.fn(); return now.map((timer) => timer.ms); },
    said: (word: string) => text.split(word).length - 1,
  };
}

describe("[TC-PDWEB-483] a host that says it has no native sessions while its agent starts", () => {
  it("[TC-PDWEB-483] is asked again after the page's socket came back, and the keys arrive", () => {
    const at = screen();
    at.host.agent = "starting";
    at.sockets[0]!.drop(1006);
    at.pass();
    at.sockets[1]!.accept();
    expect([at.exits, at.relay.status, at.said("REFUSED")]).toEqual([[], "reconnecting", 0]);
    at.pass();
    expect([at.exits, at.relay.status]).toEqual([[], "reconnecting"]);
    at.host.agent = "native";
    at.pass();
    expect([at.exits, at.relay.status, at.said("RELAY LOST"), at.said("RELAY BACK")]).toEqual([[], "open", 1, 1]);
    expect(at.host.received.at(-1)).toMatchObject({ type: "open", target: { backend: "native", sessionId: SESSION, intent: "attach" } });
    at.pane.send("ls\r");
    expect(at.host.received.at(-1)).toMatchObject({ type: "input", termId: at.host.addressOf(), data: "ls\r" });
    expect(at.pass()).toEqual([]);
  });

  it("[TC-PDWEB-483] is asked again when only the agent restarted, and a key typed meanwhile does not end the pane", () => {
    const at = screen();
    const sizes: unknown[] = [];
    at.pane.onSize?.((size) => { sizes.push(size); });
    at.sockets[0]!.deliver({ type: "size", termId: at.host.addressOf(), cols: 80, rows: 24, owner: true });
    at.pane.resize(90, 30);
    // This key reaches the relay after it passed the refusal on, and before the page has read it.
    const socket = at.sockets[0]!;
    const read = socket.onmessage;
    const unread: Array<{ data: unknown }> = [];
    socket.onmessage = (event) => { unread.push(event); };
    at.host.restarted("starting");
    at.pane.send("a");
    socket.onmessage = read;
    for (const event of unread) read!(event);
    expect([at.relay.status, at.said("RELAY LOST")]).toEqual(["reconnecting", 1]);
    expect(sizes).toEqual([null, { cols: 80, rows: 24, owner: true }, null]);
    at.host.deliverLate();
    expect(at.exits).toEqual([]);
    const before = at.host.received.length;
    at.pane.send("b");
    at.pane.resize(100, 40);
    at.pane.take?.();
    at.pane.scrollHistory?.(3);
    expect(at.host.received).toHaveLength(before);
    at.host.agent = "native";
    at.pass();
    expect(at.host.received.at(-1)).toMatchObject({ type: "open", target: { sessionId: SESSION, cols: 100, rows: 40 } });
    expect([at.exits, at.relay.status, at.said("RELAY BACK")]).toEqual([[], "open", 1]);
  });

  it("[TC-PDWEB-483] is asked again by a page loaded at that moment, and as often the next time", () => {
    const at = screen({ sessionId: SESSION }, "starting");
    for (let time = 0; time < 2; time++) {
      const waits: number[] = [];
      for (let ask = 0; ask < ASKS - 1; ask++) waits.push(...at.pass());
      at.host.agent = "native";
      waits.push(...at.pass());
      expect(waits).toEqual([500, 1000, 2000, 4000, 8000]);
      expect([at.exits, at.relay.status]).toEqual([[], "open"]);
      at.host.restarted("starting");
    }
  });

  it("[TC-PDWEB-483] is believed at once by a pane that has no session there yet", () => {
    const at = screen({}, "without");
    expect([at.exits, at.said("REFUSED NATIVE_SESSIONS_UNSUPPORTED")]).toEqual([[null], 1]);
    expect(at.pass()).toEqual([]);
    expect(at.host.sent("open")).toBe(1);
  });

  it("[TC-PDWEB-483] is believed in the end by a pane that has one, which says why and asks no more", () => {
    const at = screen({ sessionId: SESSION }, "without");
    for (let ask = 0; ask < ASKS; ask++) {
      expect([at.exits, at.said("REFUSED")]).toEqual([[], 0]);
      at.pass();
    }
    expect([at.exits, at.said("REFUSED NATIVE_SESSIONS_UNSUPPORTED"), at.host.sent("open")]).toEqual([[null], 1, ASKS + 1]);
    expect(at.pass()).toEqual([]);
    expect(at.relay.status).toBe("idle");
  });

  it("[TC-PDWEB-483] is not asked for a pane that was closed, nor twice for one opened again in its place", () => {
    const at = screen();
    at.host.restarted("starting");
    at.pane.close();
    at.host.agent = "native";
    at.open();
    at.host.deliverLate();
    expect(at.pass()).toEqual([]);
    expect([at.host.sent("close"), at.host.sent("open"), at.exits, at.relay.status]).toEqual([0, 2, [], "open"]);
    // The slot is given another pane without a word to the old one.
    at.host.restarted("starting");
    at.host.agent = "native";
    at.open();
    expect(at.pass()).toEqual([]);
    expect([at.host.sent("open"), at.relay.status]).toEqual([3, "open"]);
    at.host.restarted("starting");
    at.relay.dispose();
    expect(at.pass()).toEqual([]);
  });

  it("[TC-PDWEB-483] is asked once, by the new socket, when the socket drops while the pane waits", () => {
    const at = screen();
    at.host.restarted("starting");
    at.pass();
    at.sockets[0]!.drop(4001);
    at.host.agent = "native";
    // The socket is back before the pane would have asked again.
    expect(at.pass(500)).toEqual([500]);
    at.sockets[1]!.accept();
    expect(at.relay.status).toBe("open");
    expect(at.pass()).toEqual([]);
    expect([at.host.sent("open"), at.exits]).toEqual([3, []]);
  });
});
