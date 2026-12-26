/** Which sentence says why a prompt did not go. Pure: the words are the catalogue's (`chat-outgoing.svelte`). */
import { disabled } from "#lib/conversations/dispatch.js";
import type { Messages } from "#lib/i18n/messages.js";

export type FailureReason =
  | "expired"
  | "moved"
  | "sessionEnded"
  | "accessLost"
  | "changed"
  | "leased"
  | "automationOff"
  | "multiline"
  | "hostInputOff"
  | "oldAgent"
  | "oldEngine"
  | "engineDown";

const REASONS = new Map<string, FailureReason>([
  ["QUEUE_EXPIRED", "expired"],
  ["CONVERSATION_MOVED", "moved"],
  ["SESSION_GONE", "sessionEnded"],
  ["CONVERSATION_INACTIVE", "sessionEnded"],
  ["CONVERSATION_ACCESS_LOST", "accessLost"],
  ["CONVERSATION_CHANGED", "changed"],
  ["SESSION_LEASED", "leased"],
  ["SEND_MULTILINE_UNMARKED", "multiline"],
  ["DISPATCH_DISABLED", "hostInputOff"],
  ["HOST_DISPATCH_UNSUPPORTED", "oldAgent"],
  ["DISPATCH_UNSUPPORTED", "oldAgent"],
  ["SESSION_ENGINE_UPDATE_REQUIRED", "oldEngine"],
  ["SESSION_ENGINE_NOT_RUNNING", "engineDown"],
  ...[...disabled].map((code): [string, FailureReason] => [code, "automationOff"]),
]);

/** Null for a code this page has no words for: a code is never shown. */
export function failureReason(code: string): FailureReason | null {
  return REASONS.get(code) ?? null;
}

/** The sentence of a code, for a row of the thread and for the box whose send was refused alike; "" without one. */
export function failureSentence(code: string, { chat: { outgoing: copy }, conversations }: Messages): string {
  const why = failureReason(code);
  if (!why) return "";
  // Named here, one by one: the check of what a page draws in the open reads them where they are returned.
  const sentences: Record<FailureReason, string> = {
    expired: copy.expired, moved: copy.moved, sessionEnded: copy.sessionEnded, accessLost: copy.accessLost, changed: copy.changed,
    leased: conversations.leased, automationOff: copy.automationOff, multiline: copy.multiline,
    hostInputOff: copy.hostInputOff, oldAgent: copy.oldAgent, oldEngine: copy.oldEngine, engineDown: copy.engineDown,
  };
  return sentences[why];
}
