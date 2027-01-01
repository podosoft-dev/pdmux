/**
 * One size per terminal session (2026-12-14). The same session can be open on a desktop and a
 * phone at once, and a terminal has one size: the screen that last typed or pressed "fit to this
 * screen" owns it. The host tells every viewer the real size and whether it owns it (`size`).
 *
 * The relay keeps that answer per pane, forgets it with the socket that said it, and never
 * resends a box on its own: a resend on focus or reattach ("claim") moved the size every time
 * a screen was looked at. Taking the size is a person's act, `take`.
 */
import { describe, expect, it } from "vitest";
import type { TerminalSize } from "@pdmux/ui";
import { TerminalRelay, type RelaySocket } from "$lib/dashboard/terminal-relay";
import { SlotWire } from "./slot-wire";

const SESSION = "c1a10000-0000-4000-8000-000000000001";

class Socket implements RelaySocket {
  private readonly wire = new SlotWire();
  readyState = 0;
  readonly sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  send(data: string): void { this.sent.push(JSON.stringify(this.wire.fromPage(data))); }
  close(): void { this.readyState = 3; }
  accept(): void { this.readyState = 1; this.onopen?.(); }
  deliver(frame: unknown): void { this.onmessage?.(this.wire.toPage(frame)); }
  frames(type: string): Array<Record<string, unknown>> {
    return this.sent.map((line) => JSON.parse(line) as Record<string, unknown>).filter((frame) => frame.type === type);
  }
}

function relay(): { relay: TerminalRelay; sockets: Socket[]; timers: Array<() => void> } {
  const sockets: Socket[] = [];
  const timers: Array<() => void> = [];
  return {
    sockets,
    timers,
    relay: new TerminalRelay({
      url: "ws://test/terminal/ws",
      createSocket: () => { const socket = new Socket(); sockets.push(socket); return socket; },
      // Only the reconnect is run by hand (`timers`); the connect watchdog and pings never fire.
      schedule: (fn, ms) => { if (ms < 15_000) timers.push(fn); return 0; },
      cancel: () => undefined,
      random: () => 0.5,
    }),
  };
}

function openNative(subject: TerminalRelay, sockets: Socket[]) {
  const pane = subject.open({ slotId: "s1", hostId: "h1", kind: "session", session: "w2", backend: "native", sessionId: SESSION, intent: "attach", cols: 120, rows: 40 });
  sockets[0]!.accept();
  sockets[0]!.deliver({ type: "ready", termId: "s1", pid: 1, backend: "native", sessionId: SESSION });
  return pane;
}

describe("[TC-PDWEB-141] the relay keeps the host's size answer and never resizes on its own", () => {
  it("keeps each pane's size frame, replays it to a late listener, and says unknown before one", () => {
    const { relay: subject, sockets } = relay();
    const pane = openNative(subject, sockets);
    const heard: Array<TerminalSize | null> = [];
    pane.onSize?.((size) => heard.push(size));
    expect(heard, "an older agent never says: unknown").toEqual([null]);

    sockets[0]!.deliver({ type: "size", termId: "s1", cols: 180, rows: 48, owner: false });
    // The same answer again is not news.
    sockets[0]!.deliver({ type: "size", termId: "s1", cols: 180, rows: 48, owner: false });
    sockets[0]!.deliver({ type: "size", termId: "s1", cols: 120, rows: 40, owner: true });
    expect(heard).toEqual([null, { cols: 180, rows: 48, owner: false }, { cols: 120, rows: 40, owner: true }]);

    const late: Array<TerminalSize | null> = [];
    pane.onSize?.((size) => late.push(size));
    expect(late, "a listener that comes later hears the latest answer").toEqual([{ cols: 120, rows: 40, owner: true }]);

    // Another pane's answer is not this pane's.
    sockets[0]!.deliver({ type: "size", termId: "other", cols: 80, rows: 24, owner: false });
    expect(heard).toHaveLength(3);
  });

  it("forgets the size with the socket that said it", () => {
    const { relay: subject, sockets } = relay();
    const pane = openNative(subject, sockets);
    const heard: Array<TerminalSize | null> = [];
    pane.onSize?.((size) => heard.push(size));
    sockets[0]!.deliver({ type: "size", termId: "s1", cols: 180, rows: 48, owner: false });
    sockets[0]!.onclose?.({ code: 1006 });
    expect(heard.at(-1), "a dropped socket's answer is not the next one's").toBeNull();
  });

  it("sends no resize when the socket comes back, nor for an unchanged box", () => {
    const { relay: subject, sockets, timers } = relay();
    const pane = openNative(subject, sockets);
    pane.resize(120, 40);
    expect(sockets[0]!.frames("resize"), "an unchanged box sends nothing").toEqual([]);

    sockets[0]!.onclose?.({ code: 1006 });
    for (const run of timers.splice(0)) run();
    expect(sockets).toHaveLength(2);
    sockets[1]!.accept();
    sockets[1]!.deliver({ type: "ready", termId: "s1", pid: 1, backend: "native", sessionId: SESSION });
    expect(sockets[1]!.frames("open"), "the pane is reopened").toHaveLength(1);
    expect(sockets[1]!.frames("resize"), "a reattach does not resend the box").toEqual([]);
    pane.resize(120, 40);
    expect(sockets[1]!.frames("resize")).toEqual([]);

    pane.resize(100, 30);
    expect(sockets[1]!.frames("resize"), "a changed box states itself, plainly").toEqual([{ type: "resize", termId: "s1", cols: 100, rows: 30 }]);
  });

  it("take sends the current box with take, even when it has not changed, and nothing once closed", () => {
    const { relay: subject, sockets } = relay();
    const pane = openNative(subject, sockets);
    pane.take?.();
    pane.resize(90, 30);
    pane.take?.();
    expect(sockets[0]!.frames("resize")).toEqual([
      { type: "resize", termId: "s1", cols: 120, rows: 40, take: true },
      { type: "resize", termId: "s1", cols: 90, rows: 30 },
      { type: "resize", termId: "s1", cols: 90, rows: 30, take: true },
    ]);
    pane.close();
    pane.take?.();
    expect(sockets[0]!.frames("resize")).toHaveLength(3);
  });
});
