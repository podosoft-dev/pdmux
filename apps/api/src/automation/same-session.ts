import type { MuxSession } from "@pdmux/protocol";
import type { ColumnOptions } from "typeorm";

import type { SwitchSource } from "./session-switches";

/**
 * The agent's refusal of input that was meant for another session than the one that has the number now: nothing was typed.
 * Also what a retry or a continue is refused with when nothing shows that the session is the one the run held.
 */
export const MAY_BE_ANOTHER = "SESSION_MAY_BE_ANOTHER";

/**
 * The agent's answer when the session is not there (any more). ⚠ TEXT MAY HAVE GONE IN: it is also the answer when the session
 * ended, or another one got its number, between two keys of one request.
 */
export const SESSION_NOT_FOUND = "SESSION_NOT_FOUND";

/**
 * When the session was created, in epoch seconds by its host's clock; null when nothing says: an older agent or session
 * engine, a time that could not be read. ⚠ A NATIVE SESSION HAS ONE TOO: after a restart of its machine it comes back under
 * the same id with a new shell, and with another time.
 */
export function creationTime(session: MuxSession): number | null {
  return session.createdAt ?? null;
}

/** The column of a creation time. PostgreSQL gives a `bigint` back as text. */
export const EPOCH_SECONDS: ColumnOptions = {
  type: "bigint",
  nullable: true,
  transformer: { to: (value: unknown) => value, from: (value: string | number | null | undefined) => (value == null ? null : Number(value)) },
};

/**
 * Whether two creation times under one key are two sessions'. ⚠ ONE THAT IS NOT KNOWN PROVES NOTHING, and both are by the
 * same host's clock: never compare one with a time of the server's or of another host. Two sessions made in the same second
 * look like one.
 */
export function anotherSession(one: number | null | undefined, other: number | null | undefined): boolean {
  return typeof one === "number" && typeof other === "number" && one !== other;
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
 * lease the run takes first is refused there. A native key is given to no other session, so only another time says that its
 * shell is a new one.
 */
export function sameSession(held: HeldBefore, now: { createdAt: number | null; enabledFrom: SwitchSource | undefined }): boolean {
  if (held.createdAt !== null && now.createdAt !== null) return held.createdAt === now.createdAt;
  return held.backend === "native" || now.enabledFrom === "session";
}
