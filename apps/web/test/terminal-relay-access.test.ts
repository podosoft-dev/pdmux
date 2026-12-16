import { describe, expect, it } from "vitest";
import { TerminalRelay, type RelaySocket } from "$lib/dashboard/terminal-relay";

/** What the API closes a terminal with when its person may no longer use it. */
const ACCESS_ENDED = 4403;
/** How a browser sees a refused upgrade, and a lost network. */
const REFUSED = 1006;
const SLOW_READER = 1008;

class FakeSocket implements RelaySocket {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  send(): void { /* not read here */ }
  close(): void { this.readyState = 3; }
  accept(): void { this.readyState = 1; this.onopen?.(); }
  ready(): void { this.accept(); this.onmessage?.({ data: JSON.stringify({ type: "ready", termId: "t1" }) }); }
  drop(code: number): void { this.readyState = 3; this.onclose?.({ code }); }
}

function screen() {
  const sockets: FakeSocket[] = [];
  let waiting: Array<() => void> = [];
  const statuses: string[] = [];
  const totals: string[] = [];
  const relay = new TerminalRelay({
    url: "ws://test/terminal/ws",
    createSocket: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
    onStatus: (status) => { totals.push(status); },
    onHostStatus: (_host, status) => { statuses.push(status); },
    messages: { accessEnded: "ACCESS ENDED", reconnecting: "RECONNECTING", restored: "RESTORED" },
    schedule: (fn, ms) => { if (ms < 9_000) waiting.push(fn); return fn; },
    cancel: (fn) => { waiting = waiting.filter((entry) => entry !== fn); },
  });
  let text = "";
  const pane = relay.open({ slotId: "t1", hostId: "h1", kind: "session", session: "main", cols: 80, rows: 24 });
  pane.onData((chunk) => { text += chunk; });
  sockets[0]!.ready();
  return {
    relay, sockets, pane, statuses, totals,
    /** Lets every retry that is due happen, however often it asks for another one. */
    retry: () => { for (let turn = 0; turn < 20 && waiting.length > 0; turn++) { const due = waiting; waiting = []; for (const fn of due) fn(); } },
    due: () => waiting.length,
    said: (word: string) => text.split(word).length - 1,
  };
}

describe("[TC-PDWEB-479] a terminal the server ended because the person lost access", () => {
  it("is asked for once more, and then left alone with the reason on the screen", () => {
    const at = screen();
    at.sockets[0]!.drop(ACCESS_ENDED);
    at.retry();
    expect(at.sockets).toHaveLength(2);
    at.sockets[1]!.drop(REFUSED);
    at.retry();
    expect(at.due()).toBe(0);
    expect(at.sockets).toHaveLength(2);
    expect(at.said("ACCESS ENDED")).toBe(1);
    expect(at.statuses.at(-1)).toBe("ended");
    // The page with one terminal has only the total to go by.
    expect(at.totals.at(-1)).toBe("ended");
    // Typing into it asks for nothing either.
    at.pane.send("ls\r");
    at.retry();
    expect(at.sockets).toHaveLength(2);
  });

  it("comes back by itself when this browser's login may still use it", () => {
    const at = screen();
    at.sockets[0]!.drop(ACCESS_ENDED);
    at.retry();
    at.sockets[1]!.ready();
    expect(at.said("ACCESS ENDED")).toBe(0);
    expect(at.statuses.at(-1)).toBe("open");
    // A later loss of the network is retried as ever.
    at.sockets[1]!.drop(REFUSED);
    at.retry();
    expect(at.sockets).toHaveLength(3);
  });

  it("is asked for once each time the person comes back to the page, and says so only once", () => {
    const at = screen();
    at.sockets[0]!.drop(ACCESS_ENDED);
    at.retry();
    at.sockets[1]!.drop(REFUSED);
    at.relay.wake();
    expect(at.sockets).toHaveLength(3);
    expect(at.statuses.at(-1)).toBe("ended");
    at.sockets[2]!.drop(REFUSED);
    at.retry();
    expect(at.sockets).toHaveLength(3);
    expect(at.said("ACCESS ENDED")).toBe(1);
    at.relay.wake();
    at.sockets[3]!.ready();
    expect(at.said("RESTORED")).toBe(1);
    expect(at.statuses.at(-1)).toBe("open");
  });

  it("does not take a socket that read too slowly, or one the network lost, for lost access", () => {
    for (const code of [SLOW_READER, REFUSED]) {
      const at = screen();
      at.sockets[0]!.drop(code);
      for (let attempt = 1; attempt < 5; attempt++) {
        at.retry();
        expect([code, at.sockets.length]).toEqual([code, attempt + 1]);
        at.sockets[attempt]!.drop(REFUSED);
      }
      expect([code, at.said("ACCESS ENDED"), at.statuses.at(-1)]).toEqual([code, 0, "reconnecting"]);
    }
  });
});
