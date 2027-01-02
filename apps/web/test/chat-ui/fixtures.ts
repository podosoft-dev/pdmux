import { seenRefusal, seenTimes } from "../chat-seen-refusal";
import type { Page, Route } from "@playwright/test";
import { noteLine } from "@pdmux/core";
import { revised } from "../../src/lib/notes/testing";

/**
 * The chat, note and conversation routes of one session, answered as the server's code answers them: notes newest first,
 * 50 a page (`note-exchange.ts`); an AI chat's messages oldest first, the newest 100, with `before` the id to read on
 * from (`conversations.service.ts`); `limit` for fewer of either; the session's row and what the person has seen of it (`chat.service.ts`); errors
 * in the product's envelope. 60 notes and 80 messages over three days.
 */
export const HOST = "11111111-1111-4111-8111-111111111111";
export const ENDED_AT = "2026-12-25T05:30:00.000Z";
export const OTHER_HOST = "22222222-2222-4222-8222-222222222222";
/** A note as a session writes one: dense lines, a list, paths, markup and an address that stay words. */
export const PATH_NOTE = [
  "Deploy work starts. Please check what we share.",
  "- scripts/deploy.sh:42 holds the retry, and the lines below it write the log that the next person reads 🙂",
  "  The default stays; docs/none.md is not there.",
  "1. <b>**bold**</b> and `ticks` # stay",
  "",
  "See https://example.com/a/b.md",
].join("\n");
const NOTE_PAGE = 50;
const HISTORY_PAGE = 100;
/** The server's time of every answer. */
const AS_OF = "2026-12-25T05:30:00.000Z";

/**
 * An end's key as `note-exchange.ts` gives it: 32 hex digits, the same for one end and nobody's id. Not the
 * server's own hash: the harness page loads this file too, and a browser has no `node:crypto`.
 */
export function endKey(end: string): string {
  let hash = 0xcbf29ce484222325n;
  let key = "";
  for (const round of ["0", "1"]) {
    for (const letter of round + end) hash = BigInt.asUintN(64, (hash ^ BigInt(letter.codePointAt(0)!)) * 0x100000001b3n);
    key += hash.toString(16).padStart(16, "0");
  }
  return key;
}
const session = (name: string, sessionKey: string, hostLabel = "build-01") => ({ kind: "session", hidden: false, key: endKey(`${HOST}/${sessionKey}`), hostId: HOST, hostLabel, backend: "tmux", sessionKey, name, ended: false, endedAt: null });
const SELF = session("issues", "$1");
const DEPLOY = session("deploy", "$2");
const DOCS = session("docs", "$3", "web-02");
const ME = { kind: "person", key: endKey("person:u1"), name: "Haneul", mine: true };
const PAT = { kind: "person", key: endKey("person:u2"), name: "Pat" };

export interface FixtureNote {
  id: string;
  from: unknown;
  to: unknown;
  kind: "text" | "overlap";
  text: string;
  createdAt: string;
  readAt: string | null;
  readBy: "session" | "person" | null;
  deliverable: boolean;
  direction: "received" | "sent";
}
export interface FixtureMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt: string;
}

const at = (day: number, hour: number, minute: number): string => new Date(Date.UTC(2026, 11, day, hour, minute)).toISOString();
export const LONG_ANSWER = [
  "I read issue #42. Both places change:",
  "",
  "- `tasklist/__main__.py` trims the title",
  "- `tests/test_add.py` gets an empty-title test",
  "",
  "| file | lines |",
  "| --- | --- |",
  "| `tasklist/__main__.py` | +6 |",
  "| `tests/test_add.py` | +14 |",
  "",
  "```python",
  "def add(title: str) -> None:  # a line long enough to need its own sideways scroll in a narrow panel",
  "    if not title.strip():",
  "        raise ValueError('empty title')",
  "```",
].join("\n");
export const LITERAL = "See https://example.com/a and **stars**, <b>bold</b> and [a link](https://example.com)";
export const LONG_NOTE = `${"One sentence of a long note. ".repeat(100)}🙂`.slice(0, 2_000);

