import type { TerminalSlot } from "@pdmux/core";
import type { MuxSession } from "@pdmux/protocol";
import { chatRef } from "./model";
import type { ChatTarget } from "./types";

type Shown = Pick<TerminalSlot, "hostId" | "backend" | "sessionId" | "tmuxId" | "session" | "label">;

type Reported = Pick<MuxSession, "name" | "backend" | "tmuxId"> & { previousNames?: readonly string[] };

/** The name a host reports for the slot's tmux id when it is not the one the slot was saved with. */
function otherName(slot: Shown, sessions: readonly Reported[] | undefined): string | null {
  if (slot.backend === "native" || !slot.tmuxId || !slot.session) return null;
  const live = sessions?.find((session) => session.backend !== "native" && session.tmuxId === slot.tmuxId);
  return live && live.name !== slot.session && !live.previousNames?.includes(slot.session) ? live.name : null;
}

/**
 * The session a pane shows as the chat names it, or null when it has no stable id (a bare shell) or there is no pane.
 *
 * ⚠ IT SAYS WHO WOULD GET THE TEXT. tmux gives a number again, so a saved pane can name an id that is another
 * session's now (`resolveSessionSlot`): what is written goes to the id, and the name must be that session's.
 */
export function paneTarget(slot: Shown | null | undefined, host: string | null, shell: string, sessions?: readonly Reported[]): ChatTarget | null {
  const ref = slot ? chatRef(slot) : null;
  return slot && ref ? { ...ref, name: otherName(slot, sessions) ?? (slot.label || slot.session || shell), host } : null;
}

/** The pane the chat follows where every pane is on screen: the one in focus, else the only one. */
export function followedSlot<T extends { id: string }>(slots: readonly (T | null)[], focusId: string | null): T | null {
  const filled = slots.filter((slot): slot is T => slot !== null);
  return filled.find((slot) => slot.id === focusId) ?? (filled.length === 1 ? (filled[0] ?? null) : null);
}
