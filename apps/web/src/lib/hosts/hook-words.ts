/**
 * What the dashboard says about a host's hooks: the state in words, the events behind it,
 * and the one quiet chip for a connected host that is behind. The host screen, the hosts
 * table and the home list all say it through these functions, so a state is one word
 * everywhere (2026-12 review: the same state read differently in two places).
 *
 * The judgement is `@pdmux/core`'s (`hookReadings`, `hooksBehind`); this file only chooses
 * words, and is pure so it is tested without a component.
 */
import { HOOK_INSTALL_COMMAND, aiProgramName, hookReadings, hooksBehind, installedPrograms, worstHookReading, type HookKind, type HookReading } from "@pdmux/core";
import { standing } from "./host-filters.js";
import { fmt } from "#lib/i18n/index.js";
import type { HostView } from "#lib/dashboard/types.js";
import type { Messages } from "#lib/i18n/messages.js";

type HookHost = Pick<HostView, "hookState" | "aiPrograms" | "lastSeenAt" | "enabled" | "online">;

/** THE word for a state. Nothing else in the app writes one. */
export function hookStateWord(kind: HookKind, t: Messages): string {
  return t.dash.hooks.state[kind];
}

/** "8 of 10 events", or null where the agent had nothing to count. */
export function hookEventsWords(reading: HookReading, t: Messages): string | null {
  if (reading.found === null || reading.expected === null) return null;
  return fmt(t.dash.hooks.events, { found: reading.found, expected: reading.expected });
}

export interface HookRow {
  id: string;
  name: string;
  kind: HookKind;
  word: string;
  events: string | null;
  /** The CLI's version, or null; `noCli` says there is no CLI to have hooks. */
  version: string | null;
  noCli: boolean;
  /** Hooks partial or absent for a CLI that is here: a person has something to do. */
  behind: boolean;
}

/** The host screen's rows, or null when the agent never said (unknown, not "absent"). */
export function hookRows(host: Pick<HookHost, "hookState" | "aiPrograms">, t: Messages): HookRow[] | null {
  const readings = hookReadings(host.hookState ?? null, installedPrograms(host.aiPrograms ?? null));
  if (readings === null) return null;
  const behind = new Set(hooksBehind(readings).map((reading) => reading.id));
  return readings.map((reading) => ({
    id: reading.id,
    name: aiProgramName(reading.id),
    kind: reading.kind,
    word: hookStateWord(reading.kind, t),
    events: hookEventsWords(reading, t),
    version: reading.version,
    noCli: !reading.cliFound,
    behind: behind.has(reading.id),
  }));
}

/** The command to show on the host screen: only when something is behind. */
export function hookCommand(rows: readonly HookRow[] | null): string | null {
  return rows?.some((row) => row.behind) ? HOOK_INSTALL_COMMAND : null;
}

export interface HookChip {
  word: string;
  sentence: string;
}

/**
 * The chip for a table row or a home row: only a CONNECTED host whose hooks are partial or
 * absent for a CLI that is on it. Nothing for installed, unknown or never-connected hosts, and
 * none for a host that is away (its state is old news, and its row already says so).
 */
export function hostHookChip(host: HookHost, t: Messages): HookChip | null {
  if (standing(host) !== "connected") return null;
  const behind = hooksBehind(hookReadings(host.hookState ?? null, installedPrograms(host.aiPrograms ?? null)));
  const worst = worstHookReading(behind);
  if (!worst) return null;
  const programs = behind
    .map((reading) => {
      const events = hookEventsWords(reading, t);
      return `${aiProgramName(reading.id)}: ${hookStateWord(reading.kind, t)}${events ? ` (${events})` : ""}`;
    })
    .join(", ");
  return {
    word: fmt(t.dash.hooks.chip, { state: hookStateWord(worst.kind, t) }),
    sentence: fmt(t.dash.hooks.chipSentence, { programs, command: HOOK_INSTALL_COMMAND }),
  };
}