function note(id: number, when: string, part: Partial<FixtureNote> = {}): FixtureNote {
  return { id: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`, from: DEPLOY, to: SELF, kind: "text", text: `note ${id}: I am changing the deploy script.`, createdAt: when, readAt: when, readBy: "session", deliverable: false, direction: "received", ...part };
}

/** Oldest first. */
function notes(): FixtureNote[] {
  const all: FixtureNote[] = [];
  for (let index = 0; index < 52; index += 1) {
    const day = 23 + Math.floor(index / 18);
    const sent = index % 3 === 1;
    all.push(note(index, at(day, 1, index % 60), sent ? { from: SELF, to: DEPLOY, direction: "sent", text: `note ${index}: only the add branch on line 13 changes.` } : index % 3 === 2 ? { from: DOCS, text: `note ${index}: change the documents too.` } : {}));
  }
  all.push(note(52, at(25, 3, 0), { text: LITERAL }));
  all.push(note(53, at(25, 3, 1), { from: PAT, text: LONG_NOTE }));
  all.push(note(54, at(25, 3, 2), { from: SELF, to: DOCS, direction: "sent", text: "I change the add branch on line 13. I leave everything above it alone." }));
  all.push(note(55, at(25, 3, 3), { from: { kind: "pdmux", key: endKey("pdmux"), name: "pdmux" }, kind: "overlap", text: "Two sessions are changing the same folder." }));
  all.push(note(56, at(25, 3, 4), { from: { kind: "session", hidden: true } }));
  all.push(note(57, at(25, 4, 0), { from: ME, text: "When you are done, leave the test results for the docs session too.", readAt: null, readBy: null, deliverable: true }));
  all.push(note(58, at(25, 4, 30), { text: "The deploy is done. You may change __main__.py now." }));
  all.push(note(59, at(23, 0, 0), { from: PAT, text: "from the first day" }));
  return all.sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
}

function messages(chat: "a" | "b"): FixtureMessage[] {
  const all: FixtureMessage[] = [];
  const count = chat === "a" ? 40 : 40;
  for (let index = 0; index < count; index += 1) {
    const day = chat === "a" ? 23 + Math.floor(index / 30) : 24 + Math.floor(index / 20);
    all.push({ id: `${chat}${String(index).padStart(3, "0")}`, role: index % 2 ? "assistant" : "user", text: index % 2 ? `answer ${chat}${index}: fixed. All 12 tests pass.` : `prompt ${chat}${index}: fix the issue, please.`, createdAt: at(day, 2, index) });
  }
  if (chat === "b") {
    all.push({ id: "bwake", role: "user", text: noteLine(2, "/opt/pdmux/bin/pdmux-agent"), createdAt: at(25, 4, 10) });
    all.push({ id: "bprompt", role: "user", text: "Fix issue #42. An empty title must be refused.", createdAt: at(25, 4, 40) });
    all.push({ id: "blong", role: "assistant", text: LONG_ANSWER, createdAt: at(25, 4, 41) });
    all.push({ id: "bdone", role: "assistant", text: "Fixed. 20 lines changed.", createdAt: at(25, 4, 50) });
  }
  return all;
}

const summary = (id: string, createdAt: string, connected: boolean) => ({ id, hostId: HOST, backend: "tmux", sessionKey: "$1", provider: "claude", name: "issues", hostLabel: "build-01", connected, createdAt, updatedAt: createdAt, state: connected ? "idle" : "ended" });
/** A chat whose session ended, or that was taken off it. */
export const over = <T extends { connected: boolean; state: string }>(chat: T): T => ({ ...chat, connected: false, state: "ended" });

/** A message as a row's line: white space collapsed, 160 code points. */
const lineText = (text: string): string => [...text.replace(/\s+/g, " ").trim()].slice(0, 160).join("");
const noteLineOf = ({ id, createdAt, text, direction, from, to }: FixtureNote) => ({ kind: "note", id, at: createdAt, text: lineText(text), direction, from, to });
const messageLineOf = ({ id, role, createdAt, text }: FixtureMessage) => ({ kind: role === "user" ? "prompt" : "answer", id, at: createdAt, text: lineText(text) });
const newestOf = <T extends { at: string }>(lines: T[]): T | null => lines.reduce<T | null>((newest, one) => (newest && newest.at >= one.at ? newest : one), null);

/** The stream's notice that what this person has seen moved, on the harness page. */
export const seenMoved = (page: Page): void =>
  void page.evaluate(() => (window as unknown as { chat?: { fire(kind: string): void } }).chat?.fire("seen")).catch(() => undefined);

const refusal = (route: Route, status: number, code: string): Promise<void> => route.fulfill({ status, contentType: "application/json", body: JSON.stringify({ success: false, error: { code, message: code } }) });

export class Server {
  notes = notes();
  chats = [
    { summary: summary("chat-b", at(24, 0, 0), true), messages: messages("b") },
    { summary: summary("chat-a", at(23, 0, 0), false), messages: messages("a") },
  ];
  unread = 1;
  muted = false;
  /** When the session ended; set to end it. */
  endedAt: string | null = null;
  /** How far the person has seen the notes and the answers: all there is at first, and what comes later is new. */
  private seenAt = { notesAt: this.toSee().at(-1)!.createdAt, answersAt: this.answers().at(-1)!.createdAt };
  /** What every question about paths is refused with, while set. */
  fileRefusal: { status: number; code: string } | null = null;
  /** Routes that answer 500 while their name is here. */
  down = new Set<"notes" | "ai">();
  /** What was asked of the server, as `METHOD path?query` and the body. */
  asked: { path: string; method: string; body: unknown }[] = [];
  /** A server of 0.34.1 and before, which refuses a parameter it does not know. */
  old = false;
  /** The page further back of this kind fails while it is here. */
  olderDown: "notes" | "ai" | null = null;
  /** What an older page waits for before it is answered. */
  olderHeld: Promise<void> | null = null;
  nudge = { id: "d1", status: "done", refusal: null as string | null, sentAt: at(25, 5, 0) };

  arrive(part: Partial<FixtureNote> = {}): void {
    this.notes.push(note(100 + this.notes.length, at(25, 5, this.notes.length % 60), { text: "a note that just came", readAt: null, readBy: null, deliverable: true, ...part }));
  }

  /** The notes that count for the person: what the session received and they did not leave. Oldest first. */
  private toSee(): FixtureNote[] {
    return this.notes.filter((one) => one.direction === "received" && !(one.from as { mine?: true }).mine).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  private answers(): FixtureMessage[] {
    return this.chats.flatMap((chat) => chat.messages).filter((one) => one.role === "assistant").sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  /** So many of the newest notes and answers were not seen yet. */
  set unseen({ notes, answers }: { notes: number; answers: number }) {
    this.seenAt = { notesAt: this.toSee().at(-1 - notes)?.createdAt ?? "", answersAt: this.answers().at(-1 - answers)?.createdAt ?? "" };
  }

  /** `PUT /chat/seen`: each time moves forward, for what there is a message of. How far all of it is seen, and whether anything moved. */
  private see(body: unknown): { seenAt: string; moved: boolean } {
    const given = body as { at?: string; notesAt?: string; answersAt?: string };
    const there = [...(this.notes.length > 0 ? ["notesAt" as const] : []), ...(this.chats.some((chat) => chat.messages.length > 0) ? ["answersAt" as const] : [])];
    let moved = false;
    for (const kind of there) {
      const time = given[kind] ?? given.at;
      if (!time || time <= this.seenAt[kind]) continue;
      this.seenAt[kind] = time;
      moved = true;
    }
    return { seenAt: (there.length > 0 ? there.map((kind) => this.seenAt[kind]) : seenTimes(body)).sort()[0]!, moved };
  }

  private summaries() {
    return this.chats.map(({ summary: chat, messages: said }) => {
      const last = said.at(-1);
      return { ...(this.endedAt ? over(chat) : chat), ...(last ? { lastRole: last.role, lastMessageId: last.id } : {}) };
    });
  }

  /** The session's row, or null while nothing was said in it. Without a note nothing says when it ended: its newest chat names it. */
  private row() {
    if (this.notes.length === 0 && this.chats.length === 0) return null;
    const ended = this.endedAt !== null;
    const endedAt = this.notes.length > 0 ? this.endedAt : null;
    const notes = this.toSee().filter((one) => one.createdAt > this.seenAt.notesAt);
    const answers = this.answers().filter((one) => one.createdAt > this.seenAt.answersAt);
    const row = { hostId: HOST, backend: "tmux", sessionKey: "$1", hostLabel: "build-01", name: "issues", ended, endedAt, chat: ended && !endedAt ? this.chats[0]!.summary.id : null, waiting: null, notes: notes.length, answers: answers.length };
    return {
      listed: { ...row, last: newestOf([...this.notes.map(noteLineOf), ...this.chats.flatMap((chat) => chat.messages).map(messageLineOf)]), conversations: this.summaries() },
      unseen: { ...row, last: newestOf([...notes.map(noteLineOf), ...answers.map(messageLineOf)]) },
    };
  }

  /** The row a caller names; undefined where nothing of it can be read. ⚠ AN ID ALONE IS THE SESSION THAT RUNS: once it ended there is none. */
  private named(query: URLSearchParams) {
    const row = this.row();
    const chat = query.get("chat");
    if (chat) return this.chats.some((one) => one.summary.id === chat) ? row : undefined;
    if (query.get("hostId") !== HOST) return undefined;
    const endedAt = query.get("endedAt");
    return row && query.get("sessionKey") === "$1" && row.listed.ended === (endedAt !== null) && row.listed.endedAt === endedAt ? row : null;
  }

  async serve(page: Page): Promise<void> {
    await page.route("**/api/**", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const path = url.pathname.replace(/^\/api/, "");
      const method = request.method();
      const body = request.postData() ? (request.postDataJSON() as unknown) : null;
      this.asked.push({ path: `${path}${url.search}`, method, body });
      const ok = (value: unknown): Promise<void> => route.fulfill({ contentType: "application/json", body: JSON.stringify(value) });

      // `GET /hosts/:hostId/files/resolve` and `…/content`: one entry per path in order, no file and no temp file for what is not one.
      const files = /^\/hosts\/[^/]+\/files\/(resolve|content)$/.exec(path);
      if (files) {
        if (this.fileRefusal) return refusal(route, this.fileRefusal.status, this.fileRefusal.code);
        if (files[1] === "resolve") return ok({ entries: url.searchParams.getAll("path").map((one) => ({ path: one, file: /\.(json|md|py|sh|ts)$/.test(one) && !one.includes("none") ? `work/${one}` : null, temp: null })) });
        const lines = Array.from({ length: 80 }, (_, index) => `line ${index + 1}`);
        return ok({ path: url.searchParams.get("path"), lines, binary: false, truncated: false, bytes: lines.join("\n").length, error: null });
      }

      const limit = url.searchParams.get("limit");
      const most = path === "/notes/session" ? NOTE_PAGE : HISTORY_PAGE;
      if ((limit !== null || url.searchParams.has("since")) && (this.old || !(Number(limit) >= 1 && Number(limit) <= most))) return refusal(route, 400, "VALIDATION_ERROR");
      const size = Number(limit ?? most);
      const kind = url.searchParams.has("cursor") ? "notes" : url.searchParams.has("before") ? "ai" : null;
      if (kind && this.olderHeld) await this.olderHeld;
      if (kind && this.olderDown === kind) return refusal(route, 500, "INTERNAL_ERROR");

      if (path === "/chat/unseen") {
        const row = this.row()?.unseen;
        return ok({ sessions: row && row.notes + row.answers > 0 ? [row] : [], more: false, asOf: AS_OF });
      }
      if (path === "/chat/seen") {
        const refused = seenRefusal(body, [HOST]);
        if (refused) return refusal(route, refused.status, refused.code);
        const { seenAt, moved } = this.see(body);
        if (moved) seenMoved(page);
        return ok({ seenAt });
      }
      if (path === "/chat/session") {
        if (this.down.has("ai")) return refusal(route, 500, "INTERNAL_ERROR");
        const row = this.named(url.searchParams);
        return row === undefined ? refusal(route, 404, "CHAT_SESSION_NOT_FOUND") : ok({ session: row?.listed ?? null, asOf: AS_OF });
      }
      if (path === "/notes" && method === "GET") return ok({ sessions: this.unread > 0 || this.muted ? [{ hostId: HOST, backend: "tmux", sessionKey: "$1", unread: this.unread, muted: this.muted }] : [] });
      if (path === "/notes/session") {
        if (this.down.has("notes")) return refusal(route, 500, "INTERNAL_ERROR");
        // The session that ended then, or that ran at `at` and has ended since; by its id alone, the one that runs.
        const [then, opened] = [url.searchParams.get("endedAt"), url.searchParams.get("at")];
        const endedAt = then ?? (this.endedAt && opened && this.notes.length > 0 && this.endedAt >= opened ? this.endedAt : null);
        const newestFirst = endedAt === this.endedAt ? [...this.notes].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)) : [];
        const cursor = url.searchParams.get("cursor");
        const placeOf = (one: FixtureNote): string => `${one.createdAt} ${one.id}`;
        const rest = newestFirst.filter((one) => !cursor || placeOf(one) < cursor);
        const slice = rest.slice(0, size);
        const next = rest.length > size ? placeOf(slice.at(-1)!) : null;
        const since = url.searchParams.get("since") ?? undefined;
        return ok({ ...(this.old ? { notes: slice } : revised(newestFirst, slice, next, since)), next, retentionDays: 30, endedAt, asOf: AS_OF });
      }
      if (path === "/notes/accepting") {
        this.muted = !(body as { accepting: boolean }).accepting;
        return ok({ accepting: !this.muted });
      }
      if (path === "/notes/ack") {
        const marked = this.unread;
        this.unread = 0;
        this.notes = this.notes.map((one) => (one.readAt ? one : { ...one, readAt: at(25, 5, 20), readBy: "person", deliverable: false }));
        return ok({ marked });
      }
      if (path === "/notes/nudge") return ok({ dispatch: this.nudge });
      const chat = /^\/conversations\/([^/]+)(\/disconnect)?$/.exec(path);
      if (chat) {
        const found = this.chats.find((one) => one.summary.id === chat[1]);
        if (!found) return refusal(route, 404, "CONVERSATION_NOT_FOUND");
        if (chat[2]) {
          found.summary = over(found.summary);
          return ok({ ok: true });
        }
        if (this.down.has("ai")) return refusal(route, 500, "INTERNAL_ERROR");
        const before = url.searchParams.get("before");
        const end = before ? found.messages.findIndex((message) => message.id === before) : found.messages.length;
        if (end < 0) return refusal(route, 404, "CONVERSATION_NOT_FOUND");
        const start = Math.max(0, end - size);
        return ok({ conversation: this.summaries()[this.chats.indexOf(found)], messages: found.messages.slice(start, end), next: start > 0 ? found.messages[start]!.id : null });
      }
      return refusal(route, 404, "NOT_FOUND");
    });
  }
}

/** Three notes with paths: one from a session of another host, one this session sent, one the person left for it. */
export function pathNotes(server: Server): void {
  const deploy = { ...session("deploy", "$7", "web-02"), key: endKey(`${OTHER_HOST}/$7`), hostId: OTHER_HOST };
  server.notes = [
    note(1, at(25, 4, 1), { from: deploy, text: PATH_NOTE }),
    note(2, at(25, 4, 2), { from: SELF, to: deploy, direction: "sent", text: "I only change tests/test_add.py" }),
    note(3, at(25, 4, 3), { from: ME, text: "Then read README.md and src/app.ts", readAt: null, readBy: null }),
  ];
  server.chats = [];
}
