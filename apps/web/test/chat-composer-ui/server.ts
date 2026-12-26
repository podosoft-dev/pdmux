import type { Page, Route } from "@playwright/test";

/**
 * The routes the box calls, answered as `apps/api` answers them: a prompt only into an idle chat with no question
 * (`sendRequest`), an answer only to the question that stands (`answerRequest`), one request id once (`reserve`), a note
 * only for a running session that takes notes (`session-notes.service.ts`), and the error body of the API.
 */
export const HOST = "11111111-1111-4111-8111-111111111111";
export const CHAT = "22222222-2222-4222-8222-222222222222";
const AT = "2026-12-25T05:00:00.000Z";

export interface Ask {
  kind: "question" | "permission" | "plan";
  id: string;
  text: string;
  tool?: string;
  truncated?: boolean;
  questions: { text: string; multi: boolean; options: { label: string; description?: string }[] }[];
}

export interface Fleet {
  /** Whether a chat was ever connected, and whether it still is. */
  chat: boolean;
  connected: boolean;
  provider: "claude" | "codex";
  state: string;
  ask: Ask | null;
  hostUp: boolean;
  /** Whether an AI runs in the session, by the host's report. */
  ai: boolean;
  automation: boolean;
  muted: boolean;
  ended: boolean;
  /** What the dispatch of a send ends as; `lost` is an answer that never arrives. */
  outcome: "done" | "uncertain" | "lost";
  /** A send waits until this is called. */
  gate: Promise<void> | null;
  messages: { id: string; role: "user" | "assistant"; text: string; createdAt: string }[];
  /** Every write the page made. */
  posts: { path: string; body: Record<string, unknown> }[];
}

const long = `${"A long answer that goes on. ".repeat(40)}🚀`;

export function fleet(over: Partial<Fleet> = {}): Fleet {
  return {
    chat: true, connected: true, provider: "claude", state: "idle", ask: null, hostUp: true, ai: true, automation: true, muted: false, ended: false,
    outcome: "done", gate: null,
    messages: Array.from({ length: 12 }, (_, at) => ({
      id: `m${at}`, role: at % 2 ? "assistant" : "user", text: at === 11 ? long : `Message ${at}`, createdAt: `2026-12-25T04:${String(at).padStart(2, "0")}:00.000Z`,
    })),
    posts: [],
    ...over,
  };
}

const summary = (server: Fleet) => ({
  id: CHAT, hostId: HOST, backend: "tmux", sessionKey: "$3", provider: server.provider, name: "issues", hostLabel: "build-01",
  connected: server.connected, state: server.connected ? server.state : "ended", updatedAt: AT, createdAt: AT,
  ...(server.connected && server.ask ? { ask: server.ask } : {}),
});

const hosts = (server: Fleet) => [{
  id: HOST, label: "build-01", enabled: true, online: server.hostUp, connected: server.hostUp, aiPrograms: { programs: [{ id: "claude", models: [] }] },
  sessions: ["$3", "$4"].filter((key) => !(server.ended && key === "$3")).map((key) => ({
    name: key === "$3" ? "issues" : "deploy", backend: "tmux", tmuxId: key,
    ...(server.ai ? { activity: { state: "idle", profile: server.provider } } : {}),
    automation: { enabled: server.automation, lease: null, pending: null },
  })),
}];

const refuse = (route: Route, status: number, code: string): Promise<void> => route.fulfill({ status, json: { success: false, error: { code, message: code } } });

export async function serve(page: Page, server: Fleet): Promise<void> {
  const requests = new Set<string>();
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace(/^\/api/, "");
    const post = route.request().method() === "POST";
    const body = (post ? route.request().postDataJSON() : {}) as Record<string, unknown>;
    if (post) server.posts.push({ path, body });
    const dispatch = () => ({ id: "d1", status: server.outcome === "uncertain" ? "failed" : "done", code: null, sentAt: AT });

    if (path === "/hosts") return route.fulfill({ json: hosts(server) });
    if (path === "/notes" && !post) {
      return route.fulfill({ json: { sessions: server.muted ? [{ hostId: HOST, backend: "tmux", sessionKey: "$3", unread: 0, muted: true }] : [] } });
    }
    if (path === "/notes" && post) {
      if (server.ended) return refuse(route, 404, "NOTE_SESSION_NOT_FOUND");
      if (server.muted) return refuse(route, 409, "NOTE_TARGET_OFF");
      return route.fulfill({ json: { note: { id: "n1", text: body.text } } });
    }
    if (path === "/notes/session") {
      const ended = server.ended && url.searchParams.get("tmuxId") === "$3" ? AT : null;
      return route.fulfill({ json: { notes: [], next: null, retentionDays: 30, endedAt: ended, asOf: AT } });
    }
    if (path === "/chat/session") {
      const mine = server.chat && url.searchParams.get("sessionKey") === "$3";
      return route.fulfill({ json: { session: mine ? { conversations: [summary(server)] } : null, asOf: AT } });
    }
    if (path === "/conversations" && !post) return route.fulfill({ json: { conversations: [], retentionDays: 14, canManage: true } });
    if (path === "/conversations" && post) {
      if (server.connected && server.chat) return refuse(route, 409, "CONVERSATION_CONNECTED");
      server.chat = server.connected = true;
      return route.fulfill({ json: { conversation: summary(server) } });
    }
    if (path === `/conversations/${CHAT}`) return route.fulfill({ json: { conversation: summary(server), messages: server.messages, next: null } });
    if (path === `/conversations/${CHAT}/send` || path === `/conversations/${CHAT}/answer`) {
      await server.gate;
      if (requests.has(String(body.requestId))) return refuse(route, 409, "CONVERSATION_DUPLICATE");
      requests.add(String(body.requestId));
      if (!server.connected) return refuse(route, 409, "CONVERSATION_INACTIVE");
      if (path.endsWith("/send") && (server.state !== "idle" || server.ask)) return refuse(route, 409, "CONVERSATION_BUSY");
      if (path.endsWith("/answer")) {
        if (server.state !== "waiting" || server.ask?.id !== body.askId) return refuse(route, 409, "ASK_CHANGED");
        if ([body.choice, body.text, body.decision].filter((value) => value != null).length !== 1) return refuse(route, 409, "CONVERSATION_UNSUPPORTED");
      }
      if (server.outcome === "lost") return route.abort("connectionreset");
      return route.fulfill({ json: { dispatch: dispatch() } });
    }
    if (path.startsWith("/terminal/dispatches/")) return route.fulfill({ json: { dispatch: dispatch() } });
    return route.fulfill({ status: 404, json: {} });
  });
}
