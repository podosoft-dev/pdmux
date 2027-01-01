import { describe, expect, it } from "vitest";
import { TerminalRelay, type RelayMessages, type RelaySocket } from "$lib/dashboard/terminal-relay";
import { relayMessages } from "$lib/dashboard/wording";
import en from "#lib/i18n/catalogs/app/en.json";
import ko from "#lib/i18n/catalogs/app/ko.json";
import { SlotWire } from "./slot-wire";

/** What the API closes a terminal with when its person may no longer use it. */
const ACCESS_ENDED = 4403;
/** How a browser sees a refused upgrade, and a lost network. */
const REFUSED = 1006;
const SLOW_READER = 1008;

class FakeSocket implements RelaySocket {
  private readonly wire = new SlotWire();
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  send(data: string): void { this.wire.fromPage(data); }
  close(): void { this.readyState = 3; }
  accept(): void { this.readyState = 1; this.onopen?.(); }
  ready(): void { this.accept(); this.onmessage?.(this.wire.toPage({ type: "ready", termId: "t1" })); }
  drop(code: number): void { this.readyState = 3; this.onclose?.({ code }); }
}

function screen(messages: Partial<RelayMessages> = { accessEnded: "ACCESS ENDED", reconnecting: "RECONNECTING", restored: "RESTORED" }) {
  const sockets: FakeSocket[] = [];
  let waiting: Array<() => void> = [];
  const statuses: string[] = [];
  const totals: string[] = [];
  const relay = new TerminalRelay({
    url: "ws://test/terminal/ws",
    createSocket: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
    onStatus: (status) => { totals.push(status); },
    onHostStatus: (_host, status) => { statuses.push(status); },
    messages,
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
    text: () => text,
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

describe("[TC-PDTEAM-108] a terminal closed with the access-lost code", () => {
  function closedForGood(catalog: typeof en) {
    const at = screen(relayMessages(catalog));
    at.sockets[0]!.drop(ACCESS_ENDED);
    at.retry();
    at.sockets[1]!.drop(REFUSED);
    // However long the page stays open, nothing is asked again.
    for (let turn = 0; turn < 5; turn++) at.retry();
    return at;
  }

  it("[TC-PDTEAM-108] stops asking and says why in an English sentence", () => {
    const at = closedForGood(en);
    expect(at.sockets).toHaveLength(2);
    expect(at.statuses.at(-1)).toBe("ended");
    expect(at.said(en.pdmux.pane.accessEnded)).toBe(1);
    // One "reconnecting" for the one more ask at most, and the reason is the last word.
    expect(at.said(en.dash.terminal.reconnecting)).toBeLessThanOrEqual(1);
    expect(at.text().lastIndexOf(en.pdmux.pane.accessEnded)).toBeGreaterThan(at.text().lastIndexOf(en.dash.terminal.reconnecting));
    expect(at.text()).not.toMatch(/4403|ACCESS_ENDED/);
  });

  it("[TC-PDTEAM-108] stops asking and says why in a Korean sentence", () => {
    const at = closedForGood(ko);
    expect(at.sockets).toHaveLength(2);
    expect(at.statuses.at(-1)).toBe("ended");
    expect(ko.pdmux.pane.accessEnded).toMatch(/[\uAC00-\uD7A3]/);
    expect(ko.pdmux.pane.accessEnded).not.toBe(en.pdmux.pane.accessEnded);
    expect(at.said(ko.pdmux.pane.accessEnded)).toBe(1);
    // One "reconnecting" for the one more ask at most, and the reason is the last word.
    expect(at.said(ko.dash.terminal.reconnecting)).toBeLessThanOrEqual(1);
    expect(at.text().lastIndexOf(ko.pdmux.pane.accessEnded)).toBeGreaterThan(at.text().lastIndexOf(ko.dash.terminal.reconnecting));
    expect(at.text()).not.toMatch(/4403|ACCESS_ENDED/);
  });
});
