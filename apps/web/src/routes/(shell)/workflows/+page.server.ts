import type { PageServerLoad } from "./$types";
import { ACTIVE_RUN_STATUSES, STATUS_BOARD_LIMIT } from "#lib/workflows/run-model.js";
import type { WorkflowSummary } from "#lib/workflows/types.js";

/**
 * How many runs have not finished, for the status tab's badge. Read with the page, so the
 * badge is there whichever tab opens: the board under that tab reads the same lists and then
 * every run's steps, and a badge waiting on it was blank on the list tab until it was done.
 * The board's own count replaces this one as runs move. Null when it could not be read.
 */
async function activeRunCount(fetch: typeof globalThis.fetch): Promise<number | null> {
  try {
    const counts = await Promise.all(ACTIVE_RUN_STATUSES.map(async (status) => {
      const response = await fetch(`/api/workflows/runs?status=${status}&limit=${STATUS_BOARD_LIMIT}`);
      if (!response.ok) return null;
      return ((await response.json()) as { runs: unknown[] }).runs.length;
    }));
    return counts.every((count) => count !== null) ? counts.reduce<number>((sum, count) => sum + (count ?? 0), 0) : null;
  } catch {
    return null;
  }
}

/**
 * The workflow list, and whether runs can start on this server at all.
 *
 * Three answers are kept apart: the list, "this server has no workflows" (the desktop
 * app does not load the module, so the route is a 404), and "we could not ask". A
 * failed read drawn as an empty list would invite making a workflow that already exists.
 */
export const load: PageServerLoad = async ({ fetch, depends }) => {
  depends("app:workflows");
  let workflows: WorkflowSummary[] = [];
  let state: "ok" | "failed" | "unavailable" = "ok";
  try {
    const response = await fetch("/api/workflows");
    if (response.status === 404) state = "unavailable";
    else if (!response.ok) state = "failed";
    else workflows = ((await response.json()) as { workflows: WorkflowSummary[] }).workflows;
  } catch {
    state = "failed";
  }
  let runsEnabled = true;
  try {
    const response = await fetch("/api/account/capabilities");
    if (response.ok) runsEnabled = ((await response.json()) as { appFlags?: Record<string, boolean> }).appFlags?.workflowsEnabled === true;
  } catch {
    // Unknown is not "off": the run button still asks, and the server answers.
  }
  const activeCount = state === "ok" ? await activeRunCount(fetch) : null;
  return { workflows, state, runsEnabled, activeCount };
};
