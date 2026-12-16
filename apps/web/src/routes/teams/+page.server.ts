import { loadTeams } from "#lib/server/teams.js";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals, fetch, parent }) => {
  await parent();
  return { teams: await loadTeams({ locals, fetch }) };
};
