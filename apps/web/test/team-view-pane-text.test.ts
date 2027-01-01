/**
 * What a view pane (a terminal a team shares with me to watch) is told when its session is gone, on the web's
 * side: the relay's notice, the wording in both catalogues, and the detached window knowing the pane is a view
 * pane at all. Frames are shaped as the API sends them (`apps/api/src/terminal/terminal-relay.service.ts`).
 */
import { describe, expect, it } from "vitest";
import type { SharedSession } from "@pdmux/protocol/shares";
import { TerminalRelay, type RelaySocket, type RelayStatus } from "$lib/dashboard/terminal-relay";
import { relayMessages } from "$lib/dashboard/wording";
import { paneViewOnly } from "$lib/team-shares/list-origin";
import english from "$lib/i18n/catalogs/app/en.json";
import korean from "$lib/i18n/catalogs/app/ko.json";
import type { Messages } from "$lib/i18n/messages";
import { load } from "../src/routes/terminal/+page.server";
import { SlotWire } from "./slot-wire";

const SESSION = "11111111-2222-4333-8444-555555555555";
const HOST = "22222222-3333-4444-8555-666666666666";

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

type Target = { backend: "native"; sessionId: string } | { backend: "tmux"; tmuxId: string };

function screen(target: Target, readOnly: boolean | undefined) {
  const sockets: FakeSocket[] = [];
  let timers: Array<{ fn: () => void; ms: number }> = [];
  const hostStatus: RelayStatus[] = [];
  const relay = new TerminalRelay({
    url: "ws://test/terminal/ws",
    createSocket: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
    messages: { reconnecting: "RELAY LOST", failed: (message) => `REFUSED ${message}`, sessionMissing: "GONE: REOPEN ABOVE", sessionMissingViewer: "GONE: VIEW ONLY" },
    schedule: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; },
    cancel: (timer) => { timers = timers.filter((entry) => entry !== timer); },
    random: () => 0.5,
    onHostStatus: (_hostId, status) => hostStatus.push(status),
  });
  let text = "";
  const events: string[] = [];
  const pane = relay.open({
    slotId: "t1", hostId: "h1", kind: "session", session: "pdx-gap", intent: "attach", cols: 80, rows: 24, ...target,
    ...(readOnly === undefined ? {} : { readOnly }),
  });
  pane.onData((chunk) => { text += chunk; });
  pane.onExit((code) => { events.push(`exit ${code}`); });
  pane.onMissing?.(() => { events.push("missing"); });
  const socket = sockets[0]!;
  socket.accept();
  return {
    relay, socket, events, hostStatus,
    said: (word: string) => text.split(word).length - 1,
    pass: (): number[] => { const now = timers.filter((timer) => timer.ms < 9_000); timers = timers.filter((timer) => !now.includes(timer)); for (const timer of now) timer.fn(); return now.map((timer) => timer.ms); },
  };
}

const NATIVE: Target = { backend: "native", sessionId: SESSION };
const TMUX: Target = { backend: "tmux", tmuxId: "$4" };

describe("[TC-PDTEAM-196] a view pane whose session is gone is told what it can do", () => {
  for (const [name, target] of [["native", NATIVE], ["tmux", TMUX]] as const) {
    it(`[TC-PDTEAM-196] ${name}: a view pane does not point at a button it does not have; an owner's pane keeps today's sentence`, () => {
      const view = screen(target, true);
      view.socket.deliver({ type: "error", termId: "t1", message: "SESSION_NOT_FOUND" });
      expect([view.said("GONE: VIEW ONLY"), view.said("GONE: REOPEN ABOVE")]).toEqual([1, 0]);
      expect(view.events).toEqual(["missing", "exit null"]);
      for (const readOnly of [false, undefined]) {
        const own = screen(target, readOnly);
        own.socket.deliver({ type: "error", termId: "t1", message: "SESSION_NOT_FOUND" });
        expect([own.said("GONE: VIEW ONLY"), own.said("GONE: REOPEN ABOVE")]).toEqual([0, 1]);
      }
    });
  }

  it("[TC-PDTEAM-196] a pane the server lowered to view since it opened is a view pane too", () => {
    const at = screen(NATIVE, false);
    at.socket.deliver({ type: "ready", termId: "t1", pid: 1, backend: "native", sessionId: SESSION });
    at.socket.deliver({ type: "access", termId: "t1", readOnly: true });
    at.socket.deliver({ type: "error", termId: "t1", message: "SESSION_NOT_FOUND" });
    expect([at.said("GONE: VIEW ONLY"), at.said("GONE: REOPEN ABOVE")]).toEqual([1, 0]);
  });

  it("[TC-PDTEAM-196] the read-only flag stays in the browser: the open frame carries no such field", () => {
    const at = screen(NATIVE, true);
    const open = at.socket.sent.find((frame) => frame.type === "open");
    expect(open?.target).toEqual({ kind: "session", session: "pdx-gap", backend: "native", sessionId: SESSION, intent: "attach", cols: 80, rows: 24 });
  });

  it("[TC-PDTEAM-196] both catalogues word it, and the view sentence names no button", () => {
    for (const catalog of [english, korean] as unknown as Messages[]) {
      const words = relayMessages(catalog);
      expect(words.sessionMissing).toBe(catalog.pdmux.pane.restoredMissing);
      expect(words.sessionMissingViewer).toBe(catalog.pdmux.pane.restoredMissingViewer);
      expect(words.sessionMissingViewer).not.toContain(catalog.pdmux.pane.missingReopen);
      expect(words.sessionMissingViewer).not.toBe(words.sessionMissing);
    }
    // Today's sentence for the owner and operate panes is unchanged.
    expect(english.pdmux.pane.restoredMissing).toBe("This session no longer exists on the host. Use \"Open a new session with the same name\" above, or close this panel.");
  });
});

