import type { WorkflowDefinition } from "@pdmux/core";
import { error } from "@sveltejs/kit";
import { loadAis } from "#lib/ais/ais.js";
import { loadConnections } from "#lib/workflows/connections.js";
import { loadProgramCatalog } from "#lib/workflows/programs.js";
import type { WorkflowRunDetail } from "#lib/workflows/types.js";
import type { PageServerLoad } from "./$types";

/**
 * One run, and the definition it was started from. A run keeps its version while the
 * workflow moves on, so the graph is that version's, never the current one. A run this
 * account may not see is the API's 404, like a missing one.
 */
export const load: PageServerLoad = async ({ fetch, params }) => {
  let response: Response;
  try {
    response = await fetch(`/api/workflows/runs/${encodeURIComponent(params.runId)}`);
  } catch {
    error(503, "The run could not be loaded");
  }
  if (response.status === 404) error(404, "Run not found");
  if (!response.ok) error(response.status >= 500 ? 503 : response.status, "The run could not be loaded");
  const { run } = (await response.json()) as { run: WorkflowRunDetail };
  let definition: WorkflowDefinition | null = null;
  try {
    const versioned = await fetch(`/api/workflows/${encodeURIComponent(run.workflowId)}/versions/${run.version}`);
    if (versioned.ok) definition = ((await versioned.json()) as { definition: WorkflowDefinition }).definition;
  } catch {
    // The timeline still reads without the graph; the page says the graph is missing.
  }
  const [programs, connections, ais] = await Promise.all([loadProgramCatalog(fetch), loadConnections(fetch), loadAis(fetch)]);
  return { run, definition, programs, connections, ais };
};
