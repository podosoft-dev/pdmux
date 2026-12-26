import { seenRefusal, seenTimes } from "../chat-seen-refusal";
import type { Page, Route } from "@playwright/test";
import { noteLine } from "@pdmux/core";
import { endKey, HOST, Server } from "../chat-ui/fixtures";

export { HOST };

/**
 * The routes of the list, answered as `apps/api/src/chat/chat.service.ts` answers them: every waiting row on the
 * first page, pages of 40 after it, newest message first, `q` over the name, the host and the messages, `show` as
 * it filters there. The open session's own routes are `../chat-ui/fixtures`'. 62 sessions, one waiting.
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
  conversations: { id: string; createdAt: string }[];
  /** The fixture's own: what a search reads besides `last`. */
  older?: Line[];
}

const session = (name: string, sessionKey: string, hostLabel = "build-01") => ({ kind: "session", hidden: false, key: endKey(`${HOST}/${sessionKey}`), hostId: HOST, hostLabel, backend: "tmux", sessionKey, name, ended: false, endedAt: null });
const ME = { kind: "person", key: endKey("person:u1"), name: "Haneul", mine: true };
const at = (day: number, hour: number, minute: number): string => new Date(Date.UTC(2026, 11, day, hour, minute)).toISOString();

function row(sessionKey: string, name: string, part: Partial<Row> = {}): Row {
  return { hostId: HOST, backend: "tmux", sessionKey, hostLabel: "build-01", name, ended: false, endedAt: null, chat: null, notes: 0, answers: 0, waiting: null, last: null, conversations: [], ...part };
}

const answer = (id: string, when: string, text: string): Line => ({ kind: "answer", id, at: when, text });
const note = (id: string, when: string, text: string, from: unknown, to: unknown = session("issues", "$1")): Line => ({ kind: "note", id, at: when, text, direction: "received", from, to });

export function rows(): Row[] {
  const list: Row[] = [
    row("$9", "review", { last: answer("r1", at(25, 4, 52), "I will push the branch once you allow it."), waiting: { id: "ask-1", kind: "permission", text: "Bash: git push origin fix/42" }, notes: 0, answers: 1 }),
    row("$1", "issues", { last: answer("a1", at(25, 5, 11), "Fixed. All 12 tests pass."), older: [{ kind: "prompt", id: "p0", at: at(24, 1, 0), text: "Please reject the empty title needle-old" }] }),
    row("$2", "deploy", { notes: 1, last: note("n1", at(25, 5, 6), "I only change the add branch at line 13. I will not touch anything above it.", session("issues", "$1"), session("deploy", "$2")) }),
    row("$3", "tasklist", { hostLabel: "web-02", last: answer("a2", at(25, 4, 41), "All 12 passed in 0.84 seconds.") }),
    row("$4", "docs", { hostLabel: "web-02", last: note("n2", at(25, 4, 20), "Please write the new command in the README.", ME) }),
    row("$5", "nightly", { hostLabel: "db-01", notes: 2, answers: 1, last: note("n3", at(24, 22, 0), "Two sessions are changing the same folder.", { kind: "pdmux", key: endKey("pdmux"), name: "pdmux" }) }),
    row("$6", "migrate", { hostLabel: "db-01", ended: true, endedAt: at(23, 9, 0), last: answer("a3", at(23, 8, 0), "I checked all 14 moved tables.") }),
    row("$7", "wake", { last: { kind: "prompt", id: "w1", at: at(23, 7, 0), text: noteLine(2, "/opt/pdmux/bin/pdmux-agent").slice(0, 160) } }),
    row("$8", LONG_NAME, { hostLabel: "a-host-with-a-long-label-for-checking-the-row", notes: 120, last: note("n4", at(23, 6, 0), `${"a long note ".repeat(20)}🙂`.slice(0, 160), session(LONG_NAME, "$8")) }),
  ];
  for (let index = 0; index < 53; index += 1) {
    list.push(row(`$${100 + index}`, `batch-${String(index).padStart(2, "0")}`, { last: answer(`b${index}`, at(22, 20 - (index % 20), 59 - index % 60), `Step ${index} done.`) }));
  }
  return list;
}

