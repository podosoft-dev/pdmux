import type { Page, Route } from "@playwright/test";
import { FLEET_SETTING_FALLBACK } from "../../src/lib/dashboard/fleet-settings";
import { seenRefusal, seenTimes } from "../chat-seen-refusal";
import type { HostState } from "./shell.svelte";

/**
 * The note routes, answered from one list of notes the way `apps/api/src/notes/note-exchange.ts` answers
 * them: pages newest first, a cursor, one row a pair with its last note, and nothing marked by a read.
 * Ends are told apart by `key` alone, so two of one name are two.
 */
export type End =
  | { kind: "session"; hidden: false; key: string; hostId: string | null; hostLabel: string | null; backend: "tmux" | "native" | null; sessionKey: string | null; name: string; ended: boolean; endedAt: string | null }
  | { kind: "session"; hidden: true }
  | { kind: "person" | "run" | "pdmux"; key: string; name: string; mine?: true };
export interface FixtureNote {
  id: string;
  from: End;
  to: End;
  kind: "text" | "overlap";
  text: string;
  /** pdmux's notice in Korean, which the routes give in place of `text` and never beside it. */
  textKo?: string;
  createdAt: string;
  readAt: string | null;
  readBy: "session" | "person" | null;
  deliverable: boolean;
}

const HOST_A = "11111111-1111-4111-8111-111111111111";
const HOST_B = "22222222-2222-4222-8222-222222222222";
const session = (name: string, sessionKey: string, hostId = HOST_A, hostLabel = "build-01", endedAt: string | null = null): End => ({ kind: "session", hidden: false, key: `${hostId}/${sessionKey}/${endedAt ?? ""}`, hostId, hostLabel, backend: "tmux", sessionKey, name, ended: endedAt !== null, endedAt });
export const API = session("checkout-api", "$3");
export const CART = session("web-cart", "$2", HOST_B, "build-02");
export const DOCS = session("docs", "$4", HOST_B, "build-02");
export const LONG = session("fix-42-coupon-total-negative-after-the-same-coupon-was-used-twice", "$5");
export const NIGHTLY = session("nightly-build", "$9", HOST_B, "build-02", "2026-12-18T00:30:00.000Z");
export const HIDDEN: End = { kind: "session", hidden: true };
export const PAT: End = { kind: "person", key: "person-1", name: "Pat" };
/** The person signed in (`page.svelte.ts`): what they leave from the page is theirs. */
export const ME: End = { kind: "person", key: "person-me", name: "Haneul", mine: true };
export const RUN: End = { kind: "run", key: "run-1", name: "Fix an issue" };
export const PDMUX: End = { kind: "pdmux", key: "pdmux", name: "pdmux" };
/** `API`, once its host no longer reported it. */
export const ended = (end: End, time: string): End => ("hostId" in end ? session(end.name, end.sessionKey!, end.hostId!, end.hostLabel!, moment(time)) : end);

/** `time` is the clock on 2026-12-18, or a whole moment. */
export const moment = (time: string): string => (time.includes("T") ? time : `2026-12-18T${time}:00.000Z`);
let serial = 0;
export function left(time: string, from: End, to: End, text: string, more: Partial<FixtureNote> = {}): FixtureNote {
  serial += 1;
  return { id: `00000000-0000-4000-8000-${String(serial).padStart(12, "0")}`, from, to, kind: "text", text, createdAt: moment(time), readAt: null, readBy: null, deliverable: true, ...more };
}
export const read = (time: string, readBy: "session" | "person" | null = "session"): Partial<FixtureNote> => ({ readAt: moment(time), readBy, deliverable: false });

export const TWENTY_LINES = ["The coupon total changes.", ...Array.from({ length: 18 }, (_, i) => `${i + 2}. src/cart/part-${i + 2}.ts copies the basket first`), "I commit at eleven."].join("\n");

