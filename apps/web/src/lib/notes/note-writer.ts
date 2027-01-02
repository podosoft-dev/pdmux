/**
 * Whose files a note's paths are: the session that wrote it, and for a person's note the session it was left for.
 *
 * ⚠ NEVER THE SESSION WHOSE CHAT IS OPEN. The same words name another file on another host. Null where that session
 * cannot be asked: a run's or pdmux's own note, a hidden or removed host, and a session that ended (a tmux id is used
 * again, and the next session has another folder).
 */
import type { TerminalSlot } from "@pdmux/core";
import type { Note } from "./types";

export function noteWriter(note: Pick<Note, "from" | "to">): TerminalSlot | null {
  const end = note.from.kind === "session" ? note.from : note.from.kind === "person" ? note.to : null;
  if (end?.kind !== "session" || end.hidden || end.ended || !end.hostId || !end.backend || !end.sessionKey) return null;
  const id = end.backend === "native" ? { sessionId: end.sessionKey } : { tmuxId: end.sessionKey };
  return { id: `note:${end.key}`, hostId: end.hostId, kind: "attach", session: end.name, backend: end.backend, ...id };
}
