import type { Summary } from "./model";

type Signal = Pick<Summary, "state" | "lastMessageId" | "lastRole" | "connected"> & { askId?: string; askKind?: string };

export function notice(previous: Signal | undefined, current: Signal): "approval" | "question" | "reply" | "ended" | null {
  if (!previous) return null;
  if (!current.connected) return previous.connected ? "ended" : null;
  if (current.state === "waiting" && (previous.state !== "waiting" || previous.askId !== current.askId)) {
    return current.askKind === "permission" || current.askKind === "plan" ? "approval" : "question";
  }
  return current.lastRole === "assistant" && current.lastMessageId !== previous.lastMessageId ? "reply" : null;
}
