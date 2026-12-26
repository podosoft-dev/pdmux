import { goto } from "$app/navigation";
import { page } from "$app/state";
import { CONVERSATIONS_PATH } from "#lib/dashboard/shell-paths.js";
import { sessionQuery } from "./chat-list-model";
import type { ChatPanel } from "./chat-panel.svelte";
import { targetOf } from "./model";
import type { Preview } from "./notice-model";
import type { ChatTarget } from "./types";

type Opens = Pick<ChatPanel, "show" | "noteFirst">;

/** Opens the chat of a session from a notice: in the panel, or on the page of every chat, which has no panel. */
export function openChat(chat: Opens, target: ChatTarget, aboutNote: boolean): void {
  if (aboutNote) chat.noteFirst(target);
  if (page.url.pathname === CONVERSATIONS_PATH) void goto(`${CONVERSATIONS_PATH}?${sessionQuery(target)}`, { reset: false });
  else chat.show(target);
}

/**
 * Opens the chat that a card or a notice is about. ⚠ WHAT CAME OPENS A CHAT ONLY THROUGH HERE: after a note the box is
 * for a note, or the reply to it would be typed into the terminal (`ChatPanel.show` leaves the box as it is).
 */
export function openArrival(chat: Opens, { row, line, ask }: Pick<Preview, "row" | "line" | "ask">): void {
  openChat(chat, targetOf(row), !ask && line?.kind === "note");
}
