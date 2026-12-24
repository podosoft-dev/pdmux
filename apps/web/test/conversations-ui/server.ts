import type { Page } from "@playwright/test";
import type { Message, Summary } from "../../src/lib/conversations/model";

const now = "2026-12-24T12:00:00Z";
const target = { hostId: "box", backend: "tmux", sessionKey: "$3" } as const;
const example: Summary = {
  ...target, hostLabel: "build-01", provider: "claude", name: "checkout-api", id: "abc",
  connected: true, updatedAt: now, createdAt: now, state: "idle",
};

export async function serve(page: Page, changes: Partial<Summary> = {}) {
  const row = { ...example, ...changes };
  const items: Summary[] = [
    row, { ...example, sessionKey: "$4", id: "two", name: "test-checkout", provider: "codex", state: "busy" },
    { ...example, sessionKey: "$5", id: "three", name: "docs", provider: "opencode", connected: false },
  ];
  const messages: Message[] = [
    { id: "a", role: "user", text: "What changed in the checkout service?", createdAt: now },
    { id: "b", role: "assistant", text: "**Two changes** to the checkout flow.\n\n- Shipping now uses the stored address.\n- Card details are cleared after checkout.\n\n```sh\nbun test checkout\n```", createdAt: now },
  ];
  const session = (tmuxId: string, name: string) => ({ name, tmuxId, backend: "tmux", activity: { state: "idle", profile: "claude" } });
  const sessions = [session("$3", "checkout-api"), session("$6", "review")];
  const posts: Record<string, unknown>[] = [];
  const server = { items, row, messages, posts, days: 30, status: "done", delay: false };
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace(/^\/api/, "");
    const body = request.postDataJSON();
    if (body) posts.push(body);
    if (path === "/hosts") return route.fulfill({ json: [{
      id: "box", label: "build-01", enabled: true, online: true, connected: true, sessions,
      aiPrograms: { programs: [{ id: "claude", version: "2.0" }] },
    }] });
    if (path === "/conversations/retention") {
      server.days = body.days;
      return route.fulfill({ json: { retentionDays: server.days } });
    }
    const dispatch = { id: "receipt", status: server.status, code: null, sentAt: now };
    if (path === "/conversations/start") {
      sessions.push(session("$7", body.name || "new"));
      return route.fulfill({ json: { target: { ...target, sessionKey: "$7" }, dispatch } });
    }
    if (path === "/conversations") {
      if (body) {
        const conversation = { ...example, ...body, name: sessions.find((item) => item.tmuxId === body.sessionKey)?.name, id: "new" };
        items.unshift(conversation);
        return route.fulfill({ json: { conversation } });
      }
      return route.fulfill({ json: { conversations: items, retentionDays: server.days, canManage: true } });
    }
    if (path.endsWith("/disconnect")) {
      row.connected = false;
      return route.fulfill({ json: { ok: true } });
    }
    if (path.endsWith("/answer") || path.endsWith("/send") || path.startsWith("/terminal/dispatches/")) {
      return route.fulfill({ json: { dispatch } });
    }
    const conversation = items.find((item) => path === "/conversations/" + item.id);
    if (conversation) return route.fulfill({ json: { conversation, messages: conversation.id === "abc" ? messages : [], next: null } });
    return route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND" } } });
  });
  return server;
}