/** What pdmux says of an overlap: the two sentences `claim.overlap` had in the routes' own answers (2026-12-18). */
export const OVERLAP = {
  text: "Two sessions claimed overlapping paths in acme/shop: web-cart on build-02 (PD-42) and checkout-api on build-01. Overlapping: src/cart/** \u2194 src/cart/total.ts. A claim is only a signal; nothing was stopped.",
  textKo: "acme/shop 저장소에서 두 세션이 맡은 경로가 겹칩니다: build-02 호스트의 web-cart 세션(PD-42), build-01 호스트의 checkout-api 세션. 겹치는 경로: src/cart/** \u2194 src/cart/total.ts. 알리기만 하고 아무것도 막지 않았습니다.",
};

/** Every kind of sender, every way a note ends, a long name and a note of twenty lines. */
export function everyKind(): FixtureNote[] {
  return [
    left("2026-12-17T01:00:00.000Z", NIGHTLY, API, "The build of yesterday is green.", { deliverable: false }),
    left("2026-12-17T23:50:00.000Z", API, NIGHTLY, "Nothing to publish today. Start as you are.", { deliverable: false }),
    left("01:02", RUN, API, "Issue 42 is yours. The folder is /srv/work/shop-42.", read("01:03")),
    left("01:05", LONG, API, TWENTY_LINES, read("01:09", null)),
    left("01:10", PDMUX, API, OVERLAP.text, { kind: "overlap", textKo: OVERLAP.textKo, ...read("01:11") }),
    left("01:20", API, CART, "I am editing src/cart/total.ts first.", read("01:25", "person")),
    left("01:30", CART, API, "Fine. I only touch src/cart/view.ts. <b>First</b>: https://git.example.test/shop/pull/128", read("01:31")),
    left("01:40", PAT, API, "One commit, please."),
    left("01:50", HIDDEN, API, "The schema changed. orders has a coupon_id column."),
    left("02:00", API, CART, "total.ts is done. It is yours now."),
  ];
}

const key = (end: End): string => ("key" in end ? end.key : "hidden");
const PAGE = { notes: 50 };

/**
 * The session `API` as the server finds it when it is asked to read its notes, which a page may not know yet.
 * The codes, their order and their words are `note-nudge.ts` and the gate of `session-dispatch.service.ts`.
 */
