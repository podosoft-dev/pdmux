import { DISPATCH_TEXT_MAX } from "@pdmux/core";
import type { MuxAsk } from "@pdmux/protocol";
import type { HostView } from "#lib/dashboard/types.js";
import type { NudgeDispatch } from "#lib/notes/note-nudge.js";

export const providers = { claude: "Claude Code", codex: "Codex", opencode: "OpenCode" } as const;
export type Provider = keyof typeof providers;
export type Target = { hostId: string; backend: "native" | "tmux"; sessionKey: string };
export type Connection = Target & { provider: Provider };
export type Candidate = Connection & { name: string };
export type Summary = Candidate & {
  id: string;
  hostLabel: string;
  connected: boolean;
  updatedAt: string;
  createdAt: string;
  state: string;
  ask?: MuxAsk;
  lastRole?: "user" | "assistant";
  lastMessageId?: string;
  /** Its CLI takes a prompt by a way of its own, so one can be left while it works. Absent from an older server or agent. */
  takesPrompts?: boolean;
  /** How many prompts its `outgoing` holds. */
  undelivered?: number;
  /** The same for two chats of one conversation of the CLI. Absent from an older server, and while nothing has named it. */
  conversation?: string;
};
export type OutgoingState = "waiting" | "delivered" | "failed" | "uncertain";
/**
 * A prompt the server holds for an AI, until the chat's record has it: the server takes it off the list in the same
 * answer, so it is never matched by its words. `failed` was not delivered; of `uncertain` nobody knows.
 * `requestId` is the one the send was made with, told to its sender alone.
 */
export type Outgoing = { id: string; text: string; createdAt: string; state: OutgoingState; code: string | null; until: string | null; mine: boolean; requestId?: string };
export type Message = { id: string; role: "user" | "assistant"; text: string; createdAt: string };
export type Dispatch = NudgeDispatch;
export type Answer = { askId: string; choice?: number; text?: string; decision?: "approve" | "deny" };

export function sameTarget(left: Target, right: Target): boolean {
  return left.hostId === right.hostId && left.backend === right.backend && left.sessionKey === right.sessionKey;
}

export function isProvider(id: string): id is Provider {
  return Object.hasOwn(providers, id);
}

export function candidates(host: HostView): Candidate[] {
  return host.sessions.flatMap((session) => {
    const provider = session.activity?.profile;
    const backend = session.backend ?? "tmux";
    const sessionKey = backend === "native" ? session.sessionId : session.tmuxId;
    if (!sessionKey || !provider || !isProvider(provider)) return [];
    return [{ hostId: host.id, backend, sessionKey, provider, name: session.name }];
  });
}

/** A preceding page and a later page in server order, possibly overlapping at the live end. */
export function mergeMessages(first: Message[], last: Message[]): Message[] {
  return [...new Map([...first, ...last].map((item) => [item.id, item])).values()];
}

/** Even a refusal can follow a paste. Only a refusal before dispatch rules out terminal input. */
export function delivery(item: Dispatch): "pending" | "done" | "uncertain" | "refused" {
  if (item.status === "queued" || item.status === "sent") return "pending";
  if (item.status === "done") return "done";
  if (item.status === "expired" || (item.status === "refused" && item.sentAt === null)) return "refused";
  return "uncertain";
}

/** Keep the terminal's short-command prefixes and control sequences out of a prompt. */
export function validPrompt(text: string): boolean {
  return !!text.trim() && !/^[\/!]/.test(text.trimStart())
    && !Array.from(text).some((char) => (char < " " && char !== "\n") || char === "\x7f")
    && new TextEncoder().encode(text).length <= DISPATCH_TEXT_MAX;
}
