import { candidates, type Summary } from "#lib/conversations/model.js";
import { reportedSession } from "#lib/dashboard/session-automation.js";
import type { HostView } from "#lib/dashboard/types.js";
import { noteRefOf } from "./model";
import type { ChatRef } from "./types";

/** Why nothing can be typed to the AI now. */
export type AiHold =
  | "reading"
  | "hostOffline"
  | "noChat"
  | "noAi"
  | "automationOff"
  | "leased"
  | "working"
  | "asking"
  | "typing"
  | "checking";

/** Whether an AI chat can be connected to this session: an AI runs in it by its host's last report. */
export function canConnect(host: HostView | undefined, ref: ChatRef): boolean {
  return !!host?.connected && candidates(host).some((one) => one.backend === ref.backend && one.sessionKey === ref.sessionKey);
}

/** The server judges every send again; this only says what is plainly so. `chat` is the connected one. */
export function aiHold(input: { reading: boolean; host: HostView | undefined; ref: ChatRef; chat: Summary | undefined }): AiHold | null {
  const { reading, host, ref, chat } = input;
  if (reading) return "reading";
  if (host && !host.connected) return "hostOffline";
  if (!chat) return canConnect(host, ref) ? "noChat" : "noAi";
  const automation = reportedSession(host, noteRefOf(ref))?.automation;
  if (automation?.enabled === false) return "automationOff";
  if (automation?.lease) return "leased";
  // The server holds the prompt until it can go in, whatever the AI is doing now.
  if (chat.takesPrompts) return null;
  switch (chat.state) {
    case "idle":
      return null;
    case "busy":
      return "working";
    case "waiting":
      return "asking";
    case "draft":
      return "typing";
    default:
      return "checking";
  }
}

/** Whether a prompt is typed into the terminal: the CLI has no way of its own at the moment, by its host's last report. */
export function isTyped(host: HostView | undefined, ref: ChatRef): boolean {
  return reportedSession(host, noteRefOf(ref))?.activity?.takesPrompts !== true;
}

/**
 * What the AI of a connected chat is at, by its host's last report. ⚠ NOT THE CHAT'S OWN WORD: a chat is read again when it
 * has something new, and a line begun in the terminal is nothing new in it.
 */
export function stateNow(host: HostView | undefined, ref: ChatRef, chat: Summary | undefined): string | undefined {
  const activity = reportedSession(host, noteRefOf(ref))?.activity;
  if (!chat || !activity) return chat?.state;
  return activity.ask ? "waiting" : activity.state;
}

/** What has to end before a prompt the server holds goes in; null where nothing in the session is in its way. */
export type Wait = "working" | "asking" | "draft" | null;

export function waitsFor(state: string | undefined, typed: boolean): Wait {
  if (state === "busy") return "working";
  if (state === "waiting") return "asking";
  // The CLI's own way leaves the box of the terminal alone. Typing would go into the person's line.
  return state === "draft" && typed ? "draft" : null;
}
