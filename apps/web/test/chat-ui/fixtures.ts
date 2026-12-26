import { seenRefusal, seenTimes } from "../chat-seen-refusal";
import type { Page, Route } from "@playwright/test";
import { noteLine } from "@pdmux/core";

/**
 * The chat, note and conversation routes of one session, answered as the server's code answers them: notes newest first,
 * 50 a page (`note-exchange.ts`); an AI chat's messages oldest first, the newest 100, with `before` the id to read on
 * from (`conversations.service.ts`); errors in the product's envelope. 60 notes and 80 messages over three days.
 */
export const HOST = "11111111-1111-4111-8111-111111111111";
export const ENDED_AT = "2026-12-25T05:30:00.000Z";
const NOTE_PAGE = 50;
const HISTORY_PAGE = 100;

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

const summary = (id: string, createdAt: string, connected: boolean) => ({ id, hostId: HOST, backend: "tmux", sessionKey: "$1", provider: "claude", name: "issues", hostLabel: "build-01", connected, createdAt, updatedAt: createdAt, state: "idle" });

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
  /** The row of what the person has not seen, or none. */
  unseen: { notes: number; answers: number } | null = null;
  /** Routes that answer 500 while their name is here. */
  down = new Set<"notes" | "ai">();
  /** What was asked of the server, as `METHOD path?query` and the body. */
  asked: { path: string; method: string; body: unknown }[] = [];
  nudge = { id: "d1", status: "done", refusal: null as string | null, sentAt: at(25, 5, 0) };

  arrive(part: Partial<FixtureNote> = {}): void {
    this.notes.push(note(100 + this.notes.length, at(25, 5, this.notes.length % 60), { text: "a note that just came", readAt: null, readBy: null, deliverable: true, ...part }));
  }

  private row() {
    return { hostId: HOST, backend: "tmux", sessionKey: "$1", hostLabel: "build-01", name: "issues", ended: this.endedAt !== null, endedAt: this.endedAt, chat: null, waiting: null, last: null, notes: 0, answers: 0, conversations: this.chats.map((chat) => chat.summary) };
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

      if (path === "/chat/unseen") {
        const row = this.unseen && { ...this.row(), ...this.unseen, last: { kind: "note", id: "x", at: at(25, 5, 0), text: "x" } };
        return ok({ sessions: row ? [row] : [], asOf: at(25, 5, 0) });
      }
      if (path === "/chat/seen") {
        const refused = seenRefusal(body, [HOST]);
        return refused ? refusal(route, refused.status, refused.code) : ok({ seenAt: seenTimes(body).sort()[0] });
      }
      if (path === "/chat/session") return this.down.has("ai") ? refusal(route, 500, "INTERNAL_ERROR") : ok({ session: this.row(), asOf: at(25, 5, 0) });
      if (path === "/notes" && method === "GET") return ok({ sessions: [{ hostId: HOST, backend: "tmux", sessionKey: "$1", unread: this.unread, muted: this.muted }] });
      if (path === "/notes/session") {
        if (this.down.has("notes")) return refusal(route, 500, "INTERNAL_ERROR");
        const newestFirst = [...this.notes].reverse();
        const cursor = url.searchParams.get("cursor");
        const start = cursor ? newestFirst.findIndex((one) => one.id === cursor) + 1 : 0;
        const slice = newestFirst.slice(start, start + NOTE_PAGE);
        return ok({ notes: slice, next: start + NOTE_PAGE < newestFirst.length ? slice.at(-1)!.id : null, retentionDays: 30, endedAt: this.endedAt, asOf: at(25, 5, 30) });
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
          found.summary = { ...found.summary, connected: false };
          return ok({ ok: true });
        }
        if (this.down.has("ai")) return refusal(route, 500, "INTERNAL_ERROR");
        const before = url.searchParams.get("before");
        const end = before ? found.messages.findIndex((message) => message.id === before) : found.messages.length;
        const start = Math.max(0, end - HISTORY_PAGE);
        return ok({ conversation: found.summary, messages: found.messages.slice(start, end), next: start > 0 ? found.messages[start]!.id : null });
      }
      return refusal(route, 404, "NOT_FOUND");
    });
  }
}