export interface Found {
  /** Its host's last report: absent when the session is not in it. */
  state: "idle" | "busy" | "waiting" | "draft" | "shell" | "program" | "gone";
  /** Subagents still at work in an idle session. */
  agents: number;
  /** Who asks: an API key and a view-only team share may not. */
  caller: "person" | "key" | "view";
  gate: "open" | "serverOff" | "paused" | "disabled" | "leased" | "offline" | "oldAgent" | "hostOff";
  /** What the host's agent answers once it was sent: `ok`, its refusal, or nothing for as long as the page waits. */
  agent: "ok" | "NOT_READY" | "SUBMIT_UNCONFIRMED" | "AGENT_BUSY" | null;
}
const REFUSALS = {
  key: [403, "FORBIDDEN", "Only a person signed in through the browser can ask a session to read its notes"],
  view: [403, "SHARE_LEVEL_TOO_LOW", "Your team's share does not allow this"],
  gone: [404, "NOTE_SESSION_NOT_FOUND", "The session is not in its host's last report."],
  read: [409, "NUDGE_NOTHING_UNREAD", "No unread note waits in this session."],
  shell: [409, "NUDGE_NO_CLI", "No AI CLI runs in this session, so nothing there can read the notes."],
  program: [409, "NUDGE_NO_CLI", "No AI CLI runs in this session, so nothing there can read the notes."],
  busy: [409, "NUDGE_SESSION_BUSY", "The session is working. It can be asked once it is idle."],
  waiting: [409, "NUDGE_SESSION_ASKS", "The session asks a question. Answer it first."],
  draft: [409, "NUDGE_SESSION_DRAFT", "Somebody is typing in this session, so nothing was sent."],
  agents: [409, "NUDGE_SESSION_BUSY", "The session's subagents are still working. It can be asked once they are done."],
  serverOff: [403, "AUTOMATION_DISABLED", "Automated input is turned off on this server"],
  paused: [409, "AUTOMATION_PAUSED", "Automated input is paused for this fleet"],
  disabled: [409, "HOST_DISABLED", "This host is disabled"],
  leased: [409, "SESSION_LEASED", "Another workflow or tool holds this session"],
  offline: [409, "HOST_OFFLINE", "This host's agent is not connected"],
  oldAgent: [409, "HOST_DISPATCH_UNSUPPORTED", "This host's agent is too old to take automated input. Update it from the dashboard."],
  hostOff: [409, "DISPATCH_DISABLED", "Automated input is turned off on this host"],
  automationOff: [409, "SESSION_AUTOMATION_OFF", "Automated input is off for this session. Turn it on first; then notes can wake it."],
  both: [400, "VALIDATION_FAILED", "Notes can wake a session only while automated input is on for it"],
} as const;
const refuse = (route: Route, why: keyof typeof REFUSALS): Promise<void> => {
  const [status, code, message] = REFUSALS[why];
  return route.fulfill({ status, json: { success: false, error: { code, message } } });
};
/** A dispatch as the routes give it, by what the agent answered (`outcomeOf`). */
const dispatched = (agent: Found["agent"]): { id: string; status: string; code: string | null; sentAt: string } => ({
  id: "d0000000-0000-4000-8000-000000000001",
  status: agent === null ? "sent" : agent === "ok" ? "done" : agent === "SUBMIT_UNCONFIRMED" ? "needs-attention" : agent === "AGENT_BUSY" ? "expired" : "refused",
  code: agent,
  sentAt: "2026-12-18T02:10:00.000Z",
});

type Source = "session" | "organization";
export interface Switches { enabled: boolean; enabledFrom: Source; wakeOnNotes: boolean; wakeOnNotesFrom: Source }
/** The switches as the server says them, in its answer and in the host view. */
export const shownAutomation = ({ automation }: Pick<Server, "automation">): Switches => ({ ...automation, wakeOnNotes: automation.enabled && automation.wakeOnNotes });

export interface Server {
  notes: FixtureNote[];
  session: Found;
  /** Holds the answer to the request until the spec lets it go. */
  hold: Promise<void> | null;
  /** Holds the reads of a session's notes until the spec lets them go: its chat is still being read. */
  reading: Promise<void> | null;
  /** The session's two switches as stored or by default; a wake shows as off while automated input is (`shownAutomation`). */
  automation: Switches;
  /** Each change of the organization's settings. */
  fleet: Record<string, unknown>;
  /** The personal feed: each read gives the pages after the cursor's. */
  feed: { items: unknown[]; withdrawn?: string[] }[];
  retentionDays: number;
  /** The time the routes answer at. */
  now: string;
  muted: boolean;
  /** Answers every read of notes with 500 while it is set. */
  broken: boolean;
  /** Every request that is not a read. */
  writes: { method: string; path: string; body: unknown }[];
  reads: string[];
}

