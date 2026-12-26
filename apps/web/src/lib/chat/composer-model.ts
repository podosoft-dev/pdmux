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
