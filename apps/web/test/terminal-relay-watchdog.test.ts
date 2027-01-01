/**
 * The relay notices a socket that stopped answering, and words its notices in the current language.
 *
 * A proxy that disappears without closing the TCP connection leaves the browser's socket OPEN and
 * silent: no `close`, no `error`, and every keystroke vanishes. Only the page asking — and the
 * server answering — can tell that apart from a quiet terminal.
 */
import { describe, expect, it } from "vitest";
import { TerminalRelay, type RelayMessages, type RelaySocket } from "$lib/dashboard/terminal-relay";
import { relayMessages } from "$lib/dashboard/wording";
import type { Messages } from "$lib/i18n/messages";
import english from "$lib/i18n/catalogs/app/en.json";
import korean from "$lib/i18n/catalogs/app/ko.json";
import { SlotWire } from "./slot-wire";

class FakeSocket implements RelaySocket {
  private readonly wire = new SlotWire();
  readyState = 0;
  readonly sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  send(data: string): void { this.sent.push(JSON.stringify(this.wire.fromPage(data))); }
  close(): void { this.closed = true; this.readyState = 3; }
  accept(): void { this.readyState = 1; this.onopen?.(); }
  deliver(frame: unknown): void { this.onmessage?.(this.wire.toPage(frame)); }
  pings(): number { return this.sent.filter((line) => (JSON.parse(line) as { type?: string }).type === "ping").length; }
}

const PING = 1_000;

/** `slowest`: the shortest delay the browser grants a timer, as it does to a hidden tab. */
function harness(messages?: Partial<RelayMessages> | (() => Partial<RelayMessages>), slowest = 0) {
  let clock = 0;
  const sockets: FakeSocket[] = [];
  const timers: { at: number; fn: () => void; id: number }[] = [];
  let nextId = 1;
  const relay = new TerminalRelay({
    url: "ws://test/terminal/ws",
    createSocket: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
    ...(messages ? { messages } : {}),
    now: () => clock,
    pingIntervalMs: PING,
    random: () => 0.5,
    schedule: (fn, ms) => { const id = nextId++; timers.push({ at: clock + Math.max(ms, slowest), fn, id }); return id; },
    cancel: (handle) => { const index = timers.findIndex((timer) => timer.id === handle); if (index >= 0) timers.splice(index, 1); },
  });
  /** Move the clock, running every timer that falls due on the way, in order. */
  const advance = (ms: number): void => {
    const end = clock + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const next = timers[0];
      if (!next || next.at > end) break;
      timers.shift();
      clock = next.at;
      next.fn();
    }
    clock = end;
  };
  return { relay, sockets, advance };
}

const target = { slotId: "t1", hostId: "h1", kind: "session" as const, session: "main", cols: 80, rows: 24 };

describe("[TC-PDWEB-048] an open terminal socket is pinged", () => {
  it("sends an application ping every interval while the socket is open, and none before it opens", () => {
    const { relay, sockets, advance } = harness();
    relay.open(target);
    const socket = sockets[0]!;
    advance(PING * 3);
    expect(socket.pings()).toBe(0);
    socket.accept();
    advance(PING * 3);
    expect(socket.pings()).toBe(3);
    expect(JSON.parse(socket.sent.at(-1)!)).toMatchObject({ type: "ping", termId: "" });
    relay.dispose();
  });
});

