/**
 * Panes opened through a team share, on the web's side: what the API relay says about such a pane while it
 * is open (it went down to read-only, its share ended, or it may open once its host reported), and that a
 * reload keeps the panes the member opened through a share. Frames are shaped as the API sends them
 * (`apps/api/src/terminal/terminal-relay.service.ts`: `narrowPane`, `endPane`, `handleHostConnect`).
 */
import { describe, expect, it } from "vitest";
import type { SharedSession } from "@pdmux/protocol/shares";
import { TerminalRelay, type RelaySocket } from "$lib/dashboard/terminal-relay";
import { initialLayout, type ShellSeed } from "$lib/dashboard/shell-state.svelte";
import { FLEET_SETTING_FALLBACK } from "$lib/dashboard/fleet-settings";
import type { HostView, PrefsView } from "$lib/dashboard/types";
import { SlotWire } from "./slot-wire";

const SESSION = "11111111-2222-4333-8444-555555555555";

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
  deliver(frame: unknown): void { this.onmessage?.(this.wire.toPage(frame)); }
}

function screen() {
  const sockets: FakeSocket[] = [];
  let timers: Array<{ fn: () => void; ms: number }> = [];
  const relay = new TerminalRelay({
    url: "ws://test/terminal/ws",
    createSocket: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
    messages: { reconnecting: "RELAY LOST", restored: "RELAY BACK", failed: (message) => `REFUSED ${message}`, sessionMissing: "SESSION GONE", paneAccessEnded: "ACCESS ENDED" },
    schedule: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; },
    cancel: (timer) => { timers = timers.filter((entry) => entry !== timer); },
    random: () => 0.5,
  });
  let text = "";
  const events: string[] = [];
  const pane = relay.open({ slotId: "t1", hostId: "h1", kind: "session", backend: "native", session: "main", sessionId: SESSION, intent: "attach", cols: 80, rows: 24 });
  pane.onData((chunk) => { text += chunk; });
  pane.onExit((code) => { events.push(`exit ${code}`); });
  pane.onMissing?.(() => { events.push("missing"); });
  pane.onAccess?.((access) => { events.push(`access ${access}`); });
  const socket = sockets[0]!;
  socket.accept();
  const opens = (): number => socket.sent.filter((frame) => frame.type === "open").length;
  return {
    relay, socket, pane, events, opens,
    said: (word: string) => text.split(word).length - 1,
    /** Runs what is scheduled except the socket's own watchdogs; says after how long. */
    pass: (): number[] => { const now = timers.filter((timer) => timer.ms < 9_000); timers = timers.filter((timer) => !now.includes(timer)); for (const timer of now) timer.fn(); return now.map((timer) => timer.ms); },
  };
}

describe("[TC-PDTEAM-181] an open pane whose share went down to view", () => {
  it("[TC-PDTEAM-181] is told read-only at once, keeps its terminal and never widens again", () => {
    const at = screen();
    at.socket.deliver({ type: "ready", termId: "t1", pid: 1, backend: "native", sessionId: SESSION });
    at.socket.deliver({ type: "access", termId: "t1", readOnly: true });
    expect(at.events).toEqual(["access read-only"]);
    // A frame that does not narrow, or one for another pane, says nothing.
    at.socket.deliver({ type: "access", termId: "t1", readOnly: false });
    at.socket.deliver({ type: "access", termId: "t9", readOnly: true });
    at.socket.deliver({ type: "output", termId: "t1", data: "still here", dropped: 0 });
    expect(at.events).toEqual(["access read-only"]);
    expect(at.said("still here")).toBe(1);
    // A late subscriber hears it as well (the pane subscribes after the relay connected).
    const late: string[] = [];
    at.pane.onAccess?.((access) => late.push(access));
    expect(late).toEqual(["read-only"]);
  });
});