const refusal = (route: Route, status: number, code: string): Promise<void> => route.fulfill({ status, contentType: "application/json", body: JSON.stringify({ success: false, error: { code, message: code } }) });
const order = (a: Row, b: Row): number => (b.last?.at ?? "").localeCompare(a.last?.at ?? "") || b.sessionKey.localeCompare(a.sessionKey);
const unseen = (one: Row): number => one.notes + one.answers;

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

  /** A new answer of a session's AI, a moment after everything before it. */
  arrive(sessionKey: string, text: string): void {
    const last = answer(text, this.time(), text);
    this.rows = this.rows.map((one) => (one.sessionKey === sessionKey && !one.ended ? { ...one, answers: one.answers + 1, last } : one));
  }

  end(sessionKey: string): void {
    const endedAt = this.time(1_000);
    this.rows = this.rows.map((one) => (one.sessionKey === sessionKey && !one.ended ? { ...one, ended: true, endedAt } : one));
  }

  start(sessionKey: string, name: string): void {
    this.rows = [...this.rows, row(sessionKey, name, { last: answer(name, this.time(1_000), `Hello from ${name}.`) })];
  }

  private answered(one: Row): Row {
    const { older, ...sent } = one;
    void older;
    return sent;
  }

  private sessions(query: URLSearchParams): { sessions: Row[]; next: string | null; asOf: string } {
    const q = query.get("q")?.toLowerCase();
    const show = query.get("show") ?? "all";
    const listed = this.rows.flatMap((one) => {
      if (show === "new" && unseen(one) === 0 && !one.waiting) return [];
      if (show === "ai" && one.last?.kind === "note") return [];
      if (show === "notes" && one.last?.kind !== "note") return [];
      if (!q) return [one];
      const found = [one.last, ...(one.older ?? [])].find((line) => line?.text.toLowerCase().includes(q));
      if (found) return [{ ...one, found }];
      return one.name.toLowerCase().includes(q) || one.hostLabel.toLowerCase().includes(q) ? [one] : [];
    });
    const cursor = query.get("cursor");
    const waiting = cursor ? [] : listed.filter((one) => one.waiting).sort(order);
    const others = listed.filter((one) => !one.waiting).sort(order).filter((one) => !cursor || `${one.last?.at}|${one.sessionKey}` < cursor);
    const page = others.slice(0, Math.max(0, PAGE - waiting.length));
    const edge = page.at(-1);
    return { sessions: [...waiting, ...page].map((one) => this.answered(one)), next: edge && others.length > page.length ? `${edge.last?.at}|${edge.sessionKey}` : null, asOf: this.time() };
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
        return ok({ sessions: this.rows.filter((one) => unseen(one) > 0 || one.waiting).map((one) => this.answered(one)), asOf });
      }
      if (path === "/chat/session") {
        mine();
        if (this.sessionDown) return refusal(route, 500, "INTERNAL_ERROR");
        const chat = url.searchParams.get("chat");
        const found = this.rows.find((one) => (chat ? one.conversations.some((c) => c.id === chat) : one.sessionKey === url.searchParams.get("sessionKey") && one.endedAt === url.searchParams.get("endedAt")));
        if (!found) return chat || !url.searchParams.get("sessionKey")?.startsWith("$") ? refusal(route, 404, "CHAT_SESSION_NOT_FOUND") : ok({ session: null, asOf: AS_OF });
        return ok({ session: this.answered(found), asOf: AS_OF });
      }
      if (path === "/chat/seen-all") {
        mine();
        this.rows = this.rows.map((one) => ({ ...one, notes: 0, answers: 0 }));
        return ok({ since: (body as { at: string }).at });
      }
      if (path === "/chat/seen") {
        const refused = seenRefusal(body, this.rows.map((one) => one.hostId));
        return refused ? refusal(route, refused.status, refused.code) : ok({ seenAt: seenTimes(body).sort()[0] });
      }
      if (path === "/conversations" && method === "GET") {
        mine();
        return ok({ conversations: [], retentionDays: this.retentionDays, canManage: this.canManage });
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
        const given = body as { hostId: string; backend: string; sessionKey: string; provider: string };
        return ok({ conversation: { ...given, id: `c${this.asked.length}`, name: given.sessionKey, hostLabel: "build-01", connected: true, createdAt: AS_OF, updatedAt: AS_OF, state: "idle" } });
      }
      if (path === "/notes/history") {
        mine();
        return ok({ notes: [], next: null, retentionDays: 30, fromSessions: [], toSessions: [] });
      }
      return route.fallback();
    });
  }
}
