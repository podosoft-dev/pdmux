import type { DestroyItem } from "@pdmux/mcp";

import type { AiUses } from "../ais/workflow-ais.service";
import type { FleetSettings } from "../fleet/fleet-settings";

/** The retention settings where a shorter time deletes what is older. */
const RETENTIONS = [
  ["metricRetentionDays", "metric-history", "metric samples"],
  ["sessionNoteRetentionDays", "session-note", "session notes"],
  ["workflowQuietRunRetentionDays", "workflow-run", "runs that only checked (the newest of each workflow stays)"],
] as const;

/**
 * What a change to the fleet settings deletes or does to machines that nothing undoes. Empty when the change only
 * configures; `fleet_settings_set` then asks no confirmation.
 */
export function fleetSettingsLosses(now: FleetSettings, change: Partial<FleetSettings>): DestroyItem[] {
  const items: DestroyItem[] = [];
  const stale = change.staleHostRetentionDays;
  if (stale !== undefined && stale > 0 && (now.staleHostRetentionDays === 0 || stale < now.staleHostRetentionDays)) {
    items.push({
      type: "host",
      note: `every host silent for more than ${stale} days is deleted, with its agent tokens, services and history`,
    });
  }
  for (const [name, type, what] of RETENTIONS) {
    const next = change[name];
    if (next === undefined || next >= now[name]) continue;
    items.push({ type, note: `${what} older than ${next} days are deleted (kept for ${now[name]} days until now)` });
  }
  if (change.agentAutoUpdate === true && !now.agentAutoUpdate) {
    items.push({ type: "agent-version", note: "the server sends every outdated agent the newest build by itself" });
  }
  return items;
}

/** Who uses an AI or a list, as the confirmation of switching it off or deleting it names them. */
export function aiUseItems(uses: AiUses): DestroyItem[] {
  return [
    ...uses.lists.map((key): DestroyItem => ({ type: "ai-list", id: key, note: "a list that holds it" })),
    ...uses.workflows.map((workflow): DestroyItem => ({
      type: "workflow",
      id: workflow.id,
      label: workflow.name,
      count: workflow.steps.length,
      note: workflow.steps.some((step) => !step.othersLeft)
        ? "a step of it is left without an AI that is on"
        : "its steps still have another AI that is on",
    })),
  ];
}
