import { seenRefusal, seenTimes } from "../chat-seen-refusal";
import type { Page, Route } from "@playwright/test";
import { noteLine } from "@pdmux/core";
import { endKey, HOST, over, seenMoved, Server } from "../chat-ui/fixtures";

export { HOST };

/**
 * The routes of the list, answered as `apps/api/src/chat/chat.service.ts` answers them: every waiting row on the
 * first page, pages of 40 after it, newest message first, `q` over the name, the host and the messages, `show` by what
 * a session has and not by its newest message. What a row says of its session is what its chat then holds; `issues` has
 * the notes and chats of `../chat-ui/fixtures`. 62 sessions, one waiting, one that ended with no note to say when.
 */
export const PAGE = 40;
export const AS_OF = "2026-12-25T06:00:00.000Z";
export const LONG_NAME = "release-candidate-verification-with-a-very-long-session-name";

export interface Line {
  kind: "note" | "prompt" | "answer";
  id: string;
  at: string;
  text: string;
  direction?: "received" | "sent";
  from?: unknown;
  to?: unknown;
}

export interface Row {
  hostId: string;
  backend: "tmux" | "native";
  sessionKey: string;
  hostLabel: string;
  name: string;
  ended: boolean;
  endedAt: string | null;
  chat: string | null;
  notes: number;
  answers: number;
  waiting: { id: string; kind: string; text: string } | null;
  last: Line | null;
  found?: Line;
  conversations: Chat[];
  /** The fixture's own: its other messages, and the newest unseen one where that is not `last`. */
  older?: Line[];
  unseen?: Line;
}

export interface Chat {
  id: string;
  hostId: string;
  hostLabel: string;
  backend: "tmux" | "native";
  sessionKey: string;
  name: string;
  provider: string;
  connected: boolean;
  createdAt: string;
  updatedAt: string;
  state: string;
}

const session = (name: string, sessionKey: string, hostLabel = "build-01") => ({ kind: "session", hidden: false, key: endKey(`${HOST}/${sessionKey}`), hostId: HOST, hostLabel, backend: "tmux", sessionKey, name, ended: false, endedAt: null });
const ME = { kind: "person", key: endKey("person:u1"), name: "Haneul", mine: true };
const at = (day: number, hour: number, minute: number): string => new Date(Date.UTC(2026, 11, day, hour, minute)).toISOString();

let chats = 0;
function chatOf({ hostId, hostLabel, backend, sessionKey, name }: Omit<Row, "conversations">, createdAt: string): Chat {
  chats += 1;
  return { id: `c0000000-0000-4000-8000-${String(chats).padStart(12, "0")}`, hostId, hostLabel, backend, sessionKey, name, provider: "claude", connected: true, createdAt, updatedAt: createdAt, state: "idle" };
}
const linesOf = (one: Row): Line[] => [one.last, one.unseen, ...(one.older ?? [])].flatMap((line) => line ?? []);
const hasNotes = (one: Row): boolean => linesOf(one).some((line) => line.kind === "note");

/** A session's row; an AI that said something has a chat. */
function row(sessionKey: string, name: string, part: Partial<Row> = {}): Row {
  const one = { hostId: HOST, backend: "tmux" as const, sessionKey, hostLabel: "build-01", name, ended: false, endedAt: null, chat: null, notes: 0, answers: 0, waiting: null, last: null, ...part };
  const said = linesOf({ ...one, conversations: [] }).filter((line) => line.kind !== "note").map((line) => line.at).sort();
  return { ...one, conversations: said[0] ? [chatOf(one, said[0])] : [] };
}
/** The session ended: at a time its notes say, else its newest chat is all that names it. */
const endedOf = (one: Row, at: string): Row => ({
  ...one, ended: true, waiting: null, conversations: one.conversations.map(over), ...(hasNotes(one) ? { endedAt: at } : { chat: one.conversations[0]!.id }),
});

