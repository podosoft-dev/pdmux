/**
 * A mouse report in the older encoding goes to the host as numbers, and only where the host said it
 * takes them. Anywhere else it is dropped: sent as text, its program would read other characters.
 */
import { describe, expect, it } from "vitest";
import { TerminalRelay, type RelaySocket } from "$lib/dashboard/terminal-relay";
import { SlotWire } from "./slot-wire";

class Socket implements RelaySocket {
  private readonly wire = new SlotWire();
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly sent: Record<string, unknown>[] = [];
  send(data: string): void { this.sent.push(this.wire.fromPage(data)); }
  close(): void { this.readyState = 3; }
  accept(): void { this.readyState = 1; this.onopen?.(); }
  drop(): void { this.readyState = 3; this.onclose?.({ code: 1006 }); }
  deliver(frame: unknown): void { this.onmessage?.(this.wire.toPage(frame)); }
  /** What was sent after the open. */
  input(): Record<string, unknown>[] { return this.sent.filter((frame) => frame.type !== "open"); }
}

const click = { button: 0, x: 223, y: 5 };

function pane(ready: Record<string, unknown>) {
  const sockets: Socket[] = [];
  const timers: (() => void)[] = [];
  const copies: string[] = [];
  const relay = new TerminalRelay({
    url: "ws://test/terminal/ws",
    createSocket: () => { const socket = new Socket(); sockets.push(socket); return socket; },
    schedule: (run) => timers.push(run),
    cancel: () => undefined,
    now: () => 1_000_000,
    onClipboard: (text) => copies.push(text),
  });
  const connection = relay.open({ slotId: "s1", hostId: "h1", kind: "session", session: "work", backend: "native", intent: "attach", cols: 230, rows: 40 });
  const last = (): Socket => sockets[sockets.length - 1]!;
  const start = (more: Record<string, unknown>): void => {
    last().accept();
    last().deliver({ type: "ready", termId: "s1", pid: 1, ...more });
  };
  start(ready);
  return { connection, last, start, timers, copies };
}

describe("[TC-PDTERM-280] a click for a program without SGR", () => {
  it("[TC-PDTERM-280] goes to a host that takes it as three numbers, and is a use of the pane", () => {
    const at = pane({ mouse: true });
    at.last().deliver({ type: "clipboard", termId: "s1", text: "nobody used this pane" });
    at.connection.mouse?.({ ...click, button: 64 });
    at.last().deliver({ type: "clipboard", termId: "s1", text: "the wheel is no use" });
    at.connection.mouse?.(click);
    at.last().deliver({ type: "clipboard", termId: "s1", text: "copied" });
    expect(at.last().input()).toEqual([
      { type: "mouse", termId: "s1", button: 64, x: 223, y: 5 },
      { type: "mouse", termId: "s1", ...click },
    ]);
    expect(at.copies).toEqual(["copied"]);
  });

  it("[TC-PDTERM-280] is not sent for a pane that was closed", () => {
    const at = pane({ mouse: true });
    at.connection.close();
    const before = at.last().sent.length;
    at.connection.mouse?.(click);
    expect(at.last().sent).toHaveLength(before);
  });
});

describe("[TC-PDTERM-282] a host that does not say it takes mouse reports", () => {
  it.each([[{}], [{ mouse: false }]])("[TC-PDTERM-282] is sent none, as text neither: %j", (ready) => {
    const at = pane(ready);
    at.connection.mouse?.(click);
    expect(at.last().input()).toEqual([]);
    at.connection.send("x");
    expect(at.last().input()).toEqual([{ type: "input", termId: "s1", data: "x" }]);
  });

  it("[TC-PDTERM-282] is asked again on every connection: an older one may answer next", () => {
    const at = pane({ mouse: true });
    const first = at.last();
    first.drop();
    for (let turn = 0; turn < 5 && at.last() === first; turn += 1) at.timers.splice(0).forEach((run) => run());
    expect(at.last()).not.toBe(first);
    at.last().accept();
    at.connection.mouse?.(click);
    expect(at.last().input()).toEqual([]);
    at.last().deliver({ type: "ready", termId: "s1", pid: 1 });
    at.connection.mouse?.(click);
    expect(at.last().input()).toEqual([]);
  });
});
