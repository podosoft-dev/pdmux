/**
 * Whether a pane's input can leave now, as the relay answers it (`TerminalConnection.canSend`). A
 * phone's paste asks before it sends: a frame written while the relay is away is dropped, and a page
 * of text would be gone with nothing on screen to say so.
 */
import { describe, expect, it } from "vitest";
import { TerminalRelay, type RelaySocket } from "$lib/dashboard/terminal-relay";
import { SlotWire } from "./slot-wire";

class FakeSocket implements RelaySocket {
  private readonly wire = new SlotWire();
  readyState = 0;
  readonly sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  send(data: string): void { this.sent.push(this.wire.fromPage(data)); }
  close(): void { this.readyState = 3; }
  accept(): void { this.readyState = 1; this.onopen?.(); }
  drop(): void { this.readyState = 3; this.onclose?.({ code: 1006 }); }
  ready(termId: string): void { this.onmessage?.(this.wire.toPage({ type: "ready", termId, pid: 1, backend: "tmux" })); }
}

describe("[TC-PDTERM-290] the relay says whether a pane's input can leave", () => {
  it("[TC-PDTERM-290] only while this pane is attached on an open socket", () => {
    const sockets: FakeSocket[] = [];
    const timers: Array<() => void> = [];
    const relay = new TerminalRelay({
      url: "ws://test/terminal/ws",
      createSocket: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
      schedule: (fn) => { timers.push(fn); return fn; },
      cancel: (fn) => { const at = timers.indexOf(fn as () => void); if (at >= 0) timers.splice(at, 1); },
      random: () => 0.5,
    });
    const open = (slotId: string) => relay.open({ slotId, hostId: "h1", kind: "session", backend: "tmux", session: slotId, intent: "attach", cols: 80, rows: 24 });
    const pane = open("t1");
    const other = open("t2");
    const now = (): (boolean | undefined)[] => [pane.canSend?.(), other.canSend?.()];
    expect(now(), "the socket is not open yet").toEqual([false, false]);
    sockets[0]!.accept();
    expect(now(), "open, and the host has not answered").toEqual([false, false]);
    sockets[0]!.ready("t1");
    expect(now(), "another pane of the host that never attaches does not answer for this one").toEqual([true, false]);
    sockets[0]!.drop();
    expect(now(), "the socket is away").toEqual([false, false]);
    for (const run of timers.splice(0)) run();
    const back = sockets.at(-1)!;
    expect(back).not.toBe(sockets[0]);
    back.accept();
    expect(now(), "what is sent before the host took the pane back is dropped").toEqual([false, false]);
    back.ready("t1");
    expect(now()).toEqual([true, false]);
    pane.close();
    expect(pane.canSend?.()).toBe(false);
  });
});
