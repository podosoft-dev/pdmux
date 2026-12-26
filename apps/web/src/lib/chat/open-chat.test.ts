import { readdirSync, readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SessionRowActions } from "#lib/dashboard/components/session-row-actions.svelte.js";
import { ChatInbox } from "./chat-inbox.svelte";
import { chatButtonName } from "./notice-words";
import { openChat } from "./open-chat";
import type { ChatTarget, UnseenRow } from "./types";

const at = vi.hoisted(() => ({ page: { url: new URL("http://localhost/terminals") }, goto: vi.fn(async () => undefined) }));
vi.mock("$app/state", () => ({ page: at.page }));
vi.mock("$app/navigation", () => ({ goto: at.goto }));

const target: ChatTarget = { hostId: "h1", backend: "tmux", sessionKey: "$2", name: "deploy", host: "build-01", endedAt: "2026-12-25T10:00:00.000Z" };
const row = (key: string, more: Partial<UnseenRow> = {}): UnseenRow => ({
  hostId: "h1", backend: "tmux", sessionKey: key, hostLabel: "build-01", name: "n", ended: false, endedAt: null, chat: null,
  notes: 1, answers: 0, waiting: null, last: { kind: "note", id: key, at: "2026-12-25T10:00:00.000Z", text: "a" }, ...more,
});
const inboxOf = async (sessions: UnseenRow[], more?: boolean): Promise<ChatInbox> => {
  const inbox = new ChatInbox({ unseen: async () => ({ sessions, asOf: "2026-12-25T10:00:01.000Z", ...(more === undefined ? {} : { more }) }), seen: async () => undefined, seenAll: async () => undefined });
  await inbox.refresh();
  return inbox;
};

describe("a notice's Open", () => {
  beforeEach(() => at.goto.mockClear());

  it("[TC-PDCOORD-276] opens the panel, and on the page of every chat the session there", () => {
    const [show, noteFirst] = [vi.fn(), vi.fn()];
    openChat({ show, noteFirst }, target, false);
    expect([show.mock.calls, noteFirst.mock.calls, at.goto.mock.calls.length]).toEqual([[[target]], [], 0]);
    at.page.url = new URL("http://localhost/terminals/conversations?view=history");
    openChat({ show, noteFirst }, target, true);
    expect([show.mock.calls.length, noteFirst.mock.calls]).toEqual([1, [[target]]]);
    const [address] = at.goto.mock.calls[0] as unknown as [string];
    expect(Object.fromEntries(new URL(address, "http://localhost").searchParams)).toEqual({ session: "h1/tmux/$2", ended: target.endedAt });
  });

  it("[TC-PDCOORD-319] only a person's own choice of a session opens its chat by itself: all that came goes by what came", () => {
    // A reply to a note, written into a box that is for the AI, is typed into the terminal. ⚠ BEFORE ADDING A FILE HERE:
    // what opens a chat because something came calls `openArrival` or `openChat`, which say what the box is for.
    const root = new URL("../../", import.meta.url);
    const opens = readdirSync(root, { recursive: true, encoding: "utf8" })
      .map((file) => file.replaceAll("\\", "/"))
      .filter((file) => /\.(svelte|ts)$/.test(file) && !file.endsWith(".test.ts"))
      .filter((file) => /\bchat\.show\(/.test(readFileSync(new URL(file, root), "utf8")));
    expect(opens.sort()).toEqual([
      "lib/chat/open-chat.ts",
      "lib/dashboard/components/session-row-actions.svelte.ts",
      "lib/dashboard/components/terminal-pane-actions.svelte",
    ]);
  });
});

describe("the numbers a person reads", () => {
  it("[TC-PDCOORD-270] sessions with something new are past 99 when the server left some out", async () => {
    expect((await inboxOf([row("$1"), row("$2")])).sessions).toBe(2);
    expect((await inboxOf([row("$1"), row("$2")], true)).sessions).toBe(100);
  });

  it("[TC-PDCOORD-278] a session whose AI only waits is not said to have a new message", async () => {
    const inbox = await inboxOf([row("$1", { notes: 0, last: null, waiting: { id: "q1", kind: "question", text: "Which?" } })]);
    const actions = new SessionRowActions({ inbox } as never, () => ({}) as never, () => false);
    const session = { slot: { hostId: "h1", backend: "tmux", tmuxId: "$1" } } as never;
    const copy = { chat: "Chat", oneNew: "1 new message", manyNew: "{n} new messages", aiWaits: "the AI waits" } as never;
    expect(chatButtonName(actions.chatMark(session), actions.unseen(session), copy)).toBe("Chat, the AI waits");
  });
});
