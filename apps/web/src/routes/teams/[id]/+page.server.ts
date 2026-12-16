import { error } from "@sveltejs/kit";
import { loadTeams } from "#lib/server/teams.js";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals, fetch, params, parent }) => {
  await parent();
  // A team the user neither is in nor manages looks like one that does not exist.
  const team = (await loadTeams({ locals, fetch })).find(({ id }) => id === params.id);
  if (!team) error(404, "Not found");
  return { team };
};
