import { redirect } from "@sveltejs/kit";
import { gridForward } from "#lib/dashboard/shell-paths.js";
import type { PageLoad } from "./$types";

/**
 * `/` is the overview dashboard. A URL written while the grid lived here and still carrying
 * a grid query goes on to `/terminals` with it, so an old bookmark keeps landing on the grid.
 */
export const load: PageLoad = ({ url }) => {
  const forward = gridForward(url);
  if (forward) redirect(307, forward);
};
