import { loadProtectedLayout } from "#lib/server/protected-layout.js";
import type { LayoutServerLoad } from "./$types";

export const load: LayoutServerLoad = async ({ locals, fetch }) => {
  return loadProtectedLayout({ locals, fetch });
};
