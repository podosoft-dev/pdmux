import { SHELL_STACKED_QUERY } from "@pdmux/core";
import { toast } from "svelte-sonner";
import { revealSession } from "#lib/dashboard/reveal-session.js";
import { managedSessions } from "#lib/dashboard/session-manager.js";
import type { ShellState } from "#lib/dashboard/shell-state.svelte.ts";
import { noteRef } from "#lib/notes/notes-model.js";
import type { Target } from "./model";

export function revealChat(shell: ShellState, target: Target, gone: string): void {
  const session = managedSessions([...shell.feed.hosts], "", "", shell.feed.now).find((row) => {
    const ref = noteRef(row.slot);
    return row.online && ref?.hostId === target.hostId && ref.backend === target.backend
      && (ref.sessionId ?? ref.tmuxId) === target.sessionKey;
  });
  if (!session) {
    toast.error(gone);
    return;
  }
  void revealSession(shell, session.slot, matchMedia(SHELL_STACKED_QUERY).matches);
}
