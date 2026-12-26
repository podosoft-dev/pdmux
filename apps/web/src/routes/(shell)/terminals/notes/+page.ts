import { redirect } from "@sveltejs/kit";
import { CONVERSATIONS_PATH } from "#lib/dashboard/shell-paths.js";
import type { PageLoad } from "./$types";

/** The old address of the notes: the page of every chat, where `?view=history` is the search of every note. */
export const load: PageLoad = ({ url }) => {
  redirect(307, `${CONVERSATIONS_PATH}${url.search}`);
};
