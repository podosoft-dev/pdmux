/**
 * What the terminal page's list column shows (2026-12 redesign, B): the sessions that need a
 * person first, then every host with the rest of its sessions.
 *
 * ⚠ A SESSION APPEARS ONCE. One that needs a person moves to the top group and leaves its host's
 * group; drawn in both, the same name would be two rows and two selections.
 *
 * ⚠ ONE ROW IS SELECTED: the focused pane's session. A list that marked every session with a
 * pane would mark four rows on a four-pane grid, and none of them would say which one typing
 * reaches. Sessions on the grid show the pane's number instead.
 */
import type { TerminalLayout, TerminalSlot } from "@pdmux/core";
import { sessionCell } from "./reveal-session";
import type { ManagedSession } from "./session-manager";

export interface ListedSession extends ManagedSession {
  /** 1-based number of the grid cell showing it, or null when it is not on the grid. */
  pane: number | null;
  /** The focused pane's session. At most one row in the whole list. */
  selected: boolean;
}

export interface SessionListGroups<Row> {
  attention: ListedSession[];
  hosts: { row: Row; hostId: string; sessions: ListedSession[] }[];
}

/**
 * Group `sessions` for the list. `rows` fixes the host order (the user's), and `hostOf` reads a
 * row's host id, so this stays free of the shell's row type.
 */
export function sessionListGroups<Row>(
  rows: readonly Row[],
  hostOf: (row: Row) => string,
  sessions: readonly ManagedSession[],
  layout: Pick<TerminalLayout, "slots" | "focusId">,
): SessionListGroups<Row> {
  const cells: readonly (TerminalSlot | null)[] = layout.slots;
  const focused = layout.focusId ? cells.find((cell) => cell?.id === layout.focusId) ?? null : null;
  let selectedKey: string | null = null;
  const listed = sessions.map((session): ListedSession => {
    const index = sessionCell(cells, session.slot);
    const selected = selectedKey === null && focused !== null && sessionCell([focused], session.slot) === 0;
    if (selected) selectedKey = session.key;
    return { ...session, pane: index >= 0 ? index + 1 : null, selected };
  });
  const byName = (a: ListedSession, b: ListedSession): number => a.name.localeCompare(b.name);
  const attention = listed
    .filter((session) => session.activity?.tone === "attention")
    .sort((a, b) => (b.activity?.age.ageMs ?? 0) - (a.activity?.age.ageMs ?? 0) || byName(a, b));
  const waiting = new Set(attention.map((session) => session.key));
  return {
    attention,
    hosts: rows.map((row) => {
      const hostId = hostOf(row);
      return { row, hostId, sessions: listed.filter((session) => session.hostId === hostId && !waiting.has(session.key)).sort(byName) };
    }),
  };
}

/** Where the never-connected row leads: the hosts page with that filter chosen. */
export const NEVER_CONNECTED_HREF = "/hosts?show=never";

/**
 * Split the host groups into those the list draws and the never-connected ones it folds into one
 * row at its end (2026-12 review, j). Only a host with no sessions folds: one that never connected
 * cannot have any, and a disconnected host that has sessions keeps its row.
 */
export function foldNeverConnected<Group extends { sessions: readonly unknown[] }>(
  groups: readonly Group[],
  neverConnected: (group: Group) => boolean,
): { shown: Group[]; folded: Group[] } {
  const shown: Group[] = [];
  const folded: Group[] = [];
  for (const group of groups) (neverConnected(group) && group.sessions.length === 0 ? folded : shown).push(group);
  return { shown, folded };
}
