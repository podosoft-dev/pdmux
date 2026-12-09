import type { PageServerLoad } from "./$types";
import type { WorkflowSummary } from "#lib/workflows/types.js";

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
  return { workflows, state, runsEnabled };
};
