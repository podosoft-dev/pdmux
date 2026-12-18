import { hookNote, hookReadings, hookStateBinary, hookStateHasNewFields, hooksBehind, installedPrograms } from "@pdmux/core";
import type { HostHooksReport } from "@pdmux/mcp";
import { readsHostPaths, type HostView } from "../hosts/host-view";
import type { McpTier } from "./mcp-tier";

/**
 * A host's hook state as the MCP tools say it. The same judgement the dashboard uses
 * (`@pdmux/core`), so a model and a person read one answer. `undefined` for a row the
 * list no longer has: that host is not live, so nothing was reported to this reader.
 *
 * ⚠ `reason` is a code a host sent: it is passed on as data and only ever selects what `fixCommand` is.
 */
export function hostHooksReport(row: (Pick<HostView, "hookState" | "aiPrograms"> & { agentVersion?: string | null; os?: string | null }) | undefined): HostHooksReport {
  const readings = hookReadings(row?.hookState ?? null, installedPrograms(row?.aiPrograms ?? null));
  if (readings === null) return { reported: false, checkedAt: null, programs: [], behind: [], fixCommand: null };
  const behind = hooksBehind(readings).map((reading) => reading.id);
  const context = { bin: hookStateBinary(row?.hookState ?? null), agentVersion: row?.agentVersion ?? null, newFields: hookStateHasNewFields(row?.hookState ?? null), os: row?.os ?? null };
  const notes = readings.map((reading) => ({ reading, note: hookNote(reading, context) }));
  return {
    reported: true,
    checkedAt: row?.hookState?.checkedAt ?? null,
    programs: notes.map(({ reading, note }) => ({
      program: reading.id,
      state: reading.kind,
      eventsFound: reading.found,
      eventsExpected: reading.expected,
      cliVersion: reading.version,
      cliFound: reading.cliFound,
      by: reading.by,
      reason: reading.reason,
      seenAt: reading.seenAt,
      needsPerson: reading.cliFound && note.needsPerson,
    })),
    behind,
    fixCommand: notes.find(({ reading, note }) => reading.cliFound && note.needsPerson && note.command)?.note.command ?? null,
  };
}

/** The report for a reader at `tier`: the command names the agent's file on the host, so below `operate` there is none. `needsPerson` still says that there is something to do. */
export function hooksForTier(report: HostHooksReport, tier: McpTier): HostHooksReport {
  return readsHostPaths(tier) ? report : { ...report, fixCommand: null };
}
