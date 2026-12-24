import { error } from "@sveltejs/kit";
import type { PageServerLoad } from "./$types";
import { loadAis } from "#lib/ais/ais.js";
import { loadConnections } from "#lib/workflows/connections.js";
import { loadProgramCatalog } from "#lib/workflows/programs.js";
import type { WorkflowDetail } from "#lib/workflows/types.js";

/**
 * One workflow with its current definition. A missing workflow and one this account
 * may not see are the same 404 at the API, so they are the same page here.
 */
export const load: PageServerLoad = async ({ fetch, params, depends }) => {
  depends("app:workflow");
  let response: Response;
  try {
    response = await fetch(`/api/workflows/${encodeURIComponent(params.id)}`);
  } catch {
    error(503, "The workflow could not be loaded");
  }
  if (response.status === 404) error(404, "Workflow not found");
  if (!response.ok) error(response.status >= 500 ? 503 : response.status, "The workflow could not be loaded");
  const { workflow } = (await response.json()) as { workflow: WorkflowDetail };
  const [programs, connections, ais] = await Promise.all([loadProgramCatalog(fetch), loadConnections(fetch), loadAis(fetch)]);
  return { workflow, programs, connections, ais };
};
