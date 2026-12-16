import { error } from "@sveltejs/kit";
import type { TeamView } from "#lib/teams.js";
import { getCapabilities, type CapabilitiesEvent } from "./capabilities";

/** The signed-in user's teams. Teams that are turned off answer like a page that does not exist. */
export async function loadTeams(event: CapabilitiesEvent): Promise<TeamView[]> {
  if (!(await getCapabilities(event)).teams) error(404, "Not found");
  const response = await event.fetch("/api/account/teams");
  if (response.status === 404) error(404, "Not found");
  if (!response.ok) error(503, "Service temporarily unavailable");
  return (await response.json()) as TeamView[];
}