const answer = (id: string, when: string, text: string): Line => ({ kind: "answer", id, at: when, text });
const note = (id: string, when: string, text: string, from: unknown, to: unknown = session("issues", "$1")): Line => ({ kind: "note", id, at: when, text, direction: "received", from, to });

export function rows(): Row[] {
  const list: Row[] = [
    row("$9", "review", { last: answer("r1", at(25, 4, 52), "I will push the branch once you allow it."), waiting: { id: "ask-1", kind: "permission", text: "Bash: git push origin fix/42" }, notes: 0, answers: 1 }),
    row("$1", "issues", { last: answer("a1", at(25, 5, 11), "Fixed. All 12 tests pass."), older: [note("n0", at(25, 4, 30), "The deploy is done.", session("deploy", "$2")), { kind: "prompt", id: "p0", at: at(24, 1, 0), text: "Please reject the empty title needle-old" }] }),
    row("$2", "deploy", { notes: 1, last: note("n1", at(25, 5, 6), "I only change the add branch at line 13. I will not touch anything above it.", session("issues", "$1"), session("deploy", "$2")) }),
    row("$3", "tasklist", { hostLabel: "web-02", last: answer("a2", at(25, 4, 41), "All 12 passed in 0.84 seconds.") }),
    row("$4", "docs", { hostLabel: "web-02", last: note("n2", at(25, 4, 20), "Please write the new command in the README.", ME) }),
    row("$5", "nightly", { hostLabel: "db-01", notes: 2, answers: 1, last: { kind: "prompt", id: "q3", at: at(24, 22, 5), text: "What changed tonight?" }, unseen: note("n3", at(24, 22, 0), "Two sessions are changing the same folder.", { kind: "pdmux", key: endKey("pdmux"), name: "pdmux" }, session("nightly", "$5", "db-01")), older: [answer("a5", at(24, 21, 0), "The build is green.")] }),
    endedOf(row("$6", "migrate", { hostLabel: "db-01", last: answer("a3", at(23, 8, 0), "I checked all 14 moved tables."), older: [{ kind: "prompt", id: "q6", at: at(23, 7, 50), text: "Check the moved tables, please." }] }), at(23, 9, 0)),
    row("$7", "wake", { last: { kind: "prompt", id: "w1", at: at(23, 7, 0), text: noteLine(2, "/opt/pdmux/bin/pdmux-agent").slice(0, 160) } }),
    row("$8", LONG_NAME, { hostLabel: "a-host-with-a-long-label-for-checking-the-row", notes: 120, last: note("n4", at(23, 6, 0), `${"a long note ".repeat(20)}🙂`.slice(0, 160), session(LONG_NAME, "$8")) }),
  ];
  for (let index = 0; index < 53; index += 1) {
    list.push(row(`$${100 + index}`, `batch-${String(index).padStart(2, "0")}`, { last: answer(`b${index}`, at(22, 20 - (index % 20), 59 - index % 60), `Step ${index} done.`) }));
  }
  return list;
}

const refusal = (route: Route, status: number, code: string): Promise<void> => route.fulfill({ status, contentType: "application/json", body: JSON.stringify({ success: false, error: { code, message: code } }) });
const place = (one: Row): { at: string; key: string } => ({ at: one.last?.at ?? one.conversations[0]?.createdAt ?? "", key: `${one.sessionKey}/${one.endedAt ?? one.chat ?? "run"}` });
const byPlace = (a: { at: string; key: string }, b: { at: string; key: string }): number => b.at.localeCompare(a.at) || (a.key < b.key ? 1 : a.key > b.key ? -1 : 0);
const order = (a: Row, b: Row): number => byPlace(place(a), place(b));
const cursorOf = (one: Row): string => Buffer.from(JSON.stringify(place(one))).toString("base64url");
const unseen = (one: Row): number => one.notes + one.answers;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** What is in a chat, as `GET /conversations/:id` gives it. */
const messagesOf = (one: Row) => linesOf(one).filter((line) => line.kind !== "note").sort((a, b) => a.at.localeCompare(b.at)).map((line) => ({ id: line.id, role: line.kind === "answer" ? "assistant" : "user", text: line.text, createdAt: line.at }));

