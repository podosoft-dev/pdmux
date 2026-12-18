import type { TerminalSlot } from "@pdmux/core";

/**
 * What the phone's top bar names when its session list has no row for the pane on screen, or null when
 * it has one or no pane is shown.
 *
 * The list is built from my host list, so a pane on a host a team reaches me only through a session it
 * shares had no row, and the bar said "No terminal yet" over an open terminal. `hostName` is the grid's
 * (`HostNames`): the last name the host had, so it still reads after the share ended.
 */
export function phonePaneTitle(
  current: unknown,
  slot: TerminalSlot | null | undefined,
  hostName: (hostId: string) => string,
  shellWord: string,
): { name: string; host: string } | null {
  if (current || !slot) return null;
  const name = slot.label || (slot.kind === "shell" ? shellWord : (slot.session ?? ""));
  return { name, host: hostName(slot.hostId) };
}
