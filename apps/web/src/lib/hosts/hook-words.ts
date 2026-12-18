/**
 * What the dashboard says about a host's hooks: the state in words, the sentence that says what
 * is going on and the one command that goes with it, and the one quiet chip for a connected host
 * where a person has something to do. The host screen, the hosts table and the home list all say
 * it through these functions, so a state is one word everywhere (2026-12 review: the same state
 * read differently in two places).
 *
 * The judgement is `@pdmux/core`'s (`hookReadings`, `hookNote`); this file only chooses words, and
 * is pure so it is tested without a component.
 *
 * ⚠ `reason` AND `by` ARE DATA FROM A HOST. They pick a sentence from the catalogue and are never
 * printed; a reason this version does not know is the general sentence.
 */
import {
  aiProgramName,
  hookNote,
  hookReadings,
  hookStateAccount,
  hookStateBinary,
  hookStateHasNewFields,
  installedPrograms,
  type HookKind,
  type HookNote,
  type HookNoteId,
  type HookReading,
} from "@pdmux/core";
import { standing } from "./host-filters.js";
import { fmt, formatDateTime } from "#lib/i18n/index.js";
import type { HostView } from "#lib/dashboard/types.js";
import type { Messages } from "#lib/i18n/messages.js";

type HookHost = Pick<HostView, "id" | "hookState" | "aiPrograms" | "lastSeenAt" | "enabled" | "online"> & { agentVersion?: string | null; os?: string | null };

/**
 * THE word for a state. Nothing else in the app writes one. `unheard` is the host's word that the hooks are installed
 * but their signals reach no session (`HookNote.unheard`): then they are not "installed" as far as a person can tell.
 */
export function hookStateWord(kind: HookKind, t: Messages, unheard = false): string {
  return unheard && kind === "installed" ? t.dash.hooks.state.noSignal : t.dash.hooks.state[kind];
}

/** "8 of 10 events", or null where the agent had nothing to count. */
export function hookEventsWords(reading: HookReading, t: Messages): string | null {
  if (reading.found === null || reading.expected === null) return null;
  return fmt(t.dash.hooks.events, { found: reading.found, expected: reading.expected });
}

/** The id of the card on the host screen: where "not installed" sends a person. */
export const HOOKS_CARD_ID = "host-hooks";

/** The address of the card, from anywhere a chip or a note names the hooks. */
export function hooksCardHref(hostId: string): string {
  return `/hosts/${encodeURIComponent(hostId)}#${HOOKS_CARD_ID}`;
}

/** The sentence of a note, in the reader's language. */
export function hookSentence(note: HookNote, t: Messages): string {
  const id: HookNoteId = note.id;
  const words = t.dash.hooks.note[id];
  return fmt(words, {
    date: note.at ? formatDateTime(new Date(note.at * 1000)) : "",
    program: aiProgramName(note.program),
    version: note.version ?? "",
    minimum: note.minimum ?? "",
  });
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
  /** What is going on, in one sentence. */
  sentence: string;
  /** The one thing to run on the host, or null. */
  command: string | null;
  /** Who runs that command: the agent's account, without sudo. Null where there is no command. */
  runAs: string | null;
  /** Said under the sentence when the hooks are there but nothing has called them yet. */
  noSignal: string | null;
  /** The sentence of a person's to-do, which is when its word is coloured. */
  needsPerson: boolean;
}

type RowHost = Pick<HookHost, "hookState" | "aiPrograms"> & { agentVersion?: string | null; os?: string | null };

function noteContext(host: RowHost) {
  return { bin: hookStateBinary(host.hookState ?? null), agentVersion: host.agentVersion ?? null, newFields: hookStateHasNewFields(host.hookState ?? null), os: host.os ?? null };
}

/**
 * The sentence under a command: run it as the agent's account, without sudo. The hooks the card reads are in that
 * account's home, so the command run as anyone else (or with sudo, as root) changes nothing the card can see.
 */
export function hookRunAs(host: RowHost, t: Messages): string {
  const account = hookStateAccount(host.hookState ?? null);
  return account ? fmt(t.dash.hooks.runAs, { account }) : t.dash.hooks.runAsAgent;
}

/** The host screen's rows, or null when the agent never said (unknown, not "absent"). */
export function hookRows(host: RowHost, t: Messages): HookRow[] | null {
  const readings = hookReadings(host.hookState ?? null, installedPrograms(host.aiPrograms ?? null));
  if (readings === null) return null;
  const context = noteContext(host);
  const runAs = hookRunAs(host, t);
  return readings.map((reading) => {
    const note = hookNote(reading, context);
    const behind = reading.cliFound && (reading.kind === "partial" || reading.kind === "absent");
    return {
      id: reading.id,
      name: aiProgramName(reading.id),
      kind: reading.kind,
      word: hookStateWord(reading.kind, t, note.unheard),
      events: hookEventsWords(reading, t),
      version: reading.version,
      noCli: !reading.cliFound,
      behind,
      // A program with no CLI on the host is a fact, not a task: no sentence about installing.
      sentence: reading.cliFound || reading.kind === "installed" ? hookSentence(note, t) : "",
      command: reading.cliFound || reading.kind === "installed" ? note.command : null,
      runAs: (reading.cliFound || reading.kind === "installed") && note.command ? runAs : null,
      noSignal: note.noSignal ? t.dash.hooks.noSignal : null,
      needsPerson: reading.cliFound && note.needsPerson,
    };
  });
}

export interface HookChip {
  word: string;
  sentence: string;
  /** Where a tap goes: the hooks card on the host screen. */
  href: string;
}

/**
 * The chip for a table row or a home row: only a CONNECTED host with a program whose hooks a
 * person has something to do about. Nothing for installed, unknown, never-connected, switched-off
 * or removed ones, and none for a host that is away (its state is old news, and its row says so).
 */
export function hostHookChip(host: HookHost, t: Messages): HookChip | null {
  if (standing(host) !== "connected") return null;
  const rows = hookRows(host, t)?.filter((row) => row.needsPerson) ?? [];
  const worst = rows.find((row) => row.kind === "absent") ?? rows[0];
  if (!worst) return null;
  const programs = rows.map((row) => `${row.name}: ${row.word}${row.events ? ` (${row.events})` : ""}`).join(", ");
  return {
    // Hooks that are there but silent are not "installed" in the chip: it asks for a look.
    word: worst.kind === "installed" ? t.dash.hooks.chipCheck : fmt(t.dash.hooks.chip, { state: worst.word }),
    sentence: fmt(t.dash.hooks.chipSentence, { programs }),
    href: hooksCardHref(host.id),
  };
}