export class ListServer {
  chat = new Server();
  rows = rows();
  /** `GET /chat/sessions` fails while set. */
  down = false;
  /** The server's clock moves on with every read and with everything that happens. */
  private now = Date.parse(AS_OF);
  private time(ms = 1): string {
    return new Date((this.now += ms)).toISOString();
  }
  /** `GET /chat/session` fails while set. */
  sessionDown = false;
  canManage = true;
  /** What the host reports; a session that is started joins it. */
  hostSessions = [{ backend: "tmux", tmuxId: "$1", name: "issues", activity: { state: "idle", profile: "claude" } }];
  retentionDays = 30;
  /** Holds back the answer of a search for these words, until the test lets it go. */
  held = new Map<string, () => void>();
  delay = new Set<string>();
  asked: { method: string; path: string; body: unknown }[] = [];
  /** The session whose notes and chats are `chat`'s. */
  private readonly open = this.rows.find((one) => one.name === "issues")!;

  constructor() {
    this.open.conversations = this.chat.chats.map((chat) => ({ ...chat.summary, backend: "tmux" }));
    for (const { id, text, at: createdAt } of [this.open.last!]) this.chat.chats[0]!.messages.push({ id, role: "assistant", text, createdAt });
  }

  /** A new answer of a session's AI, a moment after everything before it. */
  arrive(sessionKey: string, text: string): void {
    const last = answer(text, this.time(), text);
    this.rows = this.rows.map((one) => {
      if (one.sessionKey !== sessionKey || one.ended) return one;
      return { ...one, answers: one.answers + 1, last, unseen: undefined, older: linesOf(one), conversations: one.conversations.length > 0 ? one.conversations : [chatOf(one, last.at)] };
    });
  }

  end(sessionKey: string): void {
    const endedAt = this.time(1_000);
    this.rows = this.rows.map((one) => {
      if (one.sessionKey !== sessionKey || one.ended) return one;
      if (this.isOpen(one)) this.chat.endedAt = endedAt;
      return endedOf(one, endedAt);
    });
  }

  private isOpen(one: Row | undefined): boolean {
    return one?.sessionKey === this.open.sessionKey && one.name === this.open.name;
  }

  /** The person saw these rows: each kind up to its time, when nothing of it came after. Whether anything moved. */
  private see(which: (one: Row) => boolean, upTo: { notesAt?: string; answersAt?: string }): boolean {
    let moved = false;
    this.rows = this.rows.map((one) => {
      if (!which(one)) return one;
      const newest = (note: boolean): string => linesOf(one).filter((line) => (note ? line.kind === "note" : line.kind === "answer")).map((line) => line.at).sort().at(-1) ?? "";
      const notes = upTo.notesAt && newest(true) <= upTo.notesAt ? 0 : one.notes;
      const answers = upTo.answersAt && newest(false) <= upTo.answersAt ? 0 : one.answers;
      moved ||= notes !== one.notes || answers !== one.answers;
      return { ...one, notes, answers };
    });
    return moved;
  }

  /** The session a caller names by its parts. ⚠ AN ID ALONE IS THE SESSION THAT RUNS: one that ended with no note is named by its chat alone. */
  private byParts(sessionKey: string | null, endedAt: string | null): Row | undefined {
    return this.rows.find((one) => one.sessionKey === sessionKey && one.ended === (endedAt !== null) && one.endedAt === endedAt);
  }
  private byChat(id: string): Row | undefined {
    return this.rows.find((one) => one.conversations.some((chat) => chat.id === id));
  }

  start(sessionKey: string, name: string): void {
    this.rows = [...this.rows, row(sessionKey, name, { last: answer(name, this.time(1_000), `Hello from ${name}.`) })];
  }