describe("[TC-PDWEB-049] a socket whose server stopped answering is replaced", () => {
  it("drops a half-open socket once its server has answered a ping and then gone quiet", () => {
    const { relay, sockets, advance } = harness({ reconnecting: "relay lost" });
    const connection = relay.open(target);
    const chunks: string[] = [];
    connection.onData((chunk) => chunks.push(chunk));
    const socket = sockets[0]!;
    socket.accept();
    socket.deliver({ type: "ready", termId: "t1", pid: 1 });
    advance(PING);
    socket.deliver({ type: "pong", termId: "" });
    expect(relay.statusOf("h1")).toBe("open");

    // Nothing more arrives — not a pong, not output. The socket still says OPEN.
    advance(PING * 3);
    expect(socket.closed).toBe(true);
    expect(relay.statusOf("h1")).toBe("reconnecting");
    expect(chunks.join("")).toContain("relay lost");
    advance(PING * 10);
    expect(sockets.length).toBeGreaterThan(1);
    relay.dispose();
  });

  it("counts any frame as life, so a busy pane is not dropped for a late pong", () => {
    const { relay, sockets, advance } = harness();
    relay.open(target);
    const socket = sockets[0]!;
    socket.accept();
    socket.deliver({ type: "pong", termId: "" });
    for (let step = 0; step < 10; step += 1) {
      advance(PING);
      socket.deliver({ type: "output", termId: "t1", data: "x", dropped: 0 });
    }
    expect(socket.closed).toBe(false);
    relay.dispose();
  });

  it("never drops a socket whose server has not answered a single ping (an older server)", () => {
    const { relay, sockets, advance } = harness();
    relay.open(target);
    const socket = sockets[0]!;
    socket.accept();
    advance(PING * 20);
    expect(socket.closed).toBe(false);
    expect(socket.pings()).toBe(20);
    relay.dispose();
  });
});

/** A hidden tab runs its timers once a minute while the ping interval is ten seconds. */
const HIDDEN = PING * 6;

describe("[TC-PDWEB-609] a hidden tab keeps the terminals its server answers for", () => {
  it("does not drop a quiet socket whose every ping was answered at once", () => {
    const { relay, sockets, advance } = harness(undefined, HIDDEN);
    relay.open(target);
    const socket = sockets[0]!;
    const send = socket.send.bind(socket);
    socket.send = (data: string): void => {
      send(data);
      if ((JSON.parse(data) as { type?: string }).type === "ping") socket.deliver({ type: "pong", termId: "" });
    };
    socket.accept();
    socket.deliver({ type: "ready", termId: "t1", pid: 1 });

    advance(HIDDEN * 60);
    expect(socket.pings()).toBe(60);
    expect(socket.closed).toBe(false);
    expect(sockets).toHaveLength(1);
    expect(relay.statusOf("h1")).toBe("open");
    relay.dispose();
  });
});

describe("[TC-PDWEB-610] a hidden tab still replaces a socket whose server went away", () => {
  it("drops it at the first tick after a ping that nothing answered, and dials again", () => {
    const { relay, sockets, advance } = harness(undefined, HIDDEN);
    relay.open(target);
    const socket = sockets[0]!;
    socket.accept();
    advance(HIDDEN);
    socket.deliver({ type: "pong", termId: "" });

    advance(HIDDEN);
    expect(socket.closed).toBe(false);
    advance(HIDDEN);
    expect(socket.closed).toBe(true);
    advance(HIDDEN);
    expect(sockets).toHaveLength(2);
    relay.dispose();
  });
});

describe("[TC-PDWEB-050] relay notices follow the current language", () => {
  it("reads the wording when it writes a notice, not when the relay was created", () => {
    let locale: "en" | "ko" = "en";
    const { relay, sockets } = harness(() => relayMessages((locale === "en" ? english : { ...english, ...korean }) as unknown as Messages));
    const connection = relay.open(target);
    const chunks: string[] = [];
    connection.onData((chunk) => chunks.push(chunk));
    const socket = sockets[0]!;
    socket.accept();
    socket.deliver({ type: "ready", termId: "t1", pid: 1 });
    locale = "ko";
    socket.readyState = 3;
    socket.onclose?.({ code: 1006 });
    expect(chunks.join("")).toContain(korean.dash.terminal.reconnecting);
    expect(chunks.join("")).not.toContain(english.dash.terminal.reconnecting);
    relay.dispose();
  });

  it("wraps the relay's own error in the reader's language instead of writing it bare", () => {
    const { relay, sockets } = harness(() => relayMessages({ ...english, ...korean } as unknown as Messages));
    const connection = relay.open(target);
    const chunks: string[] = [];
    connection.onData((chunk) => chunks.push(chunk));
    const socket = sockets[0]!;
    socket.accept();
    socket.deliver({ type: "error", termId: "t1", message: "unknown terminal" });
    const text = chunks.join("");
    expect(text).toContain(korean.dash.terminal.failed.replace("{message}", "unknown terminal"));
    relay.dispose();
  });
});
