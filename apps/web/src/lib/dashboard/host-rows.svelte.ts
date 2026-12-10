/**
 * The shell's hosts as the screens around it draw them: one entry per host, in the column's
 * order, with what the shell already derived for it (reachability, update and power marks,
 * resources, usage, the terminals it has open, what its sessions are doing).
 *
 * The shell layout builds this once; the column and the overview dashboard both read it, so
 * a host cannot say "offline" in one place and show a CPU reading in the other. A getter, not
 * a value: context is read once at mount, and the rows change on every poll.
 */
import { getContext, setContext } from "svelte";
import type { ActivityCounts, AgentRow, CardPrefs, HostSeries, ServiceOption } from "@pdmux/core";
import type { HostResources, HostSummary } from "@pdmux/ui";
import type { HostView } from "./types";

export interface ShellHostRow {
  /** The host as the feed reports it. */
  view: HostView;
  host: HostSummary;
  agents: AgentRow[];
  resources: HostResources;
  history: HostSeries | null;
  services: ServiceOption[];
  prefs: CardPrefs;
  collapsed: boolean;
  /** Grid cells (0-based) showing a terminal of this host. */
  panes: number[];
  /** Null while the host's sessions cannot be read (offline, or this screen lost the server). */
  activity: ActivityCounts | null;
}

const KEY = Symbol("pdmux-host-rows");

export function provideHostRows(rows: () => readonly ShellHostRow[]): void {
  setContext(KEY, rows);
}

export function useHostRows(): () => readonly ShellHostRow[] {
  const rows = getContext<(() => readonly ShellHostRow[]) | undefined>(KEY);
  if (!rows) throw new Error("useHostRows() outside the shell layout");
  return rows;
}