  private answered(one: Row): Row {
    const { older, unseen: newest, ...sent } = one;
    void older;
    void newest;
    return sent;
  }
  /** A row of `GET /chat/unseen`: its last message is the newest unseen one, and none where the AI only waits. */
  private unseenRow(one: Row): Omit<Row, "conversations"> {
    const { conversations, ...sent } = this.answered(one);
    void conversations;
    return { ...sent, last: unseen(one) > 0 ? (one.unseen ?? one.last) : null };
  }

  private sessions(query: URLSearchParams): { sessions: Row[]; next: string | null; asOf: string } {
    const q = query.get("q")?.toLowerCase();
    const show = query.get("show") ?? "all";
    const listed = this.rows.flatMap((one) => {
      if (show === "new" && unseen(one) === 0 && !one.waiting) return [];
      if (show === "ai" && one.conversations.length === 0) return [];
      if (show === "notes" && !hasNotes(one)) return [];
      if (!q) return [one];
      const found = linesOf(one).sort((a, b) => b.at.localeCompare(a.at)).find((line) => line.text.toLowerCase().includes(q));
      if (found) return [{ ...one, found }];
      return one.name.toLowerCase().includes(q) || one.hostLabel.toLowerCase().includes(q) ? [one] : [];
    });
    const cursor = query.get("cursor");
    const after = cursor ? (JSON.parse(Buffer.from(cursor, "base64url").toString()) as { at: string; key: string }) : null;
    const waiting = cursor ? [] : listed.filter((one) => one.waiting).sort(order);
    const others = listed.filter((one) => !one.waiting).sort(order).filter((one) => !after || byPlace(after, place(one)) < 0);
    const page = others.slice(0, Math.max(0, PAGE - waiting.length));
    const edge = page.at(-1);
    return { sessions: [...waiting, ...page].map((one) => this.answered(one)), next: edge && others.length > page.length ? cursorOf(edge) : null, asOf: this.time() };
  }

