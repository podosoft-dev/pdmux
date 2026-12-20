import type { MuxSession } from "@pdmux/protocol";

import type { SwitchSource } from "./session-switches";

/**
 * When tmux made the session, in epoch seconds by its host's clock; null when nothing says.
 *
 * ⚠ NULL FOR EVERY SESSION UNTIL THE CONTRACT HAS `MuxSession.createdAt` (tmux's `#{session_created}`). Then this is
 * `session.createdAt ?? null`, and a pick keeps the time with the session it took. An older agent, a native session and
 * a time that could not be read stay null.
 */
export function tmuxCreatedAt(_session: MuxSession): number | null {
  return null;
}

/** The session a run held, as its `session.pick` stored it. */
export interface HeldBefore {
  backend: "native" | "tmux";
  createdAt: number | null;
}

/**
 * Whether the session that has the key now is the one a run held before it ended, so a retry or a continued run may
 * take it back.
 *
 * ⚠ A tmux ID NAMES A SESSION ONLY WHILE ITS SERVER RUNS: the next server numbers from `$0` again, and automated input
 * is on by default, so without this a run types into whoever has `$1` now. Its creation time settles it where both
 * sides know it. Otherwise only an on that was chosen for the session itself counts, by a person or by a key that named it:
 * it ends with the session (`forgetEndedTmux`), and a new session with the number has one only if somebody switched that one
 * on. ⚠ ASKED OF A SESSION THAT TAKES INPUT: an off is chosen for the session too, and may outlive it (`off-life.ts`). The
 * lease the run takes first is refused there. A native key is never used again.
 */
export function sameSession(held: HeldBefore, now: { createdAt: number | null; enabledFrom: SwitchSource | undefined }): boolean {
  if (held.backend === "native") return true;
  if (held.createdAt !== null && now.createdAt !== null) return held.createdAt === now.createdAt;
  return now.enabledFrom === "session";
}