describe("[TC-PDTEAM-182] a pane closed because its share ended", () => {
  it("[TC-PDTEAM-182] says that access ended, not that the session or its programs are gone", () => {
    const at = screen();
    at.socket.deliver({ type: "ready", termId: "t1", pid: 1, backend: "native", sessionId: SESSION });
    at.socket.deliver({ type: "error", termId: "t1", message: "TERMINAL_ACCESS_ENDED" });
    at.socket.deliver({ type: "exit", termId: "t1", code: null });
    expect(at.events).toEqual(["access ended", "exit null"]);
    expect([at.said("ACCESS ENDED"), at.said("SESSION GONE"), at.said("REFUSED")]).toEqual([1, 0, 0]);
    // Nothing reopens it by itself.
    expect(at.pass()).toEqual([]);
    expect(at.opens()).toBe(1);
  });

  it("[TC-PDTEAM-182] the last share taken back: told for the pane before the terminal closes, it does not say to sign in again", () => {
    const at = screen();
    at.socket.deliver({ type: "ready", termId: "t1", pid: 1, backend: "native", sessionId: SESSION });
    // As the API ends a terminal that reaches nothing on its host any more: each pane's answer, then the access close.
    at.socket.deliver({ type: "error", termId: "t1", message: "TERMINAL_ACCESS_ENDED" });
    at.socket.deliver({ type: "exit", termId: "t1", code: null });
    at.socket.onclose?.({ code: 4403 });
    expect(at.events).toEqual(["access ended", "exit null"]);
    expect([at.said("ACCESS ENDED"), at.said("can no longer use this terminal"), at.said("RELAY LOST")]).toEqual([1, 0, 0]);
    expect(at.pass()).toEqual([]);
    expect(at.relay.status).not.toBe("ended");
  });

  it("[TC-PDTEAM-182] opens again by itself after the host reports, with no one pressing anything", () => {
    const at = screen();
    at.socket.deliver({ type: "error", termId: "t1", message: "TERMINAL_VIEW_RECONNECT" });
    at.socket.deliver({ type: "exit", termId: "t1", code: null });
    expect([at.events, at.relay.status, at.said("REFUSED")]).toEqual([[], "reconnecting", 0]);
    // No count: a host away for long is asked again and again, at the capped backoff.
    for (let ask = 0; ask < 8; ask += 1) {
      expect(at.pass()).toHaveLength(1);
      at.socket.deliver({ type: "error", termId: "t1", message: "TERMINAL_VIEW_RECONNECT" });
    }
    expect(at.opens()).toBe(9);
    // The host comes back in the list: asked at once rather than after the backoff.
    at.relay.noteReachable([]);
    at.relay.noteReachable(["h1"]);
    expect(at.opens()).toBe(10);
    at.socket.deliver({ type: "ready", termId: "t1", pid: 1, backend: "native", sessionId: SESSION });
    expect([at.events, at.relay.status]).toEqual([[], "open"]);
    expect(at.socket.sent.at(-1)).toMatchObject({ type: "open", target: { backend: "native", sessionId: SESSION, intent: "attach" } });
  });
});

describe("[TC-PDTEAM-181] a reload keeps the panes opened through a share", () => {
  const listed = { id: "h-listed", label: "listed", online: true } as unknown as HostView;
  const shared: SharedSession = { hostId: "h-shared", hostLabel: "shared host", sessionKey: SESSION, name: "deploy", share: { teamId: "t1", teamName: "Red", level: "operate" } } as SharedSession;
  const prefs = {
    layouts: [{
      name: "default",
      isDefault: true,
      payload: { mode: "split2", slots: [{ id: "a", hostId: "h-listed", kind: "attach", session: "main" }, { id: "b", hostId: "h-shared", kind: "attach", session: "deploy", backend: "native", sessionId: SESSION }], focusId: "a" },
    }],
    hostPrefs: {},
  } as unknown as PrefsView;
  const seed = (over: Partial<ShellSeed>): ShellSeed => ({ hosts: [listed], prefs, fleet: FLEET_SETTING_FALLBACK, relayMessages: {}, ...over });
  const hostsOf = (over: Partial<ShellSeed>): string[] => initialLayout(seed(over)).layout.slots.filter((slot) => slot !== null).map((slot) => slot.hostId);

  it("[TC-PDTEAM-181] keeps a pane on a host reached only through a shared session", () => {
    expect(hostsOf({ teamSharing: true, sharedSessions: [shared], sharedSessionsOk: true })).toEqual(["h-listed", "h-shared"]);
  });

  it("[TC-PDTEAM-181] drops it once nothing shares it, and keeps it when the shared sessions could not be read", () => {
    expect(hostsOf({ teamSharing: true, sharedSessions: [], sharedSessionsOk: true })).toEqual(["h-listed"]);
    expect(hostsOf({ teamSharing: true, sharedSessions: [], sharedSessionsOk: false })).toEqual(["h-listed", "h-shared"]);
  });
});