  async serve(page: Page): Promise<void> {
    await this.chat.serve(page);
    await page.route("**/api/**", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const path = url.pathname.replace(/^\/api/, "");
      const method = request.method();
      const body = request.postData() ? (request.postDataJSON() as unknown) : null;
      const ok = (value: unknown): Promise<void> => route.fulfill({ contentType: "application/json", body: JSON.stringify(value) });
      const mine = () => this.asked.push({ method, path: `${path}${url.search}`, body });

      if (path === "/chat/sessions") {
        mine();
        if (this.down) return refusal(route, 500, "INTERNAL_ERROR");
        const q = url.searchParams.get("q") ?? "";
        if (this.delay.has(q)) await new Promise<void>((resolve) => this.held.set(q, resolve));
        return ok(this.sessions(url.searchParams));
      }
      if (path === "/chat/unseen") {
        const asOf = this.time();
        const newest = (one: Row): string => this.unseenRow(one).last?.at ?? "";
        const sessions = this.rows.filter((one) => unseen(one) > 0 || one.waiting).sort((a, b) => Number(!!b.waiting) - Number(!!a.waiting) || newest(b).localeCompare(newest(a)));
        return ok({ sessions: sessions.map((one) => this.unseenRow(one)), more: false, asOf });
      }
      if (path === "/chat/session") {
        mine();
        if (this.sessionDown) return refusal(route, 500, "INTERNAL_ERROR");
        const chat = url.searchParams.get("chat");
        const host = url.searchParams.get("hostId");
        if (chat ? !UUID.test(chat) && !this.byChat(chat) : !UUID.test(host ?? "")) return refusal(route, 400, "VALIDATION_ERROR");
        const found = chat ? this.byChat(chat) : this.byParts(url.searchParams.get("sessionKey"), url.searchParams.get("endedAt"));
        // A host that can be read has no such session: that is no refusal.
        if (chat ? !found : host !== HOST) return refusal(route, 404, "CHAT_SESSION_NOT_FOUND");
        return ok({ session: found ? this.answered(found) : null, asOf: this.time() });
      }
      if (path === "/chat/seen-all") {
        mine();
        const { at: upTo } = body as { at: string };
        if (this.see(() => true, { notesAt: upTo, answersAt: upTo })) seenMoved(page);
        return ok({ since: upTo });
      }
      if (path === "/chat/seen") {
        const refused = seenRefusal(body, this.rows.map((one) => one.hostId));
        if (refused) return refusal(route, refused.status, refused.code);
        const given = body as { chat?: string; sessionKey?: string; endedAt?: string; at?: string; notesAt?: string; answersAt?: string };
        const found = given.chat ? this.byChat(given.chat) : this.byParts(given.sessionKey ?? null, given.endedAt ?? null);
        if (given.chat && !found) return refusal(route, 404, "CHAT_SESSION_NOT_FOUND");
        if (this.see((one) => one === found, { notesAt: given.notesAt ?? given.at, answersAt: given.answersAt ?? given.at })) seenMoved(page);
        return ok({ seenAt: seenTimes(body).sort()[0] });
      }
      // What the chat of a row reads. `issues` is the other fixture's, which knows when it ended.
      if (path === "/notes/session") {
        const [key, then, opened] = ["tmuxId", "endedAt", "at"].map((name) => url.searchParams.get(name));
        const later = opened && this.rows.filter((one) => one.sessionKey === key && one.endedAt && one.endedAt >= opened).map((one) => one.endedAt!).sort()[0];
        const endedAt = then ?? (later || null);
        const found = this.byParts(key ?? null, endedAt);
        if (this.isOpen(found)) return route.fallback();
        const notes = found ? linesOf(found).filter((line) => line.kind === "note").sort((a, b) => b.at.localeCompare(a.at)) : [];
        return ok({ notes: notes.map(({ id, at: createdAt, text, direction, from, to }) => ({ id, from, to, kind: "text", text, createdAt, readAt: createdAt, readBy: "session", deliverable: false, direction })), next: null, retentionDays: 30, endedAt, asOf: this.time() });
      }
      const read = method === "GET" ? this.byChat(/^\/conversations\/([^/]+)$/.exec(path)?.[1] ?? "") : undefined;
      if (read && !this.isOpen(read)) return ok({ conversation: read.conversations[0], messages: messagesOf(read), next: null });
      if (path === "/conversations" && method === "GET") {
        mine();
        return ok({ conversations: this.rows.flatMap((one) => one.conversations), retentionDays: this.retentionDays, canManage: this.canManage });
      }
      if (path === "/conversations/retention") {
        mine();
        this.retentionDays = (body as { days: number }).days;
        return ok({ retentionDays: this.retentionDays });
      }
      if (path === "/hosts") {
        return ok([{ id: HOST, label: "build-01", enabled: true, online: true, connected: true, sharing: null, sessions: this.hostSessions, aiPrograms: { programs: [{ id: "claude", models: [] }] } }]);
      }
      const dispatch = { id: "receipt", status: "done", code: null, sentAt: AS_OF };
      if (path === "/conversations/start") {
        mine();
        this.hostSessions.push({ backend: "tmux", tmuxId: "$7", name: (body as { name?: string }).name ?? "new", activity: { state: "idle", profile: "claude" } });
        return ok({ target: { hostId: HOST, backend: "tmux", sessionKey: "$7" }, dispatch });
      }
      if (path === "/conversations" && method === "POST") {
        mine();
        const { sessionKey } = body as { sessionKey: string };
        const known = this.byParts(sessionKey, null) ?? row(sessionKey, this.hostSessions.find((one) => one.tmuxId === sessionKey)?.name ?? sessionKey);
        const conversation = chatOf(known, this.time());
        this.rows = [...this.rows.filter((one) => one !== known), { ...known, conversations: [conversation, ...known.conversations.map(over)] }];
        return ok({ conversation });
      }
      if (path === "/notes/history") {
        mine();
        return ok({ notes: [], next: null, retentionDays: 30, fromSessions: [], toSessions: [] });
      }
      return route.fallback();
    });
  }
}
