/**
 * Whose files a note's paths are: the session that wrote it, and for a person's note the session it was left for.
 *
 * ⚠ NEVER THE SESSION WHOSE CHAT IS OPEN. The same words name another file on another host. Null where that session
 * cannot be asked: a run's or pdmux's own note, a hidden or removed host, and a session that ended (a tmux id is used
 * again, and the next session has another folder).
 *
 * ⚠ THE HOST'S REPORT KNOWS OF THAT BEFORE THE NOTE DOES: `reported`, what the host runs by now. A session made after the
 * note was left did not write it. The time it was made is in the slot's `id`, so its answers are no other's.
 */
import type { TerminalSlot } from "@pdmux/core";
import type { MuxSession } from "@pdmux/protocol";
import type { Note } from "./types";

type Reported = Pick<MuxSession, "tmuxId" | "createdAt">;

export function noteWriter(note: Pick<Note, "from" | "to" | "createdAt">, reported: (hostId: string) => readonly Reported[] | undefined = () => undefined): TerminalSlot | null {
  const end = note.from.kind === "session" ? note.from : note.from.kind === "person" ? note.to : null;
  if (end?.kind !== "session" || end.hidden || end.ended || !end.hostId || !end.backend || !end.sessionKey) return null;
  // In seconds, by the host's clock. An older agent does not say, and a native id is never given again.
  const made = end.backend === "tmux" ? reported(end.hostId)?.find((one) => one.tmuxId === end.sessionKey)?.createdAt : undefined;
  if (made !== undefined && made * 1000 > Date.parse(note.createdAt)) return null;
  const id = end.backend === "native" ? { sessionId: end.sessionKey } : { tmuxId: end.sessionKey };
  return { id: `note:${end.key}:${made ?? ""}`, hostId: end.hostId, kind: "attach", session: end.name, backend: end.backend, ...id };
}