export async function serve(page: Page, notes: FixtureNote[], given: Partial<Server> = {}): Promise<Server> {
  const server: Server = { notes, retentionDays: 30, now: moment("02:10"), muted: false, broken: false, writes: [], reads: [], session: idle(), hold: null, reading: null, automation: { enabled: false, enabledFrom: "organization", wakeOnNotes: false, wakeOnNotesFrom: "organization" }, fleet: { ...FLEET_SETTING_FALLBACK }, feed: [], ...given };
  // What the person has seen, by session, apart from what the session has read. They come having seen what was there before its oldest unread note.
  const seenAt = new Map<string, string>();
  const toSee = (session: string): FixtureNote[] => server.notes.filter((note) => key(note.to) === session && !("mine" in note.from));
  for (const note of notes) {
    const open = notes.filter((one) => key(one.to) === key(note.to) && one.deliverable && !one.readAt).map((one) => one.createdAt).sort()[0];
    if (!("mine" in note.from) && (!open || note.createdAt < open) && note.createdAt > (seenAt.get(key(note.to)) ?? "")) seenAt.set(key(note.to), note.createdAt);
  }
  const unseenOf = (session: string): FixtureNote[] => toSee(session).filter((note) => note.createdAt > (seenAt.get(session) ?? "")).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const lineOf = (note: FixtureNote, direction: "received" | "sent") => ({ kind: "note", id: note.id, at: note.createdAt, text: [...note.text.replace(/\s+/g, " ").trim()].slice(0, 160).join(""), direction, from: note.from, to: note.to });
  /** A session's row as `chat.service.ts` makes it from its notes, or null while it has none. */
  const rowOf = (session: string) => {
    const [last] = newest().filter((note) => key(note.from) === session || key(note.to) === session);
    const end = last && [last.from, last.to].find((one) => key(one) === session);
    if (!last || !end || !("hostId" in end)) return null;
    const unseen = unseenOf(session);
    const row = { hostId: end.hostId, backend: end.backend, sessionKey: end.sessionKey, hostLabel: end.hostLabel, name: end.name, ended: end.ended, endedAt: end.endedAt, chat: null, waiting: null, notes: unseen.length, answers: 0 };
    return { listed: { ...row, last: lineOf(last, key(last.to) === session ? "received" : "sent"), conversations: [] }, unseen: { ...row, last: unseen[0] ? lineOf(unseen[0], "received") : null } };
  };
  const unreadNow = (): number => server.notes.filter((note) => key(note.to) === key(API) && note.deliverable && !note.readAt).length;
  const newest = (): FixtureNote[] => [...server.notes].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const cut = <T>(rows: T[], id: (row: T) => string, cursor: string | null, size: number) => {
    const start = cursor ? rows.findIndex((row) => id(row) === cursor) + 1 : 0;
    const slice = rows.slice(start, start + size);
    return { slice, next: start + size < rows.length ? id(slice.at(-1)!) : null };
  };
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace(/^\/api/, "");
    // What I have seen is its own record: not one of the writes that change a note or a session.
    if (path === "/chat/seen") {
      const body = request.postDataJSON() as { hostId?: string; sessionKey?: string; endedAt?: string; at?: string; notesAt?: string };
      const refused = seenRefusal(body, [HOST_A, HOST_B]);
      if (refused) return route.fulfill({ status: refused.status, json: { success: false, error: { code: refused.code, message: refused.code } } });
      const session = `${body.hostId}/${body.sessionKey}/${body.endedAt ?? ""}`;
      const upTo = body.notesAt ?? body.at;
      // A session without a note keeps no mark; one with notes says how far they are seen, whatever was given.
      if (!rowOf(session)) return route.fulfill({ json: { seenAt: seenTimes(body).sort()[0] } });
      if (upTo && upTo > (seenAt.get(session) ?? "")) {
        seenAt.set(session, upTo);
        void page.evaluate(() => void dispatchEvent(new Event("chat-seen"))).catch(() => undefined);
      }
      return route.fulfill({ json: { seenAt: seenAt.get(session) ?? server.now } });
    }
    if (request.method() !== "GET") {
      const body = request.postDataJSON() as { text?: string; accepting?: boolean };
      server.writes.push({ method: request.method(), path, body });
      if (path === "/notes/nudge") {
        if (server.hold) await server.hold;
        const { state, agents, caller, gate, agent } = server.session;
        if (caller !== "person") return refuse(route, caller);
        if (state === "gone") return refuse(route, "gone");
        if (unreadNow() === 0) return refuse(route, "read");
        if (state !== "idle") return refuse(route, state);
        if (agents > 0) return refuse(route, "agents");
        if (gate !== "open") return refuse(route, gate);
        return route.fulfill({ status: agent === null ? 202 : 200, json: { dispatch: dispatched(agent) } });
      }
      if (path === `/terminal/${HOST_A}/sessions/automation`) {
        const input = body as { enabled?: boolean; wakeOnNotes?: boolean };
        if (server.hold) await server.hold;
        if (input.enabled === false && input.wakeOnNotes) return refuse(route, "both");
        if (input.enabled !== undefined) server.automation = { ...server.automation, enabled: input.enabled, enabledFrom: "session" };
        if (input.wakeOnNotes && !server.automation.enabled) return refuse(route, "automationOff");
        if (input.wakeOnNotes !== undefined) server.automation = { ...server.automation, wakeOnNotes: input.wakeOnNotes, wakeOnNotesFrom: "session" };
        return route.fulfill({ json: shownAutomation(server) });
      }
      if (path === "/fleet/settings") {
        server.fleet = { ...server.fleet, ...(body as Record<string, unknown>) };
        return route.fulfill({ json: server.fleet });
      }
      if (path === "/notes/accepting") server.muted = !body.accepting;
      if (path === "/notes/ack") server.notes = server.notes.map((note) => (key(note.to) === key(API) && note.deliverable && !note.readAt ? { ...note, ...read("02:09", "person") } : note));
      if (path === "/notes") server.notes = [...server.notes, left("02:08", ME, API, body.text ?? "")];
      return route.fulfill({ json: {} });
    }
    server.reads.push(`${path}${url.search}`);
    if (path.startsWith("/terminal/dispatches/")) return route.fulfill({ json: { dispatch: dispatched(server.session.agent) } });
    if (path === "/notifications") {
      const after = url.searchParams.get("after");
      const unseen = after === null ? [] : server.feed.slice(Number(after.slice(2)));
      const withdrawn = unseen.flatMap((entry) => entry.withdrawn ?? []);
      return route.fulfill({ json: { items: unseen.flatMap((entry) => entry.items), cursor: `e.${server.feed.length}`, ...(withdrawn.length > 0 ? { withdrawn } : {}) } });
    }
    // `GET /chat/unseen` and `GET /chat/session` (`chat.service.ts`): no session here has an AI chat.
    if (path === "/chat/unseen") {
      const sessions = [...new Set(server.notes.map((note) => key(note.to)))].flatMap((session) => rowOf(session)?.unseen ?? []);
      return route.fulfill({ json: { sessions: sessions.filter((row) => row.notes > 0).sort((a, b) => b.last!.at.localeCompare(a.last!.at)), more: false, asOf: server.now } });
    }
    if (path === "/chat/session") {
      const row = rowOf(`${url.searchParams.get("hostId")}/${url.searchParams.get("sessionKey")}/${url.searchParams.get("endedAt") ?? ""}`);
      return route.fulfill({ json: { session: row?.listed ?? null, asOf: server.now } });
    }
    if (path === "/conversations") return route.fulfill({ json: { conversations: [], retentionDays: server.retentionDays, canManage: true } });
    const korean = url.searchParams.get("locale") === "ko";
    const answered = ({ textKo, ...note }: FixtureNote): Omit<FixtureNote, "textKo"> => ({ ...note, text: (korean && textKo) || note.text });
    if (path === "/notes") {
      const unread = unreadNow();
      return route.fulfill({ json: { sessions: unread > 0 || server.muted ? [{ hostId: HOST_A, backend: "tmux", sessionKey: "$3", unread, muted: server.muted }] : [] } });
    }
    if (server.broken) return route.fulfill({ status: 500, json: { success: false, error: { code: "INTERNAL_ERROR", message: "down" } } });
    if (path === "/notes/session") {
      if (server.reading) await server.reading;
      // An end's key, as `session` above makes it: the id, then when it ended.
      const id = `${url.searchParams.get("hostId")}/${url.searchParams.get("tmuxId")}/`;
      const at = url.searchParams.get("at");
      const ends = newest().flatMap((note) => [note.from, note.to]).map(key).filter((one) => one.startsWith(id) && one > id).map((one) => one.slice(id.length));
      const endedAt = url.searchParams.get("endedAt") ?? (at ? (ends.filter((end) => end >= at).sort()[0] ?? null) : null);
      const asked = `${id}${endedAt ?? ""}`;
      const rows = newest().filter((note) => key(note.from) === asked || key(note.to) === asked);
      const { slice, next } = cut(rows, (note) => note.id, url.searchParams.get("cursor"), Number(url.searchParams.get("limit") ?? PAGE.notes));
      return route.fulfill({ json: { notes: slice.map((note) => ({ ...answered(note), direction: key(note.from) === asked ? "sent" : "received" })), next, retentionDays: server.retentionDays, endedAt, asOf: server.now } });
    }
    if (path === "/notes/history") {
      const params = url.searchParams;
      const words = params.get("q")?.toLowerCase();
      const all = newest();
      const ends = (side: "from" | "to") => {
        const sessions = new Map<string, End>();
        for (const row of all) {
          const end = row[side];
          if ("hostId" in end && !sessions.has(end.key)) sessions.set(end.key, end);
        }
        return [...sessions.values()];
      };
      const matches = (end: End, side: "from" | "to") => {
        const host = params.get(side + "Host");
        const session = params.get(side + "Session");
        return (!host && !session) || ("hostId" in end && (!host || end.hostId === host) && (!session || end.key === session));
      };
      const rows = all.filter((note) => {
        if (!matches(note.from, "from") || !matches(note.to, "to")) return false;
        if (params.get("read") === "read" && !note.readAt) return false;
        if (params.get("read") === "unread" && (note.readAt || !note.deliverable)) return false;
        return !words || [note.text, answered(note).text, ...[note.from, note.to].map((end) => "name" in end ? end.name : "")].some((text) => text.toLowerCase().includes(words));
      });
      const cursor = params.get("cursor");
      const { slice, next } = cut(rows, (note) => note.id, cursor, PAGE.notes);
      const json = { notes: slice.map(answered), next, retentionDays: server.retentionDays, fromSessions: cursor ? [] : ends("from"), toSessions: cursor ? [] : ends("to") };
      if (server.hold) await server.hold;
      return route.fulfill({ json });
    }
    return route.fulfill({ status: 404, json: {} });
  });
  return server;
}

export const idle = (more: Partial<Found> = {}): Found => ({ state: "idle", agents: 0, caller: "person", gate: "open", agent: "ok", ...more });

/** What the stream says when the personal feed grew or took something back. */
export const notify = (page: Page): Promise<void> => page.evaluate(() => void dispatchEvent(new Event("notifications-changed")));

/** What the panel's host reports of itself and of the session `API`, instead of what it said before. */
export const hostSays = (page: Page, state: HostState): Promise<void> => page.evaluate((detail) => void dispatchEvent(new CustomEvent("host-state", { detail })), state);

/** What the stream says when a note was left, read or marked. */
export const announce = (page: Page): Promise<void> => page.evaluate(() => void dispatchEvent(new Event("notes-changed")));

/** The panel's host reports these sessions, by tmux id. */
export const report = (page: Page, tmuxIds: string[]): Promise<void> => page.evaluate((detail) => void dispatchEvent(new CustomEvent("host-reported", { detail })), tmuxIds);

/** The person picks a language in the app's own menu. */
export const chooseLanguage = (page: Page, locale: "en" | "ko"): Promise<void> => page.evaluate((detail) => void dispatchEvent(new CustomEvent("choose-language", { detail })), locale);
