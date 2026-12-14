import { HOOK_INSTALL_COMMAND, hookReadings, hooksBehind, installedPrograms } from "@pdmux/core";
import type { HostHooksReport } from "@pdmux/mcp";
import type { HostView } from "../hosts/host-view";

/**
 * A host's hook state as the MCP tools say it. The same judgement the dashboard uses
 * (`@pdmux/core`), so a model and a person read one answer. `undefined` for a row the
 * list no longer has: that host is not live, so nothing was reported to this reader.
 */
export function hostHooksReport(row: Pick<HostView, "hookState" | "aiPrograms"> | undefined): HostHooksReport {
  const readings = hookReadings(row?.hookState ?? null, installedPrograms(row?.aiPrograms ?? null));
  if (readings === null) return { reported: false, checkedAt: null, programs: [], behind: [], fixCommand: null };
  const behind = hooksBehind(readings).map((reading) => reading.id);
  return {
    reported: true,
    checkedAt: row?.hookState?.checkedAt ?? null,
    programs: readings.map((reading) => ({
      program: reading.id,
      state: reading.kind,
      eventsFound: reading.found,
      eventsExpected: reading.expected,
      cliVersion: reading.version,
      cliFound: reading.cliFound,
    })),
    behind,
    fixCommand: behind.length > 0 ? HOOK_INSTALL_COMMAND : null,
  };
}
