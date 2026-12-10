/**
 * Show one session on the terminal grid, from anywhere in the shell: the dashboard's
 * terminal table and the column's session list both land here.
 *
 * A session already on the grid is revealed where it is — opening a second pane on it would
 * draw the same program twice. One that is not goes into the first empty cell, as the
 * workflow run's "add to the grid" does, and is revealed there.
 */
import { firstEmptyIndex, pickerApply, type TerminalSlot } from "@pdmux/core";
import { openPane } from "./mobile-view.svelte";
import type { ShellState } from "./shell-state.svelte";

type Cell = TerminalSlot | null | undefined;

/** The grid cell already showing `slot`'s session, or -1. Session ids first; names only for an id-less legacy cell. */
export function sessionCell(cells: readonly Cell[], slot: TerminalSlot): number {
  const backend = slot.backend ?? "tmux";
  const id = backend === "native" ? slot.sessionId : slot.tmuxId;
  if (id) {
    const byId = cells.findIndex((cell) => cell?.hostId === slot.hostId && (backend === "native" ? cell.sessionId === id : cell.tmuxId === id));
    if (byId >= 0) return byId;
  }
  return cells.findIndex(
    (cell) => cell?.hostId === slot.hostId && cell.kind !== "shell" && cell.session === slot.session && (cell.backend ?? "tmux") === backend && !cell.sessionId && !cell.tmuxId,
  );
}

export async function revealSession(shell: ShellState, slot: TerminalSlot, stacked: boolean): Promise<void> {
  let index = sessionCell(shell.layout.slots, slot);
  if (index < 0) {
    index = firstEmptyIndex(shell.layout);
    const target = {
      hostId: slot.hostId,
      kind: slot.kind,
      session: slot.session,
      ...(slot.backend ? { backend: slot.backend } : {}),
      ...(slot.sessionId ? { sessionId: slot.sessionId } : {}),
      ...(slot.tmuxId ? { tmuxId: slot.tmuxId } : {}),
    };
    shell.apply(pickerApply(shell.layout, index, target));
  }
  await openPane(shell, index, stacked);
}
