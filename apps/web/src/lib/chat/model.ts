import type { ChatPin, TerminalSlot } from "@pdmux/core";
import type { HostView } from "#lib/dashboard/types.js";
import { SESSIONS_MAX } from "#lib/notes/notes-model.js";
import type { NoteEnd, NoteSessionRef } from "#lib/notes/types.js";
import type { ChatRef, ChatTarget, NamedSession, UnseenRow } from "./types";

type Named = Pick<TerminalSlot, "hostId" | "backend" | "sessionId" | "tmuxId">;

/** The session a pane or a list row shows, or null when it has no stable id (`noteRef` has the same rule). */
export function chatRef(slot: Named): ChatRef | null {
  if (slot.backend === "native") return slot.sessionId ? { hostId: slot.hostId, backend: "native", sessionKey: slot.sessionId } : null;
  return slot.tmuxId ? { hostId: slot.hostId, backend: "tmux", sessionKey: slot.tmuxId } : null;
}

/**
 * This session by its host's last report. Null: the host does not run it. Undefined: that is not known, as the host is
 * away or not read yet, its report may be cut, or no native session is in it (their engine may not have answered).
 */
export function sessionAt(host: Pick<HostView, "online" | "sessions"> | undefined, ref: ChatRef): HostView["sessions"][number] | null | undefined {
  if (!host?.sessions) return undefined;
  const found = host.sessions.find((one) => (one.backend ?? "tmux") === ref.backend && (ref.backend === "native" ? one.sessionId : one.tmuxId) === ref.sessionKey);
  if (found) return found;
  if (!host.online || host.sessions.length >= SESSIONS_MAX) return undefined;
  return ref.backend === "tmux" || host.sessions.some((one) => one.backend === "native") ? null : undefined;
}

/** The same session as the notes routes name it. */
export function noteRefOf(ref: ChatRef): NoteSessionRef {
  return { hostId: ref.hostId, backend: ref.backend, ...(ref.backend === "native" ? { sessionId: ref.sessionKey } : { tmuxId: ref.sessionKey }) };
}

/**
 * How the chat routes are told which session is meant. An ended one must say so, or the running session
 * with its id is taken for it.
 */
export function sessionName({ hostId, backend, sessionKey, endedAt, chat }: NamedSession): { chat: string } | (ChatRef & { endedAt?: string }) {
  if (chat && !endedAt) return { chat };
  return { hostId, backend, sessionKey, ...(endedAt ? { endedAt } : {}) };
}

/** What a session is filed under. An ended one is never filed under the running session that has its id now. */
export function chatKey(ref: ChatRef & { ended?: boolean; endedAt?: string | null; chat?: string | null }): string {
  const key = `${ref.hostId}/${ref.backend}/${ref.sessionKey}`;
  return ref.ended || ref.endedAt || ref.chat ? `${key}@${ref.endedAt ?? ref.chat ?? "ended"}` : key;
}

export const unseenOf = (row: Pick<UnseenRow, "notes" | "answers"> | undefined): number => (row ? row.notes + row.answers : 0);

export const pinOf = ({ hostId, backend, sessionKey, name }: ChatTarget): ChatPin => ({ hostId, backend, sessionKey, name });

/** An ended session is not pinned: a tmux id is used again, and a pin holds nothing else. */
export const runs = (target: Pick<ChatTarget, "endedAt" | "chat" | "life">): boolean => !target.endedAt && !target.chat && target.life === undefined;

export function targetOf(row: UnseenRow): ChatTarget {
  return {
    hostId: row.hostId,
    backend: row.backend,
    sessionKey: row.sessionKey,
    name: row.name,
    host: row.hostLabel,
    ...(row.endedAt ? { endedAt: row.endedAt } : {}),
    ...(row.chat ? { chat: row.chat } : {}),
  };
}

/** Whether the note's sender is the person signed in: the server says so, by their id and never their name. */
export const isMyEnd = (from: NoteEnd): boolean => from.kind === "person" && from.mine === true;

/** A count as drawn: exact up to 99. */
export const figure = (count: number): string => (count > 99 ? "99+" : String(count));