describe("[TC-PDTEAM-197] a final answer leaves nothing reconnecting; the wait for a report does", () => {
  it("[TC-PDTEAM-197] after the gone-session answer the host's transport is not reconnecting and nothing is asked again", () => {
    const at = screen(TMUX, true);
    at.socket.deliver({ type: "ready", termId: "t1", pid: 1, backend: "tmux", tmuxId: "$4" });
    at.socket.deliver({ type: "error", termId: "t1", message: "SESSION_NOT_FOUND" });
    at.socket.deliver({ type: "exit", termId: "t1", code: null });
    expect(at.hostStatus.at(-1)).not.toBe("reconnecting");
    expect(at.pass()).toEqual([]);
  });

  it("[TC-PDTEAM-197] the wait for a report keeps the pane: no exit reaches it, the host reads reconnecting, and it asks again", () => {
    const at = screen(NATIVE, true);
    at.socket.deliver({ type: "error", termId: "t1", message: "TERMINAL_VIEW_RECONNECT" });
    at.socket.deliver({ type: "exit", termId: "t1", code: null });
    expect([at.events, at.hostStatus.at(-1)]).toEqual([[], "reconnecting"]);
    expect(at.pass()).toHaveLength(1);
    expect(at.socket.sent.filter((frame) => frame.type === "open")).toHaveLength(2);
  });
});

describe("[TC-PDTEAM-198] the detached terminal window knows a view share", () => {
  const view = { teamId: "t1", teamName: "Red", level: "view" as const };
  const operate = { ...view, level: "operate" as const };
  const shared: SharedSession = { hostId: HOST, hostLabel: "box", sessionKey: SESSION, name: "deploy", origin: "team", share: view };

  async function open(answers: { hosts?: unknown; sessions?: unknown }, query: string): Promise<{ hostId: string; sessionId?: string; listed: unknown; sharedSessions: SharedSession[] }> {
    const fetch = async (input: RequestInfo | URL): Promise<Response> => {
      const path = String(input);
      if (path === "/api/hosts") return answers.hosts === undefined ? new Response("", { status: 500 }) : Response.json(answers.hosts);
      if (path === "/api/shares/sessions") return answers.sessions === undefined ? new Response("", { status: 404 }) : Response.json(answers.sessions);
      if (path === `/api/hosts/${HOST}`) return Response.json({ id: HOST, label: "box" });
      return new Response("", { status: 404 });
    };
    const event = { locals: { user: { id: "viewer" }, backendAvailable: true }, url: new URL(`http://localhost/terminal?host=${HOST}&${query}`), fetch };
    return (await load(event as unknown as Parameters<typeof load>[0])) as unknown as { hostId: string; sessionId?: string; listed: unknown; sharedSessions: SharedSession[] };
  }
  const readOnly = (data: Awaited<ReturnType<typeof open>>): boolean =>
    paneViewOnly(data.listed as { sharing?: unknown } | undefined ?? undefined, data.sharedSessions, { hostId: data.hostId, ...(data.sessionId ? { sessionId: data.sessionId } : {}) });

  it("[TC-PDTEAM-198] a host shared whole at view, or one session at view, is read only; operate and my own are not", async () => {
    const hostAt = (share: typeof view | null): unknown => [{ id: HOST, label: "box", sharing: share ? { origin: "team", share } : { origin: "personal" } }];
    expect(readOnly(await open({ hosts: hostAt(view) }, "kind=attach&session=pdx-gap"))).toBe(true);
    expect(readOnly(await open({ hosts: hostAt(operate) }, "kind=attach&session=pdx-gap"))).toBe(false);
    expect(readOnly(await open({ hosts: hostAt(null) }, "kind=attach&session=pdx-gap"))).toBe(false);
    expect(readOnly(await open({ hosts: [], sessions: { sessions: [shared] } }, `kind=attach&backend=native&sessionId=${SESSION}`))).toBe(true);
    expect(readOnly(await open({ hosts: [], sessions: { sessions: [{ ...shared, share: operate }] } }, `kind=attach&backend=native&sessionId=${SESSION}`))).toBe(false);
  });

  it("[TC-PDTEAM-198] with sharing off or the lists unanswered, the window offers what it did before", async () => {
    expect(readOnly(await open({}, "kind=attach&session=pdx-gap"))).toBe(false);
    expect(readOnly(await open({ hosts: [{ id: HOST, label: "box" }] }, "kind=attach&session=pdx-gap"))).toBe(false);
  });
});
